/*
 * VPlatform Relocatable Electron Subprocess Exec Shim (MIT License).
 *
 * When Electron runs under a bundled modern `ld-linux-x86-64.so.2` on legacy
 * Linux hosts (e.g. CentOS 7.9 / glibc 2.17) without root or FUSE, Chromium
 * spawns renderer, utility, and GPU helpers by executing `/proc/self/exe`
 * (which points at `ld-linux-x86-64.so.2`). This async-signal-safe, zero-heap
 * interposer:
 * 1. Rewrites Electron/loader self-execs to stay on the bundled loader.
 * 2. Rewrites bundled glycin image-loader aliases (`vp-glycin-image-rs`,
 *    `vp-glycin-svg`) to run their bundled ELF executables through the bundled
 *    loader with `LD_PRELOAD` stripped, and disables glycin's host `bwrap`
 *    sandbox when bundled loaders are active (so loaders stay compatible with
 *    legacy kernels and older host glibc).
 * 3. Strips `LD_PRELOAD` for all non-Electron child processes so host tools
 *    (`HostCleanEnv`) and `vplatform-host` are never affected.
 */

#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <spawn.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

extern char **environ;

#define VP_MAX_ARGS 2048
#define VP_MAX_ENV  4096
#define VP_MAX_PATH 4096

/* Public ABI constant in libglycin-2 (`GlySandboxSelector`). */
#define VP_GLY_SANDBOX_SELECTOR_NOT_SANDBOXED 3

static int (*real_execve)(const char *, char *const[], char *const[]) = NULL;
static int (*real_execvp)(const char *, char *const[]) = NULL;
static int (*real_execvpe)(const char *, char *const[], char *const[]) = NULL;
static int (*real_posix_spawn)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                               const posix_spawnattr_t *, char *const[], char *const[]) = NULL;
static int (*real_posix_spawnp)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                                const posix_spawnattr_t *, char *const[], char *const[]) = NULL;
#if defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 39))
static int (*real_pidfd_spawn)(int *, const char *, const posix_spawn_file_actions_t *,
                               const posix_spawnattr_t *, char *const[], char *const[]) = NULL;
static int (*real_pidfd_spawnp)(int *, const char *, const posix_spawn_file_actions_t *,
                                const posix_spawnattr_t *, char *const[], char *const[]) = NULL;
#endif

static char cached_loader[VP_MAX_PATH];
static char cached_libpath[VP_MAX_PATH * 4];
static char cached_electron[VP_MAX_PATH];
static char cached_glycin_dir[VP_MAX_PATH];

static void cache_env_var(const char *name, char *dst, size_t dst_size) {
    const char *val = getenv(name);
    if (!val || !val[0]) return;
    size_t len = strlen(val);
    if (len >= dst_size) return;
    memcpy(dst, val, len + 1);
}

static const char *get_cached_or_env(const char *cached, const char *name) {
    if (cached && cached[0]) return cached;
    const char *val = getenv(name);
    return (val && val[0]) ? val : NULL;
}

__attribute__((constructor))
static void vp_shim_init(void) {
    real_execve = dlsym(RTLD_NEXT, "execve");
    real_execvp = dlsym(RTLD_NEXT, "execvp");
    real_execvpe = dlsym(RTLD_NEXT, "execvpe");
    real_posix_spawn = dlsym(RTLD_NEXT, "posix_spawn");
    real_posix_spawnp = dlsym(RTLD_NEXT, "posix_spawnp");
#if defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 39))
    real_pidfd_spawn = dlsym(RTLD_NEXT, "pidfd_spawn");
    real_pidfd_spawnp = dlsym(RTLD_NEXT, "pidfd_spawnp");
#endif
    cache_env_var("VP_EXEC_LOADER", cached_loader, sizeof(cached_loader));
    cache_env_var("VP_EXEC_LIBPATH", cached_libpath, sizeof(cached_libpath));
    cache_env_var("VP_EXEC_ELECTRON", cached_electron, sizeof(cached_electron));
    cache_env_var("VP_EXEC_GLYCIN_DIR", cached_glycin_dir, sizeof(cached_glycin_dir));
}

static int is_electron_target(const char *path, const char *loader, const char *electron) {
    if (!path || !loader || !electron) return 0;
    if (strcmp(path, "/proc/self/exe") == 0) return 1;
    if (strcmp(path, loader) == 0) return 1;
    if (strcmp(path, electron) == 0) return 1;
    return 0;
}

/*
 * Resolves static relocatable glycin loader aliases from bundled `.conf` files
 * to `<VP_EXEC_GLYCIN_DIR>/<binary>` without allocating heap memory.
 */
