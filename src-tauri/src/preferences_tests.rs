use super::*;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::{
    process::Command,
    sync::{mpsc, Arc, Barrier},
    thread,
    time::{Duration, Instant},
};
static NEXT: AtomicU64 = AtomicU64::new(1);
struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "nw-prefs-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&p).unwrap();
        Self(fs::canonicalize(p).unwrap())
    }
    fn state(&self) -> PreferencesState {
        PreferencesState::new(self.0.join("config"))
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn changed() -> DisplayPreferences {
    DisplayPreferences {
        editor_font_size: 20,
        reader_style: ReaderStyle::Sepia,
        reader_font: ReaderFont::Serif,
        ..DisplayPreferences::default()
    }
}
#[test]
fn defaults_and_real_roundtrip() {
    let b = Sandbox::new();
    let s = b.state();
    let missing = s.load().unwrap();
    assert_eq!(missing.revision, "absent");
    assert_eq!(
        serde_json::to_value(&missing.preferences).unwrap(),
        serde_json::json!({"schemaVersion":1,"appThemeId":"noteweave","editorFontSize":14,"editorFont":"monospace","indentSize":4,"lineWrapping":false,"lineNumbers":true,"readerStyle":"paper","readerFont":"system","readerFontSize":16,"readerLineHeight":1.7,"readerWidth":800,"outlineVisible":false,"memoAutoSave":false,"aids":{"bracketColors":true,"bracketMatch":true,"indentGuides":true,"sameText":true,"folding":true,"stickyLines":false,"hiddenChars":true,"trailingSpace":false,"todoMarks":true,"colorSwatches":true,"closeBrackets":false,"problems":true,"problemText":true,"csvColumns":true,"logLevels":true,"maskEnv":false}})
    );
    assert!(!s.core.config.join("preferences.json").exists());
    let saved = s.save("absent", changed()).unwrap();
    assert_ne!(saved.revision, "absent");
    assert_eq!(saved.preferences, changed());
    assert_eq!(b.state().load().unwrap(), saved);
}
#[test]
fn legacy_theme_missing_is_read_without_rewrite_and_theme_roundtrip() {
    let b = Sandbox::new();
    let s = b.state();
    s.save("absent", DisplayPreferences::default()).unwrap();
    let path = s.core.config.join("preferences.json");
    let mut legacy = serde_json::to_value(DisplayPreferences::default()).unwrap();
    legacy.as_object_mut().unwrap().remove("appThemeId");
    let raw = serde_json::to_vec(&legacy).unwrap();
    fs::write(&path, &raw).unwrap();
    let loaded = s.load().unwrap();
    assert_eq!(loaded.preferences.app_theme_id, AppTheme::Noteweave);
    assert_eq!(fs::read(&path).unwrap(), raw);
    let mut next = loaded.preferences;
    next.app_theme_id = AppTheme::Dracula;
    let saved = s.save(&loaded.revision, next).unwrap();
    assert_eq!(b.state().load().unwrap(), saved);
    assert_eq!(saved.preferences.reader_style, ReaderStyle::Paper);
}
#[test]
fn legacy_editor_preferences_default_without_rewrite_and_roundtrip() {
    let b = Sandbox::new();
    let s = b.state();
    s.save("absent", DisplayPreferences::default()).unwrap();
    let path = s.core.config.join("preferences.json");
    let mut legacy = serde_json::to_value(DisplayPreferences::default()).unwrap();
    let fields = legacy.as_object_mut().unwrap();
    fields.remove("editorFont");
    fields.remove("indentSize");
    fields.insert("readerFont".into(), "IBM Plex Sans KR".into());
    let raw = serde_json::to_vec(&legacy).unwrap();
    fs::write(&path, &raw).unwrap();
    let loaded = s.load().unwrap();
    let mut candidate = serde_json::to_value(&loaded.preferences).unwrap();
    assert_eq!(candidate["editorFont"], "monospace");
    assert_eq!(candidate["indentSize"], 4);
    assert_eq!(fs::read(&path).unwrap(), raw);
    candidate["editorFont"] = "Menlo".into();
    candidate["indentSize"] = 2.into();
    let saved = s.save(&loaded.revision, serde_json::from_value(candidate.clone()).unwrap()).unwrap();
    assert_eq!(b.state().load().unwrap(), saved);
    assert_eq!(serde_json::to_value(saved.preferences).unwrap(), candidate);
}
#[test]
fn invalid_file_and_candidate_preserve_bytes() {
    let b = Sandbox::new();
    let s = b.state();
    s.save("absent", DisplayPreferences::default()).unwrap();
    let path = s.core.config.join("preferences.json");
    let valid = fs::read(&path).unwrap();
    for value in [
        serde_json::json!({"schemaVersion":2}),
        serde_json::json!({"path":"/synthetic/document.txt"}),
        serde_json::json!({"editorFontSize":11}),
        serde_json::json!({"editorFont":"a;break"}),
        serde_json::json!({"editorFont":"bad\u{0085}name"}),
        serde_json::json!({"editorFont":null}),
        serde_json::json!({"indentSize":3}),
        serde_json::json!({"indentSize":"2"}),
        serde_json::json!({"indentSize":null}),
        serde_json::json!({"readerStyle":"unknown"}),
        serde_json::json!({"appThemeId":"unknown"}),
        serde_json::json!({"readerLineHeight":2.3}),
    ] {
        let mut base = serde_json::to_value(DisplayPreferences::default()).unwrap();
        for (k, v) in value.as_object().unwrap() {
            base[k] = v.clone();
        }
        let raw = serde_json::to_vec(&base).unwrap();
        fs::write(&path, &raw).unwrap();
        assert!(s.load().is_err());
        assert!(s.save("absent", changed()).is_err());
        assert_eq!(fs::read(&path).unwrap(), raw);
    }
    fs::write(&path, b"{bad JSON").unwrap();
    assert!(s.load().is_err());
    assert_eq!(fs::read(&path).unwrap(), b"{bad JSON");
    fs::write(&path, &valid).unwrap();
    let before = s.load().unwrap();
    let mut bad = changed();
    bad.reader_width = 1041;
    assert!(s.save(&before.revision, bad).is_err());
    assert_eq!(fs::read(&path).unwrap(), valid);
}
#[test]
fn strict_limits_and_no_silent_reset() {
    let b = Sandbox::new();
    let s = b.state();
    let base = s.save("absent", DisplayPreferences::default()).unwrap();
    let original = fs::read(s.core.config.join("preferences.json")).unwrap();
    for n in [11, 29] {
        let mut p = changed();
        p.editor_font_size = n;
        assert!(s.save(&base.revision, p).is_err());
    }
    for v in [1.29, 2.21, f64::NAN, f64::INFINITY] {
        let mut p = changed();
        p.reader_line_height = v;
        assert!(s.save(&base.revision, p).is_err());
    }
    assert_eq!(
        fs::read(s.core.config.join("preferences.json")).unwrap(),
        original
    );
    let huge = vec![b' '; 65537];
    fs::write(s.core.config.join("preferences.json"), &huge).unwrap();
    assert!(s.load().is_err());
    assert_eq!(
        fs::read(s.core.config.join("preferences.json")).unwrap(),
        huge
    );
}
#[test]
fn two_instances_stale_and_simultaneous_writer() {
    let b = Sandbox::new();
    let a = b.state();
    let c = b.state();
    let ar = a.load().unwrap();
    let cr = c.load().unwrap();
    let saved = a.save(&ar.revision, changed()).unwrap();
    assert_eq!(
        c.save(&cr.revision, DisplayPreferences::default())
            .unwrap_err()
            .kind,
        "stale"
    );
    let gate = Arc::new(Barrier::new(3));
    let mut handles = Vec::new();
    for size in [18, 19] {
        let state = b.state();
        let revision = saved.revision.clone();
        let gate = gate.clone();
        handles.push(thread::spawn(move || {
            gate.wait();
            let mut p = changed();
            p.editor_font_size = size;
            state.save(&revision, p)
        }));
    }
    gate.wait();
    let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| r.as_ref().is_err_and(|e| e.kind == "stale"))
            .count(),
        1
    );
    assert!(matches!(
        a.load().unwrap().preferences.editor_font_size,
        18 | 19
    ));
}
#[test]
fn symlink_data_lock_and_config_rejected() {
    let b = Sandbox::new();
    let outside = b.0.join("sentinel");
    fs::write(&outside, b"keep").unwrap();
    let s = b.state();
    fs::create_dir_all(&s.core.config).unwrap();
    symlink(&outside, s.core.config.join("preferences.json")).unwrap();
    assert_eq!(s.load().unwrap_err().kind, "scope");
    assert!(s.save("absent", changed()).is_err());
    assert_eq!(fs::read(&outside).unwrap(), b"keep");
    fs::remove_file(s.core.config.join("preferences.json")).unwrap();
    fs::remove_file(s.core.config.join("preferences.lock")).unwrap();
    symlink(&outside, s.core.config.join("preferences.lock")).unwrap();
    assert_eq!(s.load().unwrap_err().kind, "scope");
    let alias = b.0.join("alias");
    symlink(&s.core.config, &alias).unwrap();
    assert_eq!(
        PreferencesState::new(alias).load().unwrap_err().kind,
        "scope"
    );
}
#[test]
fn actual_permission_failure_preserves_original() {
    let b = Sandbox::new();
    let s = b.state();
    let saved = s.save("absent", DisplayPreferences::default()).unwrap();
    let original = fs::read(s.core.config.join("preferences.json")).unwrap();
    fs::set_permissions(&s.core.config, fs::Permissions::from_mode(0o500)).unwrap();
    let failed = s.save(&saved.revision, changed());
    fs::set_permissions(&s.core.config, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(failed.is_err());
    assert_eq!(
        fs::read(s.core.config.join("preferences.json")).unwrap(),
        original
    );
    assert!(!fs::read_dir(&s.core.config).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .ends_with(".tmp")));
}
#[test]
#[ignore]
fn lock_holder_child() {
    let Some(root) = std::env::var_os("NOTEWEAVE_PREF_TEST_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(root.join("config/preferences.lock"))
        .unwrap();
    file.lock().unwrap();
    fs::write(root.join("waiting"), b"locked").unwrap();
    let until = Instant::now() + Duration::from_secs(5);
    while !root.join("release").exists() {
        assert!(Instant::now() < until);
        thread::sleep(Duration::from_millis(5));
    }
    file.unlock().unwrap();
}
#[test]
fn actual_cross_process_lock_serializes_save() {
    let b = Sandbox::new();
    let s = b.state();
    let first = s.save("absent", DisplayPreferences::default()).unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "preferences::tests::lock_holder_child",
            "--ignored",
            "--nocapture",
        ])
        .env("NOTEWEAVE_PREF_TEST_ROOT", &b.0)
        .spawn()
        .unwrap();
    let until = Instant::now() + Duration::from_secs(3);
    while !b.0.join("waiting").exists() {
        assert!(Instant::now() < until);
        thread::sleep(Duration::from_millis(5));
    }
    let state = b.state();
    let (tx, rx) = mpsc::channel();
    let worker = thread::spawn(move || {
        tx.send(state.save(&first.revision, changed())).unwrap();
    });
    assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
    fs::write(b.0.join("release"), b"release").unwrap();
    assert!(rx.recv_timeout(Duration::from_secs(3)).unwrap().is_ok());
    worker.join().unwrap();
    assert!(child.wait().unwrap().success());
    assert_eq!(s.load().unwrap().preferences, changed());
}

