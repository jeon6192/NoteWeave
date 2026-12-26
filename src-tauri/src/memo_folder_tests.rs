use super::*;
use std::{
    os::unix::fs::{symlink, PermissionsExt},
    sync::atomic::{AtomicU64, Ordering},
};
static NEXT: AtomicU64 = AtomicU64::new(1);
struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "nw-memos-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(p.join("memos")).unwrap();
        Self(fs::canonicalize(p).unwrap())
    }
    fn state(&self) -> MemoFolderState {
        MemoFolderState::new(self.0.join("memos"), self.0.join("state/memo-pins.json"))
    }
    fn write(&self, name: &str, text: &str) -> PathBuf {
        let p = self.0.join("memos").join(name);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, text).unwrap();
        p
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn names(l: &MemoListing) -> Vec<&str> {
    let mut n = l.entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>();
    n.sort();
    n
}
#[test]
fn flat_folder_keeps_names_pins_and_rename() {
    let b = Sandbox::new();
    let (s, w) = (b.state(), WindowState::default());
    b.write("가.md", "1");
    b.write("나.txt", "2");
    b.write(".숨김.md", "3");
    b.write("그림.png", "4");
    symlink(b.0.join("memos/가.md"), b.0.join("memos/링크.md")).unwrap();
    let l = s.list().unwrap();
    assert_eq!(names(&l), ["가.md", "나.txt"]);
    assert!(l.folders.is_empty() && !l.truncated && l.skipped_folders.is_empty());
    assert!(l.entries.iter().all(|e| e.folder.is_empty()));
    s.set_pinned("가.md", true).unwrap();
    let e = s.rename(&w, "가.md", "다").unwrap();
    assert_eq!((e.name.as_str(), e.folder.as_str(), e.pinned), ("다.md", "", true));
    // 0.1.1은 이름 배열을 읽어.
    let raw = fs::read(b.0.join("state/memo-pins.json")).unwrap();
    assert_eq!(serde_json::from_slice::<Vec<String>>(&raw).unwrap(), ["다.md"]);
    assert_eq!(s.rename(&w, "다.md", "나").unwrap().name, "나.md");
}
#[test]
fn subfolders_list_rename_pin_and_hide_attachments() {
    let b = Sandbox::new();
    let (s, w) = (b.state(), WindowState::default());
    b.write("맨위.md", "");
    b.write("업무/회의.md", "");
    b.write("업무/2026/계획.md", "");
    b.write("업무/회의 첨부 3f9a2c/메모.txt", "");
    b.write(".숨김/안.md", "");
    fs::create_dir(b.0.join("memos/빈 폴더")).unwrap();
    symlink(b.0.join("memos/업무"), b.0.join("memos/바로가기")).unwrap();
    let l = s.list().unwrap();
    assert_eq!(names(&l), ["맨위.md", "업무/2026/계획.md", "업무/회의.md"]);
    assert_eq!(l.folders, ["빈 폴더", "업무", "업무/2026"]);
    assert!(!l.truncated);
    s.set_pinned("업무/회의.md", true).unwrap();
    let e = s.rename(&w, "업무/회의.md", "주간/회의").unwrap();
    assert_eq!((e.name.as_str(), e.folder.as_str(), e.pinned), ("업무/주간 회의.md", "업무", true));
    assert!(s.resolve("업무/회의 첨부 3f9a2c/메모.txt").is_err());
}
#[test]
fn paths_outside_the_memo_folder_are_rejected() {
    let b = Sandbox::new();
    let (s, w) = (b.state(), WindowState::default());
    b.write("work/a.md", "안");
    fs::create_dir(b.0.join("밖")).unwrap();
    fs::write(b.0.join("밖/b.md"), "밖").unwrap();
    symlink(b.0.join("밖"), b.0.join("memos/link")).unwrap();
    symlink(b.0.join("밖/b.md"), b.0.join("memos/work/c.md")).unwrap();
    let absolute = b.0.join("밖/b.md").to_string_lossy().into_owned();
    for name in [
        "../밖/b.md", "work/../../밖/b.md", "./work/a.md", "work//a.md", "/work/a.md", "work/a.md/", "",
        "link/b.md", "work/c.md", "work\\a.md", "work/.a.md", "work/a.md\0", absolute.as_str(),
    ] {
        assert!(s.resolve(name).is_err(), "{name}");
        assert!(s.set_pinned(name, true).is_err(), "{name}");
        assert!(s.rename(&w, name, "x").is_err(), "{name}");
    }
    // 대소문자를 구분하지 않는 볼륨에서도 별칭으로 열리지 않아.
    assert!(s.resolve("WORK/a.md").is_err() && s.resolve("work/A.md").is_err());
    for folder in ["..", "work/..", "/work", "link", "link/안", ".x", "work/", "WORK/안"] {
        assert!(s.create_folder(&format!("{folder}/새 폴더")).is_err(), "{folder}");
    }
    assert_eq!(fs::read_dir(b.0.join("밖")).unwrap().count(), 1);
    assert_eq!(fs::read(b.0.join("밖/b.md")).unwrap(), "밖".as_bytes());
}
#[test]
fn create_folder_cleans_name_and_never_replaces() {
    let b = Sandbox::new();
    let s = b.state();
    fs::remove_dir(b.0.join("memos")).unwrap();
    assert_eq!(s.create_folder("업무").unwrap().folder, "업무");
    assert_eq!(s.create_folder("업무/ 새: 폴더 ").unwrap().folder, "업무/새 폴더");
    assert_eq!(s.create_folder("업무").unwrap_err().kind, "conflict");
    assert!(s.create_folder("없음/안").is_err());
    assert_eq!(s.create_folder("..").unwrap_err().kind, "format");
    assert_eq!(s.create_folder("회의 첨부 3f9a2c").unwrap_err().kind, "format");
    assert_eq!(s.list().unwrap().folders, ["업무", "업무/새 폴더"]);
}
#[test]
fn deep_unreadable_and_oversized_trees_are_reported() {
    let b = Sandbox::new();
    let s = b.state();
    let deep = ["a"; MAX_DEPTH].join("/");
    b.write(&format!("{deep}/보임.md"), "");
    b.write(&format!("{deep}/b/안 보임.md"), "");
    let l = s.list().unwrap();
    assert_eq!(names(&l), [format!("{deep}/보임.md")]);
    assert_eq!(l.skipped_folders, [format!("{deep}/b")]);
    assert!(l.truncated);
    assert_eq!(s.create_folder(&format!("{deep}/c")).unwrap_err().kind, "format");
    fs::remove_dir_all(b.0.join("memos/a")).unwrap();
    b.write("보임.md", "");
    b.write("잠김/안.md", "");
    let locked = b.0.join("memos/잠김");
    fs::set_permissions(&locked, fs::Permissions::from_mode(0)).unwrap();
    let l = s.list();
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
    let l = l.unwrap();
    assert_eq!((names(&l), l.truncated), (vec!["보임.md"], true));
    assert_eq!(l.skipped_folders, ["잠김"]);
    for n in 0..MAX_FOLDERS {
        fs::create_dir(b.0.join(format!("memos/f{n}"))).unwrap();
    }
    let l = s.list().unwrap();
    assert_eq!((l.folders.len(), l.truncated), (MAX_FOLDERS, true));
}
const A: &str = "[그림](%ED%9A%8C%EC%9D%98%20%EC%B2%A8%EB%B6%80%203f9a2c/1.png)"; // 회의 첨부 3f9a2c/1.png
fn fake_trash(path: &Path) -> Result<(), AppError> {
    let bin = path.ancestors().find(|p| p.ends_with("memos")).unwrap().with_file_name("휴지통");
    fs::create_dir_all(&bin).unwrap();
    fs::rename(path, bin.join(path.file_name().unwrap())).map_err(AppError::io)
}
#[test]
fn move_takes_only_attachments_used_by_that_memo() {
    let b = Sandbox::new();
    let (s, w) = (b.state(), WindowState::default());
    b.write("회의.md", &format!("{A}\n![](공유 첨부 aaaaaa/1.png) ![](../밖 첨부 cccccc/1.png)"));
    b.write("다른.md", "![](<공유 첨부 aaaaaa/1.png>)");
    b.write("회의 첨부 3f9a2c/1.png", "1");
    b.write("공유 첨부 aaaaaa/1.png", "2");
    b.write("무관 첨부 bbbbbb/1.png", "3");
    b.write("업무/있음.md", "");
    s.set_pinned("회의.md", true).unwrap();
    let m = s.move_to(&w, "회의.md", "업무").unwrap();
    assert_eq!((m.entry.name.as_str(), m.entry.folder.as_str(), m.entry.pinned), ("업무/회의.md", "업무", true));
    assert!(m.notice.unwrap().contains("공유 첨부 aaaaaa"));
    let at = |p: &str| b.0.join("memos").join(p).exists();
    assert!(at("업무/회의 첨부 3f9a2c/1.png") && !at("회의 첨부 3f9a2c"));
    assert!(at("공유 첨부 aaaaaa/1.png") && at("무관 첨부 bbbbbb/1.png"));
    let back = s.move_to(&w, "업무/회의.md", "").unwrap();
    assert_eq!((back.entry.name.as_str(), back.notice), ("회의.md", None));
    assert!(at("회의 첨부 3f9a2c/1.png"));
    assert_eq!(s.list().unwrap().entries.iter().filter(|e| e.pinned).count(), 1);
}
#[test]
fn failed_move_restores_everything() {
    let b = Sandbox::new();
    let (s, w) = (b.state(), WindowState::default());
    b.write("회의.md", &format!("{A} ![](회의 첨부 ffffff/1.png)"));
    b.write("회의 첨부 3f9a2c/1.png", "1");
    b.write("회의 첨부 ffffff/1.png", "2");
    b.write("업무/회의 첨부 ffffff/1.png", "기존");
    assert_eq!(s.move_to(&w, "회의.md", "업무").unwrap_err().kind, "conflict");
    let read = |p: &str| fs::read_to_string(b.0.join("memos").join(p)).unwrap();
    assert_eq!((read("회의 첨부 3f9a2c/1.png"), read("회의 첨부 ffffff/1.png")), ("1".into(), "2".into()));
    assert_eq!(read("업무/회의 첨부 ffffff/1.png"), "기존");
    assert!(read("회의.md").contains("3f9a2c") && !b.0.join("memos/업무/회의 첨부 3f9a2c").exists());
    fs::remove_dir_all(b.0.join("memos/업무/회의 첨부 ffffff")).unwrap();
    b.write("업무/회의.md", "기존 메모");
    assert_eq!(s.move_to(&w, "회의.md", "업무").unwrap_err().kind, "conflict");
    assert_eq!(read("업무/회의.md"), "기존 메모");
    assert!(b.0.join("memos/회의 첨부 3f9a2c").exists());
    for folder in ["없음", "..", "/", "업무/..", "회의 첨부 3f9a2c"] {
        assert!(s.move_to(&w, "회의.md", folder).is_err(), "{folder}");
    }
    w.ready("main").unwrap();
    w.claim("main", "doc", &b.0.join("memos/회의.md").to_string_lossy()).unwrap();
    assert_eq!(s.move_to(&w, "회의.md", "").unwrap_err().kind, "busy");
}
#[test]
fn trash_keeps_shared_attachments_and_reports_leftovers() {
    let b = Sandbox::new();
    let w = WindowState::default();
    let pins = b.0.join("state/memo-pins.json");
    let s = MemoFolderState::with_trash(b.0.join("memos"), pins.clone(), fake_trash);
    b.write("회의.md", &format!("{A} ![](공유 첨부 aaaaaa/1.png)"));
    b.write("사본.md", "![](공유 첨부 aaaaaa/1.png)");
    b.write("회의 첨부 3f9a2c/1.png", "1");
    b.write("공유 첨부 aaaaaa/1.png", "2");
    s.set_pinned("회의.md", true).unwrap();
    assert!(s.trash(&w, "회의.md").unwrap().notice.is_none());
    assert!(b.0.join("휴지통/회의.md").exists() && b.0.join("휴지통/회의 첨부 3f9a2c/1.png").exists());
    assert!(b.0.join("memos/공유 첨부 aaaaaa/1.png").exists());
    assert_eq!(fs::read(&pins).unwrap(), b"[]");
    fn only_files(path: &Path) -> Result<(), AppError> {
        if path.is_dir() { Err(err("io", "실패")) } else { fake_trash(path) }
    }
    let s = MemoFolderState::with_trash(b.0.join("memos"), pins, only_files);
    assert!(s.trash(&w, "사본.md").unwrap().notice.unwrap().contains("공유 첨부 aaaaaa"));
}
#[test]
fn leading_dots_never_hide_a_name() {
    let b = Sandbox::new();
    let (s, w) = (b.state(), WindowState::default());
    // 새 메모의 저장 창 제안도 clean_stem을 그대로 써.
    for (raw, stem) in [("../../밖", "밖"), (". .밖", "밖"), ("# ./.. / 밖", "밖"), ("...밖.v1", "밖.v1")] {
        assert_eq!(clean_stem(raw).as_deref(), Some(stem), "{raw}");
    }
    assert!([".", ". .", "../..", "/ . /"].iter().all(|raw| clean_stem(raw).is_none()));
    b.write("가.md", "1");
    assert_eq!(s.rename(&w, "가.md", "../../밖").unwrap().name, "밖.md");
    assert_eq!(s.create_folder(". .폴더").unwrap().folder, "폴더");
    let l = s.list().unwrap();
    assert_eq!((names(&l), l.folders.as_slice()), (vec!["밖.md"], ["폴더".to_string()].as_slice()));
    // 폴더 이름의 `/`는 경로라서 위로 나가는 칸은 그대로 거부해.
    assert_eq!(s.create_folder("../../밖").unwrap_err().kind, "format");
}
#[test]
fn folder_ending_with_a_date_is_not_an_attachment_folder() {
    let b = Sandbox::new();
    let (s, w) = (b.state(), WindowState::default());
    let dated = "업무 첨부 202601";
    assert_eq!(s.create_folder(dated).unwrap().folder, dated);
    b.write(&format!("{dated}/회의.md"), "찾을말");
    b.write("업무 첨부 20260a/숨김.md", "찾을말");
    b.write("맨위.md", &format!("[폴더]({dated}/회의.md)"));
    let l = s.list().unwrap();
    assert_eq!((names(&l), l.folders.as_slice()), (vec!["맨위.md", "업무 첨부 202601/회의.md"], [dated.to_string()].as_slice()));
    let found = s.search("main", "1", "찾을말").unwrap();
    assert_eq!(found.hits.iter().map(|h| h.name.as_str()).collect::<Vec<_>>(), ["업무 첨부 202601/회의.md"]);
    // 본문이 가리켜도 사용자 폴더는 첨부처럼 따라가지 않아.
    s.create_folder("딴 곳").unwrap();
    assert_eq!(s.move_to(&w, "맨위.md", "딴 곳").unwrap().notice, None);
    assert_eq!(s.move_to(&w, "딴 곳/맨위.md", dated).unwrap().entry.folder, dated);
    for _ in 0..2_000 {
        assert!(is_attachment_dir(&format!("회의{}", attachment_suffix())));
    }
}
#[test]
fn unsaved_paste_and_unreadable_notes_keep_attachments_in_place() {
    let b = Sandbox::new();
    let (s, w) = (b.state(), WindowState::default());
    let a = b.write("a.md", "아직 저장하지 않음");
    let image = s.attach_image(&a, b"\x89PNG\r\n\x1a\n-").unwrap();
    b.write("b.md", &format!("![]({image})"));
    b.write("업무/있음.md", "");
    assert!(s.move_to(&w, "b.md", "업무").unwrap().notice.is_some());
    assert!(s.image(&a, &image).is_ok());
    s.move_to(&w, "업무/b.md", "").unwrap();
    // 붙여 넣은 메모가 없어지면 이 메모만 써.
    fs::remove_file(&a).unwrap();
    assert_eq!(s.move_to(&w, "b.md", "업무").unwrap().notice, None);
    // UTF-8이 아닌 메모가 옆에 있으면 쓰는지 알 수 없어.
    b.write("회의.md", A);
    b.write("회의 첨부 3f9a2c/1.png", "1");
    let old = b.write("옛.txt", "");
    fs::write(&old, b"\xb0\xa1").unwrap();
    assert!(s.move_to(&w, "회의.md", "업무").unwrap().notice.unwrap().contains("회의 첨부 3f9a2c"));
    assert!(b.0.join("memos/회의 첨부 3f9a2c").exists());
    // 그 메모 자신은 옮길 수 있고, 첨부는 확인하지 못했다고 알려.
    assert!(s.move_to(&w, "옛.txt", "업무").unwrap().notice.unwrap().contains("UTF-8"));
    // 커서 읽지 않은 메모도 같아.
    let big = b.write("큰.sql", "");
    fs::OpenOptions::new().write(true).open(&big).unwrap().set_len(1 << 30).unwrap();
    s.move_to(&w, "업무/회의.md", "").unwrap();
    assert!(s.move_to(&w, "회의.md", "업무").unwrap().notice.unwrap().contains("회의 첨부 3f9a2c"));
    assert!(s.move_to(&w, "큰.sql", "업무").unwrap().notice.is_some());
    assert_eq!(s.move_to(&w, "업무/회의.md", "").unwrap().notice, None);
    assert_eq!(s.move_to(&w, "회의.md", "업무").unwrap().notice, None);
    assert!(b.0.join("memos/업무/회의 첨부 3f9a2c/1.png").exists());
}
#[test]
fn attachment_folders_do_not_use_up_the_memo_limit() {
    let b = Sandbox::new();
    for n in 0..5 {
        b.write(&format!("{n}.md"), "");
        b.write(&format!("{n} 첨부 aaaaa{n}/1.png"), "");
    }
    let walk = |entries, attachments| {
        let w = MemoFolderState::walk(&b.0.join("memos"), entries, attachments).unwrap();
        (w.files.len(), w.truncated)
    };
    assert_eq!(walk(5, 5), (5, false));
    assert!(walk(4, 5).1 && walk(5, 4).1);
}