static int resolve_glycin_target(const char *path, const char *glycin_dir,
                                 char *out, size_t out_size) {
    if (!path || !glycin_dir || !glycin_dir[0]) return 0;
    const char *bin_name = NULL;
    if (strcmp(path, "vp-glycin-image-rs") == 0) {
        bin_name = "glycin-image-rs";
    } else if (strcmp(path, "vp-glycin-svg") == 0) {
        bin_name = "glycin-svg";
    } else {
        return 0;
    }
    size_t dir_len = strlen(glycin_dir);
    size_t bin_len = strlen(bin_name);
    if (dir_len + 1 + bin_len + 1 > out_size) {
        errno = ENAMETOOLONG;
        return -1;
    }
    memcpy(out, glycin_dir, dir_len);
    out[dir_len] = '/';
    memcpy(out + dir_len + 1, bin_name, bin_len + 1);
    return 1;
}

static int already_wrapped(const char *path, const char *loader, char *const argv[]) {
    return path && loader && strcmp(path, loader) == 0 && argv && argv[1] &&
           strcmp(argv[1], "--library-path") == 0;
}

/* Returns 0 on success, -1 with errno=E2BIG if envp exceeds VP_MAX_ENV. */
static int build_clean_env(char *const envp[], char *out[], int max_out) {
    int dst = 0;
    if (envp) {
        for (int i = 0; envp[i] != NULL; i++) {
            if (strncmp(envp[i], "LD_PRELOAD=", 11) == 0) continue;
            if (dst >= max_out - 1) {
                errno = E2BIG;
                return -1;
            }
            out[dst++] = envp[i];
        }
    }
    out[dst] = NULL;
    return 0;
}

/* Returns 0 on success, -1 with errno=E2BIG if argv exceeds VP_MAX_ARGS. */
static int build_wrapped_argv(const char *loader, const char *libpath, const char *target,
                              char *const argv[], char *out[], int max_out) {
    int dst = 0;
    out[dst++] = (char *)loader;
    out[dst++] = "--library-path";
    out[dst++] = (char *)libpath;
    out[dst++] = (char *)target;
    if (argv && argv[0] != NULL) {
        for (int i = 1; argv[i] != NULL; i++) {
            if (dst >= max_out - 1) {
                errno = E2BIG;
                return -1;
            }
            out[dst++] = argv[i];
        }
    }
    out[dst] = NULL;
    return 0;
}

/*
 * When bundled glycin loaders are active, force `GLY_SANDBOX_SELECTOR_NOT_SANDBOXED`
 * before loading/creating images so libglycin does not spawn host `bwrap` against
 * incompatible host `/usr` glibc/libraries or legacy kernels lacking user namespaces.
 */
static void force_glycin_loader_not_sandboxed(void *loader) {
    if (!loader) return;
    if (!get_cached_or_env(cached_glycin_dir, "VP_EXEC_GLYCIN_DIR")) return;
    static void (*real_set_sandbox)(void *, int) = NULL;
    void (*fn)(void *, int) = __atomic_load_n(&real_set_sandbox, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = dlsym(RTLD_NEXT, "gly_loader_set_sandbox_selector");
        if (fn) __atomic_store_n(&real_set_sandbox, fn, __ATOMIC_RELEASE);
    }
    if (fn) fn(loader, VP_GLY_SANDBOX_SELECTOR_NOT_SANDBOXED);
}

static void force_glycin_creator_not_sandboxed(void *creator) {
    if (!creator) return;
    if (!get_cached_or_env(cached_glycin_dir, "VP_EXEC_GLYCIN_DIR")) return;
    static void (*real_set_sandbox)(void *, int) = NULL;
    void (*fn)(void *, int) = __atomic_load_n(&real_set_sandbox, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = dlsym(RTLD_NEXT, "gly_creator_set_sandbox_selector");
        if (fn) __atomic_store_n(&real_set_sandbox, fn, __ATOMIC_RELEASE);
    }
    if (fn) fn(creator, VP_GLY_SANDBOX_SELECTOR_NOT_SANDBOXED);
}

void *gly_loader_load(void *loader, void *error) {
    static void *(*real_fn)(void *, void *) = NULL;
    void *(*fn)(void *, void *) = __atomic_load_n(&real_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = dlsym(RTLD_NEXT, "gly_loader_load");
        if (fn) __atomic_store_n(&real_fn, fn, __ATOMIC_RELEASE);
    }
    if (!fn) return NULL;
    force_glycin_loader_not_sandboxed(loader);
    return fn(loader, error);
}