#[test]
fn supported_boundary_values_roundtrip() {
    let b = Sandbox::new();
    let s = b.state();
    let mut revision = "absent".to_string();
    for (font, height, width, style) in [
        (12, 1.3, 480, ReaderStyle::Night),
        (28, 2.2, 1040, ReaderStyle::Sepia),
    ] {
        let preferences = DisplayPreferences {
            editor_font_size: font,
            reader_font_size: font,
            reader_line_height: height,
            reader_width: width,
            reader_style: style,
            line_wrapping: true,
            line_numbers: false,
            outline_visible: true,
            ..DisplayPreferences::default()
        };
        let saved = s.save(&revision, preferences.clone()).unwrap();
        assert_eq!(s.load().unwrap().preferences, preferences);
        revision = saved.revision;
    }
}
#[test]
fn actual_rename_and_cleanup_failure_preserve_original_and_report_temp() {
    let b = Sandbox::new();
    let s = b.state();
    let saved = s.save("absent", DisplayPreferences::default()).unwrap();
    let original = fs::read(s.core.config.join("preferences.json")).unwrap();
    let directory = s.core.config.clone();
    // 주입 Err가 아니라 실제 temp 생성/fsync 뒤 자기 디렉터리 권한으로 rename/unlink를 거부해.
    *s.core.before_rename.lock().unwrap() = Some(Box::new(move || {
        fs::set_permissions(directory, fs::Permissions::from_mode(0o500)).unwrap()
    }));
    let failed = s.save(&saved.revision, changed());
    fs::set_permissions(&s.core.config, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(failed.unwrap_err().message.contains("임시 설정을 남겼어"));
    assert_eq!(
        fs::read(s.core.config.join("preferences.json")).unwrap(),
        original
    );
    let temps: Vec<_> = fs::read_dir(&s.core.config)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "tmp"))
        .collect();
    assert_eq!(temps.len(), 1);
    let preserved: DisplayPreferences =
        serde_json::from_slice(&fs::read(&temps[0]).unwrap()).unwrap();
    assert_eq!(preserved, changed());
}

