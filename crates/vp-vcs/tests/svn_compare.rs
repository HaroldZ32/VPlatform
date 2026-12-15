use std::{fs, path::Path, process::Command};
use tempfile::TempDir;
use vp_vcs::runner::{CommandRunner, RecordingRunner, SystemRunner};
use vp_vcs::svn_compare::compare_with;

#[test]
fn rejects_invalid_paths_missing_conflict_sides_and_binary_text() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::create_dir(root.join(".svn")).unwrap();
    let runner = RecordingRunner::new();
    for path in [
        "../test",
        "/test",
        "--help",
        "^/repo",
        "a/.svn/db",
        "file://root",
    ] {
        assert!(compare_with(root, Some(path), None, None, &runner).is_err());
    }
    assert!(compare_with(root, None, Some("HEAD"), Some("1"), &runner).is_err());
    assert!(runner.invocations().is_empty());
    assert!(
        runner
            .decode_stdout("svn", &["cat".into()], &[0xff])
            .is_err()
    );
    let compare = || compare_with(root, Some("test.sv"), None, None, &runner);
    fs::write(root.join("test.sv"), "test\0binary").unwrap();
    runner.answer("svn", "status", true, r#"<wc-status item="modified"/>"#, "");
    runner.answer("svn", "cat", true, "original", "");
    assert!(compare().unwrap_err().contains("Binary"));
    fs::write(root.join("test.sv"), "test").unwrap();
    let runner = RecordingRunner::new();
    runner.answer(
        "svn",
        "status",
        true,
        r#"<wc-status item="conflicted"/>"#,
        "",
    );
    runner.answer(
        "svn",
        "info",
        true,
        r#"<conflict type="text"><cur-base-file>../not-ours</cur-base-file></conflict>"#,
        "",
    );
    assert!(
        compare_with(root, Some("test.sv"), None, None, &runner)
            .unwrap_err()
            .contains("location")
    );
    assert!(!runner.invocations().iter().any(|i| i.subcommand() == "cat"));
    let runner = RecordingRunner::new();
    runner.answer(
        "svn",
        "status",
        true,
        r#"<wc-status item="modified" props="conflicted"/>"#,
        "",
    );
    assert!(
        compare_with(root, Some("test.sv"), None, None, &runner)
            .unwrap_err()
            .contains("property")
    );
    let runner = RecordingRunner::new();
    runner.answer(
        "svn",
        "status",
        true,
        r#"<wc-status item="unversioned"/>"#,
        "",
    );
    fs::File::create(root.join("large.sv"))
        .unwrap()
        .set_len(8_388_609)
        .unwrap();
    assert!(
        compare_with(root, Some("large.sv"), None, None, &runner)
            .unwrap_err()
            .contains("8 MiB")
    );
}

#[test]
fn older_svn_xml_and_explicit_peg_keep_repository_paths_relative() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::create_dir(root.join(".svn")).unwrap();
    let runner = RecordingRunner::new();
    runner.answer(
        "svn",
        "diff",
        true,
        r#"<diff><path kind="file" item="deleted">a @ b.sv</path></diff>"#,
        "",
    );
    runner.answer("svn", "info", true, r#"<info><url>file:///repo/trunk</url><repository><root>file:///repo</root></repository></info>"#, "");
    runner.answer("svn", "cat", true, "original", "");
    let deleted = compare_with(root, None, Some("1"), Some("2"), &runner)
        .unwrap()
        .comparison
        .unwrap();
    assert_eq!(deleted.left.text, "original");
    assert_eq!(deleted.right.text, "");
    assert_eq!(
        runner.invocations().last().unwrap().args.last().unwrap(),
        "^/trunk/a%20%40%20b.sv@1"
    );
}