void gly_loader_load_async(void *loader, void *cancellable, void *callback, void *user_data) {
    static void (*real_fn)(void *, void *, void *, void *) = NULL;
    void (*fn)(void *, void *, void *, void *) = __atomic_load_n(&real_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = dlsym(RTLD_NEXT, "gly_loader_load_async");
        if (fn) __atomic_store_n(&real_fn, fn, __ATOMIC_RELEASE);
    }
    if (!fn) return;
    force_glycin_loader_not_sandboxed(loader);
    fn(loader, cancellable, callback, user_data);
}

void *gly_creator_create(void *creator, void *error) {
    static void *(*real_fn)(void *, void *) = NULL;
    void *(*fn)(void *, void *) = __atomic_load_n(&real_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = dlsym(RTLD_NEXT, "gly_creator_create");
        if (fn) __atomic_store_n(&real_fn, fn, __ATOMIC_RELEASE);
    }
    if (!fn) return NULL;
    force_glycin_creator_not_sandboxed(creator);
    return fn(creator, error);
}

void gly_creator_create_async(void *creator, void *cancellable, void *callback, void *user_data) {
    static void (*real_fn)(void *, void *, void *, void *) = NULL;
    void (*fn)(void *, void *, void *, void *) = __atomic_load_n(&real_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = dlsym(RTLD_NEXT, "gly_creator_create_async");
        if (fn) __atomic_store_n(&real_fn, fn, __ATOMIC_RELEASE);
    }
    if (!fn) return;
    force_glycin_creator_not_sandboxed(creator);
    fn(creator, cancellable, callback, user_data);
}

int execve(const char *pathname, char *const argv[], char *const envp[]) {
    if (!real_execve) vp_shim_init();
    if (!real_execve) {
        errno = ENOSYS;
        return -1;
    }

    const char *loader = get_cached_or_env(cached_loader, "VP_EXEC_LOADER");
    const char *libpath = get_cached_or_env(cached_libpath, "VP_EXEC_LIBPATH");
    const char *electron = get_cached_or_env(cached_electron, "VP_EXEC_ELECTRON");
    const char *glycin_dir = get_cached_or_env(cached_glycin_dir, "VP_EXEC_GLYCIN_DIR");

    if (is_electron_target(pathname, loader, electron) && libpath &&
        !already_wrapped(pathname, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return -1;
        }
        return real_execve(loader, new_argv, envp);
    }

    char glycin_target[VP_MAX_PATH];
    int glycin_match = resolve_glycin_target(pathname, glycin_dir, glycin_target, sizeof(glycin_target));
    if (glycin_match < 0) return -1;
    if (glycin_match > 0 && loader && libpath) {
        char *new_argv[VP_MAX_ARGS];
        char *clean_env[VP_MAX_ENV];
        if (build_wrapped_argv(loader, libpath, glycin_target, argv, new_argv, VP_MAX_ARGS) != 0 ||
            build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
            return -1;
        }
        return real_execve(loader, new_argv, clean_env);
    }

    char *clean_env[VP_MAX_ENV];
    if (build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
        return -1;
    }
    return real_execve(pathname, argv, clean_env);
}

int execv(const char *pathname, char *const argv[]) {
    return execve(pathname, argv, environ);
}

int execvp(const char *file, char *const argv[]) {
    if (!real_execvp || !real_execve || !real_execvpe) vp_shim_init();
    if (!real_execve || !real_execvpe) {
        errno = ENOSYS;
        return -1;
    }

    const char *loader = get_cached_or_env(cached_loader, "VP_EXEC_LOADER");
    const char *libpath = get_cached_or_env(cached_libpath, "VP_EXEC_LIBPATH");
    const char *electron = get_cached_or_env(cached_electron, "VP_EXEC_ELECTRON");
    const char *glycin_dir = get_cached_or_env(cached_glycin_dir, "VP_EXEC_GLYCIN_DIR");

    if (is_electron_target(file, loader, electron) && libpath &&
        !already_wrapped(file, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return -1;
        }
        return real_execve(loader, new_argv, environ);
    }

    char glycin_target[VP_MAX_PATH];
    int glycin_match = resolve_glycin_target(file, glycin_dir, glycin_target, sizeof(glycin_target));
    if (glycin_match < 0) return -1;
    if (glycin_match > 0 && loader && libpath) {
        char *new_argv[VP_MAX_ARGS];
        char *clean_env[VP_MAX_ENV];
        if (build_wrapped_argv(loader, libpath, glycin_target, argv, new_argv, VP_MAX_ARGS) != 0 ||
            build_clean_env(environ, clean_env, VP_MAX_ENV) != 0) {
            return -1;
        }
        return real_execve(loader, new_argv, clean_env);
    }

    char *clean_env[VP_MAX_ENV];
    if (build_clean_env(environ, clean_env, VP_MAX_ENV) != 0) {
        return -1;
    }
    return real_execvpe(file, argv, clean_env);
}

