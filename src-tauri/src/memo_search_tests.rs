use super::*;
use std::{fs, path::PathBuf, sync::atomic::AtomicU64};
static NEXT: AtomicU64 = AtomicU64::new(1);
struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "nw-memo-search-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(p.join("memos/업무")).unwrap();
        Self(fs::canonicalize(p).unwrap())
    }
    fn state(&self) -> MemoFolderState {
        MemoFolderState::new(self.0.join("memos"), self.0.join("state/memo-pins.json"))
    }
    fn write(&self, name: &str, text: impl AsRef<[u8]>) {
        fs::write(self.0.join("memos").join(name), text).unwrap();
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn find(text: &str, query: &str) -> Option<Found> {
    scan(text.as_bytes(), &fold(query), &AtomicBool::new(false)).unwrap()
}
fn part(f: &Found) -> String {
    let units = f.excerpt.encode_utf16().collect::<Vec<_>>();
    String::from_utf16(&units[f.match_from as usize..f.match_to as usize]).unwrap()
}
#[test]
fn case_hangul_forms_and_utf16_positions() {
    let nfd = "\u{1112}\u{116c}\u{110b}\u{1174}\u{1105}\u{1169}\u{11a8}"; // 회의록의 조합형
    assert!(nfd.chars().count() > 3);
    for (text, query) in [(nfd, "회의록"), ("회의록", nfd), ("ABC회의록", "abc회의"), ("Ünï", "üNÏ")] {
        assert!(find(text, query).is_some(), "{text} {query}");
    }
    // 완성형처럼 조합형도 글자 단위로 비교해. '가'로 '각'이 찾아지면 안 돼.
    assert!(find("각", "가").is_none() && find("\u{1100}\u{1161}\u{11a8}", "가").is_none());
    let f = find("\u{feff}첫 줄\r\n둘\r😀 앞 회의록 뒤\n회의록", "회의록").unwrap();
    assert_eq!((f.line, f.column, f.count), (3, 5, 2));
    assert_eq!(part(&f), "회의록");
    let f = find(&format!("😀{nfd}끝"), "회의록").unwrap();
    assert_eq!((f.column, part(&f).as_str()), (2, nfd));
    assert_eq!(find("aaaa", "aa").unwrap().count, 2);
    assert!(find("앞\n뒤", "앞뒤").is_none());
    assert_eq!(find("할 일 #태그", "#태그").unwrap().column, 4);
    // 조합형 바로 뒤의 완성형은 한 번에 두 번 일치해.
    let f = find("첫\n\u{1100}\u{1161}\u{11a8}각", "각").unwrap();
    assert_eq!((f.line, f.column, f.count), (2, 0, 2));
}
#[test]
fn long_line_and_chunk_edges_keep_a_short_excerpt() {
    for pad in [CHUNK - 2, CHUNK - 1, CHUNK, 3 * CHUNK + 1] {
        let text = format!("{}가나다{}", "x".repeat(pad), "y".repeat(CHUNK));
        let f = find(&text, "가나다").unwrap();
        assert_eq!((f.column, f.count), (pad as u64, 1));
        assert_eq!(part(&f), "가나다");
        assert!(f.excerpt.chars().count() <= 200);
    }
    let query = "가".repeat(MAX_QUERY_UTF16 / 2);
    let text = format!("{}{query}", "앞".repeat(3000));
    assert_eq!(part(&find(&text, &query).unwrap()), query);
}
#[test]
fn searches_titles_and_bodies_and_reports_skipped() {
    let b = Sandbox::new();
    let s = b.state();
    b.write("장보기.md", "우유\n- 두부");
    b.write("업무/두부 회사.md", "주소만 있음");
    b.write("깨짐.txt", [0xff, 0xfe, 0x00]);
    b.write("무관.md", "없음");
    let mut r = s.search("main", "1", "두부").unwrap();
    r.hits.sort_by(|a, b| a.name.cmp(&b.name));
    assert_eq!((r.complete, r.scanned_files, r.skipped_files), (true, 3, 1));
    assert_eq!(r.hits.len(), 2);
    let title = &r.hits[0];
    assert_eq!((title.name.as_str(), title.title_matched, title.line, title.count), ("업무/두부 회사.md", true, 0, 0));
    let body = &r.hits[1];
    assert_eq!((body.name.as_str(), body.title_matched, body.line, body.column), ("장보기.md", false, 2, 2));
    assert_eq!((body.excerpt.as_str(), body.match_from, body.match_to), ("- 두부", 2, 4));
    for query in ["", "  ", "두\n부", &"x".repeat(MAX_QUERY_UTF16 + 1)] {
        assert_eq!(s.search("main", "2", query).unwrap_err().kind, "format");
    }
}
#[test]
fn cancel_before_and_during_and_window_scope() {
    let b = Sandbox::new();
    let s = b.state();
    b.write("a.md", "내용");
    s.searches().cancel("main", "먼저").unwrap();
    assert_eq!(s.search("main", "먼저", "내용").unwrap_err().kind, "cancelled");
    s.searches().cancel("other", "x").unwrap();
    assert_eq!(s.search("main", "x", "내용").unwrap().hits.len(), 1);
    // 끝나지 않는 파일을 읽는 중에도 취소돼.
    struct Endless<'a>(&'a AtomicBool, u32);
    impl Read for Endless<'_> {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            out.fill(b'a');
            self.1 += 1;
            if self.1 == 20 {
                self.0.store(true, Ordering::Release);
            }
            Ok(out.len())
        }
    }
    let flag = AtomicBool::new(false);
    assert_eq!(scan(Endless(&flag, 0), &fold("없음"), &flag).err().unwrap().kind, "cancelled");
    let held = (0..MAX_ACTIVE)
        .map(|n| s.searches().start(("main".into(), n.to_string())).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(s.search("main", "9", "내용").unwrap_err().kind, "busy");
    s.searches().cancel_window("other").unwrap();
    assert!(held.iter().all(|r| !r.cancel.load(Ordering::Acquire)));
    s.searches().cancel_window("main").unwrap();
    assert!(held.iter().all(|r| r.cancel.load(Ordering::Acquire)));
    drop(held);
    assert!(s.search("main", "9", "내용").is_ok());
}
#[test]
fn hit_limit_is_reported() {
    let b = Sandbox::new();
    let s = b.state();
    for n in 0..=MAX_HITS {
        b.write(&format!("{n}.md"), "같은 말");
    }
    let r = s.search("main", "1", "같은").unwrap();
    assert_eq!((r.hits.len(), r.complete), (MAX_HITS, false));
}