fn checked(dir: &Path, cmd: &str, args: &[&str]) {
    let output = Command::new(cmd)
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{cmd} {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn actual_svn_content_added_deleted_conflict_and_history() {
    if ["svn", "svnadmin"]
        .iter()
        .any(|cmd| Command::new(cmd).arg("--version").output().is_err())
    {
        eprintln!("svn and svnadmin are required for real SVN tests");
        return;
    }
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    let wc = root.join("wc");
    let remote = root.join("other");
    let url = format!("file://{}/repo", root.display());
    checked(root, "svnadmin", &["create", "repo"]);
    checked(root, "svn", &["checkout", &url, "wc"]);
    fs::create_dir(wc.join("rtl")).unwrap();
    let file = "rtl/模块.sv";
    fs::write(wc.join(file), "header\nbase\nend").unwrap();
    fs::write(wc.join("old file.sv"), "old\n").unwrap();
    checked(&wc, "svn", &["add", "rtl", "old file.sv"]);
    checked(&wc, "svn", &["commit", "-m", "before"]);
    checked(root, "svn", &["checkout", &url, "other"]);
    fs::write(wc.join(file), "header\nlocal\nend").unwrap();
    let working = || {
        compare_with(&wc, Some(file), None, None, &SystemRunner)
            .unwrap()
            .comparison
            .unwrap()
    };
    let modified = working();
    assert_eq!(modified.left.text, "header\nbase\nend");
    assert_eq!(modified.right.text, "header\nlocal\nend");
    assert_eq!(modified.path.unwrap(), wc.join(file));
    fs::write(remote.join(file), "header\nincoming\nend").unwrap();
    fs::write(remote.join("new.sv"), "new\n").unwrap();
    checked(&remote, "svn", &["add", "new.sv"]);
    checked(&remote, "svn", &["rm", "old file.sv"]);
    checked(&remote, "svn", &["commit", "-m", "after"]);
    checked(&wc, "svn", &["update", "--accept", "postpone"]);
    let conflict = working();
    assert_eq!(conflict.base.unwrap().text, "header\nbase\nend");
    assert_eq!(conflict.left.text, "header\nincoming\nend");
    assert_eq!(conflict.right.text, "header\nlocal\nend");
    assert!(conflict.working_text.unwrap().contains("<<<<<<<"));
    let history = |name| compare_with(&wc, name, Some("r1"), Some("2"), &SystemRunner).unwrap();
    let summary = history(None);
    assert_eq!(summary.files.len(), 3);
    assert!(summary.comparison.is_none());
    let added = history(Some("new.sv")).comparison.unwrap();
    assert!(added.path.is_none());
    assert!(added.left.text.is_empty());
    assert_eq!(added.right.text, "new\n");
    let deleted = history(Some("old file.sv")).comparison.unwrap();
    assert_eq!(deleted.left.text, "old\n");
    assert!(deleted.right.text.is_empty());
    let changed = history(Some(file)).comparison.unwrap();
    assert_eq!(changed.right.text, "header\nincoming\nend");
    assert_eq!(changed.left.text, "header\nbase\nend");
    fs::write(wc.join(file), "header\nmerged\nend").unwrap();
    assert!(working().base.is_some(), "saving does not resolve");
    checked(&wc, "svn", &["resolve", "--accept", "working", file]);
    assert!(working().base.is_none());
}

#[test]
fn local_project_file_revisions_and_copy_history() {
    use vp_vcs::svn_compare::{FileHistory, compare_options};
    if ["svn", "svnadmin"]
        .iter()
        .any(|cmd| Command::new(cmd).arg("--version").output().is_err())
    {
        return;
    }
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    let wc = root.join("wc");
    checked(root, "svnadmin", &["create", "repo"]);
    checked(
        root,
        "svn",
        &["checkout", &format!("file://{}/repo", root.display()), "wc"],
    );
    let file = "old name.sv";
    fs::write(wc.join(file), "first").unwrap();
    checked(&wc, "svn", &["add", file]);
    checked(&wc, "svn", &["commit", "-m", "first"]);
    fs::write(wc.join("other"), "other").unwrap();
    checked(&wc, "svn", &["add", "other"]);
    checked(&wc, "svn", &["commit", "-m", "added other"]);
    let has_version = Command::new("svnversion").arg("--version").output().is_ok();
    if has_version {
        assert_eq!(
            vp_vcs::svn_range(&wc, &SystemRunner).as_deref(),
            Some("r0–r2")
        );
    }
    checked(&wc, "svn", &["update"]);
    let info = vp_vcs::svn_local_info(&wc.join(file), true, &SystemRunner).unwrap();
    assert_eq!(info.revision.as_deref(), Some("r2"));
    assert_eq!(info.last_changed_rev.as_deref(), Some("r1"));
    if has_version {
        assert_eq!(vp_vcs::svn_range(&wc, &SystemRunner).as_deref(), Some("r2"));
    }
    fs::write(wc.join(file), "third").unwrap();
    checked(&wc, "svn", &["commit", "-m", "third"]);
    let compare = |path, from, to, options| {
        compare_options(
            &wc,
            Some(path),
            Some(from),
            Some(to),
            Some(&options),
            &SystemRunner,
        )
        .unwrap()
        .comparison
        .unwrap()
    };
    let sparse = compare(file, "PREVIOUS", "r3", FileHistory::default());
    assert_eq!(sparse.left.title, "r1");
    assert_eq!(sparse.right.text, "third");
    let equal = compare(file, "1", "2", FileHistory::default());
    assert_eq!(equal.left.text, equal.right.text);
    fs::write(wc.join(file), "pending").unwrap();
    checked(&wc, "svn", &["changelist", "review", file]);
    let status = vp_vcs::status_with(&wc, &SystemRunner);
    assert_eq!(status.changes.len(), 1);
    assert_eq!(status.changes[0].changelist.as_deref(), Some("review"));
    assert!(
        vp_vcs::svn::patch(&wc, &[file.to_string()], &SystemRunner)
            .unwrap()
            .contains("+pending")
    );
    checked(&wc, "svn", &["changelist", "--remove", file]);
    let local = compare(file, "BASE", "WORKING", FileHistory::default());
    assert_eq!(local.left.text, "third");
    assert_eq!(local.right.text, "pending");
    assert_eq!(local.path, Some(wc.join(file)));
    let copy = "copy.sv";
    checked(&wc, "svn", &["copy", file, copy]);
    checked(&wc, "svn", &["commit", "-m", "copied", copy]);
    let detail = vp_vcs::commit_detail_options(&wc, "4", &SystemRunner, false);
    let (source, rev) = &detail.copy_sources["/copy.sv"];
    assert_eq!(source, "/old name.sv");
    let history = compare(
        copy,
        rev,
        "4",
        FileHistory {
            repository_path: Some("/copy.sv".into()),
            copy_from: Some(source.clone()),
        },
    );
    assert_eq!(history.left.text, "third");
    assert_eq!(history.right.text, "pending");
    assert!(history.path.is_none());
    assert_eq!(
        compare(copy, "r1", "HEAD", FileHistory::default())
            .left
            .text,
        "first"
    );
}

#[test]
fn repository_targets_and_local_versions_use_narrow_commands() {
    use vp_vcs::runner::ensure_read_only;
    use vp_vcs::write::{WriteOp, WriteRequest};
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::create_dir(root.join(".svn")).unwrap();
    for bad in [
        "file:///a?b",
        "https://name:password@example.com/repo",
        "ssh://unknown",
        "--bad",
    ] {
        assert!(vp_vcs::svn::validate_url(bad).is_err());
    }
    assert!(ensure_read_only("svnversion", &["-n".into(), ".".into()]).is_ok());
    assert!(ensure_read_only("svnversion", &["-n".into(), "..".into()]).is_err());
    for op in [WriteOp::SvnSwitch, WriteOp::SvnMerge, WriteOp::SvnBranch] {
        let mut request = WriteRequest::new(root.to_owned(), op);
        request.target = Some("^/branches/test".into());
        request.name = Some("https://example.org/trunk".into());
        request.message = Some("test".into());
        assert!(request.invocation().is_err());
        request.confirmed = true;
        assert!(request.invocation().is_ok());
        for invalid in ["^/../trunk", "--config-dir", "file:///other"] {
            request.target = Some(invalid.into());
            assert!(request.invocation().is_err());
        }
    }
}

#[test]
fn svn_directory_properties_commit_without_unselected_children() {
    use vp_vcs::write::{SystemWriteRunner, WriteOp, WriteRequest};
    use vp_vcs::{run_write_with, status};

    if ["svn", "svnadmin"]
        .iter()
        .any(|cmd| Command::new(cmd).arg("--version").output().is_err())
    {
        eprintln!("svn and svnadmin are required for real SVN tests");
        return;
    }
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    let wc = root.join("wc");
    checked(root, "svnadmin", &["create", "repo"]);
    checked(
        root,
        "svn",
        &["checkout", &format!("file://{}/repo", root.display()), "wc"],
    );
    fs::create_dir(wc.join("rtl")).unwrap();
    fs::write(wc.join("rtl/top.sv"), "initial").unwrap();
    checked(&wc, "svn", &["add", "rtl"]);
    checked(&wc, "svn", &["commit", "-m", "initial"]);
    checked(&wc, "svn", &["update"]);

    let ignore = |file: &str| {
        fs::write(wc.join(file), "generated").unwrap();
        let mut req = WriteRequest::new(&wc, WriteOp::SvnIgnore);
        req.paths = vec![file.into()];
        req.message =
            Some(vp_vcs::svn::ignore_property(&wc, &req.paths, None, &SystemRunner).unwrap());
        let result = run_write_with(&req, &SystemWriteRunner).unwrap();
        assert!(result.success, "{}", result.stderr);
    };
    ignore("build.log");
    let root_only = status(&wc);
    assert_eq!(root_only.changes.len(), 1);
    assert_eq!(root_only.changes[0].path, ".");

    fs::create_dir(wc.join("untracked")).unwrap();
    fs::write(wc.join("rtl/top.sv"), "pending").unwrap();
    ignore("rtl/sim.log");
    let mut commit = WriteRequest::new(&wc, WriteOp::SvnCommit);
    commit.message = Some("ignore generated logs".into());
    for dir in [".", "rtl"] {
        let st = status(&wc);
        assert!(st.changes.iter().any(|c| c.path == dir && c.is_directory));
        let patch = vp_vcs::svn::patch(&wc, &[dir.into()], &SystemRunner).unwrap();
        assert!(patch.contains("svn:ignore"));
        assert!(!patch.contains("pending"));
        commit.paths = vec![dir.into()];
        let result = run_write_with(&commit, &SystemWriteRunner).unwrap();
        assert!(result.success, "{}", result.stderr);
        assert!(!status(&wc).changes.iter().any(|c| c.path == dir));
    }
    let remaining = status(&wc).changes;
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].path, "rtl/top.sv");
}