int execvpe(const char *file, char *const argv[], char *const envp[]) {
    if (!real_execvpe || !real_execve) vp_shim_init();
    if (!real_execvpe || !real_execve) {
        errno = ENOSYS;
        return -1;
    }

    const char *loader = get_cached_or_env(cached_loader, "VP_EXEC_LOADER");
    const char *libpath = get_cached_or_env(cached_libpath, "VP_EXEC_LIBPATH");
    const char *electron = get_cached_or_env(cached_electron, "VP_EXEC_ELECTRON");
    const char *glycin_dir = get_cached_or_env(cached_glycin_dir, "VP_EXEC_GLYCIN_DIR");

    if (is_electron_target(file, loader, electron) && libpath &&
        !already_wrapped(file, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return -1;
        }
        return real_execve(loader, new_argv, envp);
    }

    char glycin_target[VP_MAX_PATH];
    int glycin_match = resolve_glycin_target(file, glycin_dir, glycin_target, sizeof(glycin_target));
    if (glycin_match < 0) return -1;
    if (glycin_match > 0 && loader && libpath) {
        char *new_argv[VP_MAX_ARGS];
        char *clean_env[VP_MAX_ENV];
        if (build_wrapped_argv(loader, libpath, glycin_target, argv, new_argv, VP_MAX_ARGS) != 0 ||
            build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
            return -1;
        }
        return real_execve(loader, new_argv, clean_env);
    }

    char *clean_env[VP_MAX_ENV];
    if (build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
        return -1;
    }
    return real_execvpe(file, argv, clean_env);
}

int posix_spawn(pid_t *pid, const char *path, const posix_spawn_file_actions_t *file_actions,
                const posix_spawnattr_t *attrp, char *const argv[], char *const envp[]) {
    if (!real_posix_spawn) vp_shim_init();
    if (!real_posix_spawn) return ENOSYS;

    const char *loader = get_cached_or_env(cached_loader, "VP_EXEC_LOADER");
    const char *libpath = get_cached_or_env(cached_libpath, "VP_EXEC_LIBPATH");
    const char *electron = get_cached_or_env(cached_electron, "VP_EXEC_ELECTRON");
    const char *glycin_dir = get_cached_or_env(cached_glycin_dir, "VP_EXEC_GLYCIN_DIR");

    if (is_electron_target(path, loader, electron) && libpath &&
        !already_wrapped(path, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return errno;
        }
        return real_posix_spawn(pid, loader, file_actions, attrp, new_argv, envp);
    }

    char glycin_target[VP_MAX_PATH];
    int glycin_match = resolve_glycin_target(path, glycin_dir, glycin_target, sizeof(glycin_target));
    if (glycin_match < 0) return errno;
    if (glycin_match > 0 && loader && libpath) {
        char *new_argv[VP_MAX_ARGS];
        char *clean_env[VP_MAX_ENV];
        if (build_wrapped_argv(loader, libpath, glycin_target, argv, new_argv, VP_MAX_ARGS) != 0 ||
            build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
            return errno;
        }
        return real_posix_spawn(pid, loader, file_actions, attrp, new_argv, clean_env);
    }

    char *clean_env[VP_MAX_ENV];
    if (build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
        return errno;
    }
    return real_posix_spawn(pid, path, file_actions, attrp, argv, clean_env);
}

