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