#[test]
fn memo_auto_save_stays_out_of_the_file_that_0_1_1_reads() {
    let b = Sandbox::new();
    let s = b.state();
    let on = DisplayPreferences { memo_auto_save: true, ..changed() };
    let saved = s.save("absent", on.clone()).unwrap();
    assert_eq!(b.state().load().unwrap(), saved);
    assert_eq!(saved.preferences, on);
    let raw: serde_json::Value = serde_json::from_slice(&fs::read(s.core.config.join(DATA)).unwrap()).unwrap();
    let mut known = serde_json::to_value(changed()).unwrap();
    known.as_object_mut().unwrap().remove("memoAutoSave");
    known.as_object_mut().unwrap().remove("aids");
    assert_eq!(raw, known);
    // 켜고 끈 것도 다른 창이 알아야 해서 revision이 달라져.
    let off = s.save(&saved.revision, changed()).unwrap();
    assert_ne!(off.revision, saved.revision);
    assert_eq!(s.save(&saved.revision, on).unwrap_err().kind, "stale");
    assert!(!s.core.config.join(AUTO_SAVE).exists());
    fs::write(s.core.config.join(AUTO_SAVE), b"true").unwrap();
    assert_eq!(s.load().unwrap(), off);
}

#[test]
fn editor_aids_stay_out_of_the_file_that_0_3_0_reads() {
    let b = Sandbox::new();
    let s = b.state();
    let aids = EditorAids { sticky_lines: true, bracket_colors: false, ..EditorAids::default() };
    let on = DisplayPreferences { aids, memo_auto_save: true, ..changed() };
    let saved = s.save("absent", on.clone()).unwrap();
    assert_eq!(saved.preferences, on);
    assert_eq!(b.state().load().unwrap(), saved);
    let raw: serde_json::Value = serde_json::from_slice(&fs::read(s.core.config.join(DATA)).unwrap()).unwrap();
    assert!(raw.get("aids").is_none());
    // 다른 창이 도우미만 바꿔도 알아야 해서 revision이 달라져.
    let other = s.save(&saved.revision, DisplayPreferences { aids: EditorAids { mask_env: true, ..EditorAids::default() }, ..on.clone() }).unwrap();
    assert_ne!(other.revision, saved.revision);
    assert_eq!(s.save(&saved.revision, on.clone()).unwrap_err().kind, "stale");
    // 새 버전이 적은 모르는 항목과 빠진 항목이 있어도 나머지를 읽고, 깨졌으면 처음 값을 써.
    fs::write(s.core.config.join(AIDS), br#"{"folding":false,"later":1}"#).unwrap();
    let mixed = s.load().unwrap();
    assert_eq!(mixed.preferences.aids, EditorAids { folding: false, ..EditorAids::default() });
    fs::write(s.core.config.join(AIDS), b"{").unwrap();
    assert_eq!(s.load().unwrap().preferences.aids, EditorAids::default());
    let broken = s.load().unwrap();
    let next = s.save(&broken.revision, DisplayPreferences { aids: EditorAids { problems: false, ..EditorAids::default() }, ..on.clone() }).unwrap();
    s.save(&next.revision, DisplayPreferences { aids: EditorAids::default(), ..on }).unwrap();
    assert!(!s.core.config.join(AIDS).exists());
}