int posix_spawnp(pid_t *pid, const char *file, const posix_spawn_file_actions_t *file_actions,
                 const posix_spawnattr_t *attrp, char *const argv[], char *const envp[]) {
    if (!real_posix_spawnp || !real_posix_spawn) vp_shim_init();
    if (!real_posix_spawnp || !real_posix_spawn) return ENOSYS;

    const char *loader = get_cached_or_env(cached_loader, "VP_EXEC_LOADER");
    const char *libpath = get_cached_or_env(cached_libpath, "VP_EXEC_LIBPATH");
    const char *electron = get_cached_or_env(cached_electron, "VP_EXEC_ELECTRON");
    const char *glycin_dir = get_cached_or_env(cached_glycin_dir, "VP_EXEC_GLYCIN_DIR");

    if (is_electron_target(file, loader, electron) && libpath &&
        !already_wrapped(file, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return errno;
        }
        return real_posix_spawn(pid, loader, file_actions, attrp, new_argv, envp);
    }

    char glycin_target[VP_MAX_PATH];
    int glycin_match = resolve_glycin_target(file, glycin_dir, glycin_target, sizeof(glycin_target));
    if (glycin_match < 0) return errno;
    if (glycin_match > 0 && loader && libpath) {
        char *new_argv[VP_MAX_ARGS];
        char *clean_env[VP_MAX_ENV];
        if (build_wrapped_argv(loader, libpath, glycin_target, argv, new_argv, VP_MAX_ARGS) != 0 ||
            build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
            return errno;
        }
        return real_posix_spawn(pid, loader, file_actions, attrp, new_argv, clean_env);
    }

    char *clean_env[VP_MAX_ENV];
    if (build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
        return errno;
    }
    return real_posix_spawnp(pid, file, file_actions, attrp, argv, clean_env);
}

#if defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 39))
int pidfd_spawn(int *pidfd, const char *path, const posix_spawn_file_actions_t *file_actions,
                const posix_spawnattr_t *attrp, char *const argv[], char *const envp[]) {
    if (!real_pidfd_spawn) vp_shim_init();
    if (!real_pidfd_spawn) return ENOSYS;

    const char *loader = get_cached_or_env(cached_loader, "VP_EXEC_LOADER");
    const char *libpath = get_cached_or_env(cached_libpath, "VP_EXEC_LIBPATH");
    const char *electron = get_cached_or_env(cached_electron, "VP_EXEC_ELECTRON");
    const char *glycin_dir = get_cached_or_env(cached_glycin_dir, "VP_EXEC_GLYCIN_DIR");

    if (is_electron_target(path, loader, electron) && libpath &&
        !already_wrapped(path, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return errno;
        }
        return real_pidfd_spawn(pidfd, loader, file_actions, attrp, new_argv, envp);
    }

    char glycin_target[VP_MAX_PATH];
    int glycin_match = resolve_glycin_target(path, glycin_dir, glycin_target, sizeof(glycin_target));
    if (glycin_match < 0) return errno;
    if (glycin_match > 0 && loader && libpath) {
        char *new_argv[VP_MAX_ARGS];
        char *clean_env[VP_MAX_ENV];
        if (build_wrapped_argv(loader, libpath, glycin_target, argv, new_argv, VP_MAX_ARGS) != 0 ||
            build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
            return errno;
        }
        return real_pidfd_spawn(pidfd, loader, file_actions, attrp, new_argv, clean_env);
    }

    char *clean_env[VP_MAX_ENV];
    if (build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
        return errno;
    }
    return real_pidfd_spawn(pidfd, path, file_actions, attrp, argv, clean_env);
}

int pidfd_spawnp(int *pidfd, const char *file, const posix_spawn_file_actions_t *file_actions,
                 const posix_spawnattr_t *attrp, char *const argv[], char *const envp[]) {
    if (!real_pidfd_spawnp || !real_pidfd_spawn) vp_shim_init();
    if (!real_pidfd_spawnp || !real_pidfd_spawn) return ENOSYS;

    const char *loader = get_cached_or_env(cached_loader, "VP_EXEC_LOADER");
    const char *libpath = get_cached_or_env(cached_libpath, "VP_EXEC_LIBPATH");
    const char *electron = get_cached_or_env(cached_electron, "VP_EXEC_ELECTRON");
    const char *glycin_dir = get_cached_or_env(cached_glycin_dir, "VP_EXEC_GLYCIN_DIR");

    if (is_electron_target(file, loader, electron) && libpath &&
        !already_wrapped(file, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return errno;
        }
        return real_pidfd_spawn(pidfd, loader, file_actions, attrp, new_argv, envp);
    }

    char glycin_target[VP_MAX_PATH];
    int glycin_match = resolve_glycin_target(file, glycin_dir, glycin_target, sizeof(glycin_target));
    if (glycin_match < 0) return errno;
    if (glycin_match > 0 && loader && libpath) {
        char *new_argv[VP_MAX_ARGS];
        char *clean_env[VP_MAX_ENV];
        if (build_wrapped_argv(loader, libpath, glycin_target, argv, new_argv, VP_MAX_ARGS) != 0 ||
            build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
            return errno;
        }
        return real_pidfd_spawn(pidfd, loader, file_actions, attrp, new_argv, clean_env);
    }

    char *clean_env[VP_MAX_ENV];
    if (build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
        return errno;
    }
    return real_pidfd_spawnp(pidfd, file, file_actions, attrp, argv, clean_env);
}
#endif
