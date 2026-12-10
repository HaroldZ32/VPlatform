/*
 * VPlatform Relocatable Electron Subprocess Exec Shim (MIT License).
 *
 * When Electron runs under a bundled modern `ld-linux-x86-64.so.2` on legacy
 * Linux hosts (e.g. CentOS 7.9 / glibc 2.17) without root or FUSE, Chromium
 * spawns renderer, utility, and GPU helpers by executing `/proc/self/exe`
 * (which points at `ld-linux-x86-64.so.2`). This async-signal-safe, zero-heap
 * interposer rewrites Electron/loader self-execs to stay on the bundled loader
 * and strips `LD_PRELOAD` for all non-Electron child processes so host tools
 * (`HostCleanEnv`) and `vplatform-host` are never affected.
 */

#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <spawn.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

extern char **environ;

#define VP_MAX_ARGS 2048
#define VP_MAX_ENV  4096

static int (*real_execve)(const char *, char *const[], char *const[]) = NULL;
static int (*real_execvp)(const char *, char *const[]) = NULL;
static int (*real_execvpe)(const char *, char *const[], char *const[]) = NULL;
static int (*real_posix_spawn)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                               const posix_spawnattr_t *, char *const[], char *const[]) = NULL;
static int (*real_posix_spawnp)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                                const posix_spawnattr_t *, char *const[], char *const[]) = NULL;

__attribute__((constructor))
static void vp_shim_init(void) {
    real_execve = dlsym(RTLD_NEXT, "execve");
    real_execvp = dlsym(RTLD_NEXT, "execvp");
    real_execvpe = dlsym(RTLD_NEXT, "execvpe");
    real_posix_spawn = dlsym(RTLD_NEXT, "posix_spawn");
    real_posix_spawnp = dlsym(RTLD_NEXT, "posix_spawnp");
}

static int is_electron_target(const char *path, const char *loader, const char *electron) {
    if (!path || !loader || !electron) return 0;
    if (strcmp(path, "/proc/self/exe") == 0) return 1;
    if (strcmp(path, loader) == 0) return 1;
    if (strcmp(path, electron) == 0) return 1;
    return 0;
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
static int build_wrapped_argv(const char *loader, const char *libpath, const char *electron,
                              char *const argv[], char *out[], int max_out) {
    int dst = 0;
    out[dst++] = (char *)loader;
    out[dst++] = "--library-path";
    out[dst++] = (char *)libpath;
    out[dst++] = (char *)electron;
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

int execve(const char *pathname, char *const argv[], char *const envp[]) {
    if (!real_execve) vp_shim_init();
    if (!real_execve) {
        errno = ENOSYS;
        return -1;
    }

    const char *loader = getenv("VP_EXEC_LOADER");
    const char *libpath = getenv("VP_EXEC_LIBPATH");
    const char *electron = getenv("VP_EXEC_ELECTRON");

    if (is_electron_target(pathname, loader, electron) && libpath &&
        !already_wrapped(pathname, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return -1;
        }
        return real_execve(loader, new_argv, envp);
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

    const char *loader = getenv("VP_EXEC_LOADER");
    const char *libpath = getenv("VP_EXEC_LIBPATH");
    const char *electron = getenv("VP_EXEC_ELECTRON");

    if (is_electron_target(file, loader, electron) && libpath &&
        !already_wrapped(file, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return -1;
        }
        return real_execve(loader, new_argv, environ);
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

    const char *loader = getenv("VP_EXEC_LOADER");
    const char *libpath = getenv("VP_EXEC_LIBPATH");
    const char *electron = getenv("VP_EXEC_ELECTRON");

    if (is_electron_target(file, loader, electron) && libpath &&
        !already_wrapped(file, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return -1;
        }
        return real_execve(loader, new_argv, envp);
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

    const char *loader = getenv("VP_EXEC_LOADER");
    const char *libpath = getenv("VP_EXEC_LIBPATH");
    const char *electron = getenv("VP_EXEC_ELECTRON");

    if (is_electron_target(path, loader, electron) && libpath &&
        !already_wrapped(path, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return errno;
        }
        return real_posix_spawn(pid, loader, file_actions, attrp, new_argv, envp);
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

    const char *loader = getenv("VP_EXEC_LOADER");
    const char *libpath = getenv("VP_EXEC_LIBPATH");
    const char *electron = getenv("VP_EXEC_ELECTRON");

    if (is_electron_target(file, loader, electron) && libpath &&
        !already_wrapped(file, loader, argv)) {
        char *new_argv[VP_MAX_ARGS];
        if (build_wrapped_argv(loader, libpath, electron, argv, new_argv, VP_MAX_ARGS) != 0) {
            return errno;
        }
        return real_posix_spawn(pid, loader, file_actions, attrp, new_argv, envp);
    }

    char *clean_env[VP_MAX_ENV];
    if (build_clean_env(envp, clean_env, VP_MAX_ENV) != 0) {
        return errno;
    }
    return real_posix_spawnp(pid, file, file_actions, attrp, argv, clean_env);
}
