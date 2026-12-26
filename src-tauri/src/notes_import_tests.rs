//! 실제 메모 앱은 부르지 않아. 스크립트의 `run`을 가짜 메모 객체로 바꿔 osascript로 돌려.
use super::*;
use std::os::unix::fs::MetadataExt;
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/// 뒤에 붙인 `run`이 앞의 것을 대신해. WORLD는 계정 목록이고 시험마다 달라.
const FAKE: &str = r#"
const data = (text) => $.NSData.alloc.initWithBase64EncodedStringOptions(text, 0);
const PNG = '@PNG@';
const at = (text) => new Date(text);
const note = (id, name, body, more) => Object.assign({ id, name, body, created: at('2020-01-02T03:04:05Z'), modified: at('2021-02-03T04:05:06Z'), attachments: [] }, more);
const folder = (id, name, notes, folders) => ({ id, name, notes: notes || [], folders: folders || [] });
function fail(number, text) { const e = new Error(text); e.errorNumber = number; throw e; }
function fake(accounts) {
  const homes = new Map(), all = new Map();
  const dress = (f) => {
    for (const n of f.notes) { all.set(n.id, n); if (!n.smart) homes.set(n.id, n.home || f.id); }
    const notes = { id: () => f.notes.map((n) => n.id), modificationDate: () => f.notes.map((n) => n.modified) };
    return { id: () => f.id, name: () => f.name, notes, folders: () => f.folders.map(dress) };
  };
  const flat = (list) => list.flatMap((f) => [f, ...flat(f.folders)]);
  return {
    accounts: () => accounts.map((a) => ({ name: () => a.name, defaultFolder: { id: () => a.main || fail(-1728, 'none') }, folders: () => flat(a.folders).map(dress) })),
    notes: { byId: (id) => {
      const n = all.get(id);
      return {
        name: () => n.name, passwordProtected: () => !!n.locked, container: { id: () => homes.get(id) },
        creationDate: () => n.created, modificationDate: () => n.modified,
        body: () => { if (n.wait) delay(n.wait); return n.broken ? fail(n.broken, '읽기 실패') : n.body; },
        attachments: () => n.attachments.map((a) => ({ name: () => a.name, url: () => a.url || null, contentIdentifier: () => a.cid || null, raw: a })),
      };
    } },
    save: (a, options) => {
      if (a.raw.error || !a.raw.data) fail(a.raw.error || -10000, 'no data');
      if (a.raw.inside) {
        $.NSFileManager.defaultManager.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(String(options.in), true, $(), null);
        data(a.raw.data).writeToFileAtomically(String(options.in) + '/' + a.raw.inside, true);
      } else data(a.raw.data).writeToFileAtomically(String(options.in), true);
    },
  };
}
function patch(root, changes) {
  const path = root + '/config.json', config = JSON.parse($.NSString.stringWithContentsOfFileEncodingError(path, 4, null).js);
  $(JSON.stringify(Object.assign(config, changes))).writeToFileAtomicallyEncodingError(path, true, 4, null);
}
"#;
struct Bench {
    root: PathBuf,
    memos: MemoFolderState,
}
impl Bench {
    fn new(name: &str) -> Self {
        let root = fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("nw-import-test-{name}-{}", unique()));
        fs::create_dir_all(root.join("temp")).unwrap();
        let memos = MemoFolderState::new(root.join("memos"), root.join("pins.json"));
        Self { root, memos }
    }
    fn state(&self, world: &str) -> NotesImportState {
        self.patched(world, "{}")
    }
    /// 상한을 작게 바꿔서 돌려.
    fn patched(&self, world: &str, config: &str) -> NotesImportState {
        let fake = FAKE.replace("@PNG@", PNG);
        let script = format!("{SCRIPT}\n{fake}\nfunction run(argv) {{ patch(argv[0], {config}); exportNotes(fake({world}), argv[0]); }}");
        NotesImportState::with_script(self.root.join("temp"), self.root.join("record.jsonl"), script)
    }
    fn begin(&self, state: &NotesImportState) -> String {
        self.begin_scope(state, ImportScope::New)
    }
    fn begin_scope(&self, state: &NotesImportState, scope: ImportScope) -> String {
        state.begin("main", &self.memos, scope, |_, _, _| {}).unwrap().import_id
    }
    fn next(state: &NotesImportState, id: &str) -> Result<Option<ImportNote>, AppError> {
        loop {
            let next = state.next("main", id)?;
            if next.note.is_some() || !next.pending {
                return Ok(next.note);
            }
        }
    }
    /// 화면 대신 태그만 지워서 저장해.
    fn run(&self, state: &NotesImportState) -> (Vec<String>, ImportResult) {
        self.run_scope(state, ImportScope::New)
    }
    fn run_scope(&self, state: &NotesImportState, scope: ImportScope) -> (Vec<String>, ImportResult) {
        let id = self.begin_scope(state, scope);
        let mut names = Vec::new();
        while let Some(note) = Self::next(state, &id).unwrap() {
            names.push(state.store("main", &id, &self.memos, note.index, &markdown(&note.html)).unwrap().name);
        }
        names.sort();
        (names, state.end("main", &id).unwrap())
    }
    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.root.join("memos").join(name)).unwrap()
    }
    fn visible(&self) -> Vec<String> {
        fn walk(path: &Path, base: &Path, out: &mut Vec<String>) {
            for item in fs::read_dir(path).unwrap().flatten() {
                out.push(item.path().strip_prefix(base).unwrap().to_string_lossy().into());
                if item.path().is_dir() {
                    walk(&item.path(), base, out);
                }
            }
        }
        let (mut out, root) = (Vec::new(), self.root.join("memos"));
        walk(&root, &root, &mut out);
        out.sort();
        out
    }
    fn temp_is_empty(&self) -> bool {
        fs::read_dir(self.root.join("temp")).unwrap().next().is_none()
    }
}
impl Drop for Bench {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
fn markdown(html: &str) -> String {
    let (mut out, mut tag) = (String::new(), String::new());
    let mut inside = false;
    for c in html.chars() {
        match c {
            '<' => (inside, tag) = (true, String::new()),
            '>' => {
                inside = false;
                if let Some(at) = tag.find("src=\"") {
                    out.push_str(&format!("![]({})", tag[at + 5..].split('"').next().unwrap()));
                }
            }
            c if inside => tag.push(c),
            c => out.push(c),
        }
    }
    out
}
const BASIC: &str = r#"[{ name: 'iCloud', main: 'f1', folders: [
  folder('f1', 'Notes', [note('n1', '장보기', '<div>장보기</div>')]),
  folder('f2', '업무', [note('n2', '회의', '<div>회의 <img src="data:image/png;base64,' + PNG + '"></div>', { attachments: [
    { name: '사진.png', data: PNG }, { name: '계약서 (1).pdf', data: 'JVBERi0xLjQK' }, { name: '누리집', url: 'https://example.com/a(b)' }, { name: '빠진 것.zip' } ] })],
    [folder('f3', '2024/봄', [note('n3', '회의', '<div>다른 회의</div>')])]),
  folder('f4', '최근 삭제된 항목', [note('n4', '지운 것', 'x'), note('n5', '지운 것 2', 'x')]),
  folder('f5', '비밀', [note('n6', '비밀 일기', '', { locked: true })]),
] }, { name: 'On My Mac', main: 'g1', folders: [folder('g1', 'Notes', [])] }]"#;
#[test]
fn imports_folders_files_links_and_dates_then_skips_known_notes() {
    let bench = Bench::new("basic");
    let (names, result) = bench.run(&bench.state(BASIC));
    assert_eq!(names, ["업무/2024 봄/회의.md", "업무/회의.md", "장보기.md"]);
    assert_eq!((result.imported, result.skipped, result.trashed, result.remaining), (3, 0, 2, 0));
    assert_eq!(result.locked, ["비밀 일기"]);
    assert!(result.failed.is_empty() && result.notices.len() == 1 && result.notices[0].contains("전부 다시 가져와야"));
    assert_eq!(result.incomplete, [ImportIssue { title: "회의".into(), reason: "첨부를 꺼내지 못했어요: 빠진 것.zip".into() }]);
    let folder = bench.visible().into_iter().find(|n| n.starts_with("업무/회의 첨부 ") && n.matches('/').count() == 1).unwrap();
    let dir = encode_component(folder.strip_prefix("업무/").unwrap());
    assert!(dir.starts_with("회의%20첨부%20"));
    // 본문의 이미지가 첨부와 같은 bytes면 한 번만 저장하고, 나머지 첨부는 끝에 붙어.
    assert_eq!(
        bench.read("업무/회의.md"),
        format!("회의 ![]({dir}/1.png)\n\n[계약서 (1).pdf]({dir}/계약서%20%281%29.pdf)\n\n[누리집](https://example.com/a%28b%29)\n")
    );
    assert_eq!(fs::read(bench.root.join("memos").join(&folder).join("1.png")).unwrap(), decode_base64(PNG.as_bytes()).unwrap());
    let meta = fs::metadata(bench.root.join("memos/업무/회의.md")).unwrap();
    assert_eq!((millis(meta.modified().unwrap()), millis(meta.created().unwrap())), (1_612_325_106_000, 1_577_934_245_000));
    assert_eq!(meta.mode() & 0o777, 0o644);
    assert_eq!(bench.visible().iter().filter(|n| n.contains("noteweave")).count(), 0);
    assert!(bench.temp_is_empty());
    let raw = fs::read_to_string(bench.root.join("record.jsonl")).unwrap();
    assert!(!raw.contains("다른 회의") && raw.contains("n3"));
    // 다시 실행하면 건너뛰고, 그 뒤로 바뀐 메모는 수만 알려.
    let before = bench.visible();
    let changed = BASIC.replace("'<div>장보기</div>'", "'<div>고침</div>', { modified: at('2022-01-01T00:00:00Z') }");
    let (names, result) = bench.run(&bench.state(&changed));
    assert!(names.is_empty());
    assert_eq!((result.imported, result.skipped, result.changed), (0, 3, 1));
    assert_eq!((bench.visible(), bench.read("장보기.md")), (before, "장보기\n".into()));
}
#[test]
fn keeps_existing_files_and_separates_accounts() {
    let bench = Bench::new("accounts");
    fs::create_dir_all(bench.root.join("memos/iCloud")).unwrap();
    fs::write(bench.root.join("memos/iCloud/할 일.md"), "내 글").unwrap();
    fs::write(bench.root.join("memos/회사"), "폴더가 아닌 것").unwrap();
    let world = r#"[{ name: 'iCloud', main: null, folders: [folder('s', '스마트', [note('a', '할 일', '가', { smart: true })]), folder('f1', '메모', [note('a', '할 일', '가')])] },
      { name: '회사', main: 'g1', folders: [folder('g1', 'Notes', [note('b', '할 일', '나'), note('c', '../../밖', '다'), note('d', '할 일', '라')])] }]"#;
    let (names, _) = bench.run(&bench.state(world));
    assert_eq!(names, ["iCloud/할 일 2.md", "회사 2/할 일 2.md", "회사 2/할 일.md", "회사 2/밖.md"].map(String::from).into_iter().collect::<std::collections::BTreeSet<_>>().into_iter().collect::<Vec<_>>());
    assert_eq!(bench.read("iCloud/할 일.md"), "내 글");
    assert_eq!(bench.read("iCloud/할 일 2.md"), "가\n");
}
#[test]
fn a_failed_note_leaves_nothing_behind_and_the_rest_continue() {
    let bench = Bench::new("failed");
    let world = r#"[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [
      note('a', '못 읽음', 'x', { broken: -1728 }), note('b', '못 바꿈', '나'), note('c', '못 씀', '다', { attachments: [{ name: 'a.zip', data: PNG }] }), note('d', '남음', '라')])] }]"#;
    let state = bench.state(world);
    let id = bench.begin(&state);
    let b = Bench::next(&state, &id).unwrap().unwrap();
    assert_eq!(state.store("main", &id, &bench.memos, b.index + 1, "x").unwrap_err().kind, "protocol");
    assert_eq!(state.store("document-2", &id, &bench.memos, b.index, "x").unwrap_err().kind, "scope");
    assert_eq!(Bench::next(&state, &id).unwrap().unwrap().index, b.index);
    state.skip("main", &id, b.index, "표를 바꾸지 못했어").unwrap();
    let c = Bench::next(&state, &id).unwrap().unwrap();
    // 기록을 못 쓰면 파일도 만들지 않아.
    fs::remove_file(bench.root.join("record.jsonl")).unwrap();
    fs::create_dir(bench.root.join("record.jsonl")).unwrap();
    assert_eq!(state.store("main", &id, &bench.memos, c.index, "다").unwrap_err().kind, "io");
    state.skip("main", &id, c.index, "다시 알림").unwrap();
    assert!(bench.visible().is_empty());
    fs::remove_dir(bench.root.join("record.jsonl")).unwrap();
    let d = Bench::next(&state, &id).unwrap().unwrap();
    state.store("main", &id, &bench.memos, d.index, "라").unwrap();
    assert!(Bench::next(&state, &id).unwrap().is_none());
    let result = state.end("main", &id).unwrap();
    assert_eq!(result.failed.iter().map(|f| f.title.as_str()).collect::<Vec<_>>(), ["못 읽음", "못 바꿈", "못 씀"]);
    assert_eq!((result.imported, result.remaining), (1, 0));
    assert_eq!(bench.visible(), ["남음.md"]);
}
#[test]
fn cancel_stops_only_our_process_and_removes_the_temporary_folder() {
    let bench = Bench::new("cancel");
    let world = "[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [note('a', '첫 메모', '가'), note('b', '느린 메모', '나', { wait: 60 }), note('c', '셋째', '다')])] }]";
    let state = bench.state(world);
    let id = bench.begin(&state);
    let first = Bench::next(&state, &id).unwrap().unwrap();
    state.store("main", &id, &bench.memos, first.index, "가").unwrap();
    assert_eq!(state.begin("document-2", &bench.memos, ImportScope::New, |_, _, _| {}).unwrap_err().kind, "busy");
    let session = state.session("main", &id).unwrap();
    let pid = session.child.lock().unwrap().as_ref().unwrap().id();
    assert!(!process_is_gone(pid));
    let started = Instant::now();
    let result = state.end("main", &id).unwrap();
    assert!(started.elapsed() < Duration::from_secs(5));
    assert!(process_is_gone(pid) && bench.temp_is_empty());
    assert_eq!((result.imported, result.remaining, result.failed.len(), result.notices.len()), (1, 2, 0, 0));
    assert_eq!(state.next("main", &id).unwrap_err().kind, "scope");
    assert_eq!(bench.visible(), ["첫 메모.md"]);
    // 창이 닫혀도, 앱이 꺼져도 같아.
    for close in [|s: &NotesImportState| s.release_window("main"), |s: &NotesImportState| s.shutdown()] {
        let id = bench.begin(&state);
        let session = state.session("main", &id).unwrap();
        let pid = session.child.lock().unwrap().as_ref().unwrap().id();
        state.release_window("document-2");
        assert!(state.session("main", &id).is_ok());
        close(&state);
        let started = Instant::now();
        while !(process_is_gone(pid) && bench.temp_is_empty()) {
            assert!(started.elapsed() < Duration::from_secs(5));
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
#[test]
fn permission_and_interruption_are_reported() {
    let bench = Bench::new("permission");
    let denied = bench.state("(() => fail(-1743, 'Not authorized'))()");
    let id = bench.begin(&denied);
    let e = Bench::next(&denied, &id).unwrap_err();
    assert_eq!(e.kind, "permission");
    assert!(e.message.contains("자동화"));
    assert_eq!(denied.end("main", &id).unwrap().notices, [e.message]);
    let world = "[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [note('a', '첫 메모', '가'), note('b', '끊김', '나', { broken: -609 }), note('c', '셋째', '다')])] }]";
    let state = bench.state(world);
    let id = bench.begin(&state);
    let first = Bench::next(&state, &id).unwrap().unwrap();
    state.store("main", &id, &bench.memos, first.index, "가").unwrap();
    assert_eq!(Bench::next(&state, &id).unwrap_err().kind, "io");
    let result = state.end("main", &id).unwrap();
    assert_eq!((result.imported, result.remaining, result.notices.len()), (1, 2, 1));
    assert!(bench.temp_is_empty());
}
#[test]
fn a_note_published_just_before_a_crash_is_not_imported_twice() {
    let bench = Bench::new("crash");
    let world = "[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [note('a', '첫 메모', '가'), note('b', '둘째', '나')])] }]";
    bench.run(&bench.state(world));
    // 확정한 줄을 쓰다가 꺼진 상태야.
    let path = bench.root.join("record.jsonl");
    let raw = fs::read_to_string(&path).unwrap();
    fs::write(&path, &raw[..raw.trim_end().rfind('\n').unwrap() + 1]).unwrap();
    assert_eq!(bench.run(&bench.state(world)).1.skipped, 2);
    // 파일을 만들기 전에 꺼졌으면 다시 가져와.
    fs::write(&path, &raw[..raw.trim_end().rfind('\n').unwrap() + 1]).unwrap();
    fs::remove_file(bench.root.join("memos/둘째.md")).unwrap();
    let gone = format!("{STAGE_PREFIX}{}-1-1", 99_999_999);
    create_marked(&bench.root.join("memos").join(&gone)).unwrap();
    // 이름과 권한이 같아도 앱이 남긴 표시가 없거나 다르면 지우지 않아.
    let kept = ["99999999-1-2", "99999999-1-3"].map(|name| bench.root.join("memos").join(format!("{STAGE_PREFIX}{name}")));
    for path in &kept {
        fs::DirBuilder::new().mode(0o700).create(path).unwrap();
    }
    fs::write(kept[1].join(OWNED_MARK), &gone).unwrap();
    let result = bench.run(&bench.state(world)).1;
    assert_eq!((result.imported, result.skipped), (1, 1));
    // 남아 있지 않으면 여기서 실패해.
    fs::remove_dir(&kept[0]).unwrap();
    fs::remove_file(kept[1].join(OWNED_MARK)).unwrap();
    fs::remove_dir(&kept[1]).unwrap();
    assert_eq!(bench.visible(), ["둘째.md", "첫 메모.md"]);
}
#[test]
fn placeholders_become_paths_only_where_an_address_belongs() {
    let file = |name: &str, image, duplicate| StoredFile { path: PathBuf::new(), name: name.into(), image, duplicate };
    let files = (1..=12).map(|n| file(&format!("그림 {n}"), Some("png"), n == 11)).collect();
    let note = Current {
        note: ImportNote { index: 1, title: "t".into(), folder: String::new(), html: String::new(), images: vec![], files: vec![], links: vec![ImportLink { name: "위험".into(), url: "javascript:x".into() }] },
        id: "n".into(), folder: vec![], created: None, modified: None, files, lost: vec![], retry: false,
    };
    let names = (1..=12).map(|n| format!("{n}.png")).collect::<Vec<_>>();
    let text = (1..=10).map(|n| format!("![](nw-attachment:{n})")).collect::<String>() + " nw-attachment:2 (nw-attachment:99)";
    let out = render(&text, &note, &names, "a (b) 첨부 00ff00");
    assert!(out.starts_with("![](a%20%28b%29%20첨부%2000ff00/1.png)"));
    assert!(out.contains("/10.png) nw-attachment:2 (nw-attachment:99)\n\n[그림 11 (원본)]("));
    assert!(out.ends_with("![그림 12](a%20%28b%29%20첨부%2000ff00/12.png)\n\n위험: `javascript:x`\n"));
    assert_eq!(folder_name("회의 첨부 3f9a2c"), "회의 첨부 3f9a2c 폴더");
    assert_eq!(folder_name("회의 첨부 202601"), "회의 첨부 202601");
    let name = |raw: &str, taken: &str| attachment_name(1, &file(raw, None, false), |n| Ok(n == taken)).unwrap();
    assert_eq!((name("7", ""), name("a.PDF", "a.PDF")), ("7 2".into(), "a 2.PDF".into()));
}
#[test]
fn scopes_bring_back_changed_or_all_notes_as_new_files() {
    let bench = Bench::new("scope");
    let world = "[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [note('a', '그대로', '가'), note('b', '고친 것', '나'), note('c', '지운 것', '다')])] }]";
    bench.run(&bench.state(world));
    fs::remove_file(bench.root.join("memos/지운 것.md")).unwrap();
    let edited = world.replace("'나')", "'나2', { modified: at('2022-01-01T00:00:00Z') })").replace("'다')]", "'다'), note('d', '새것', '라')]");
    let state = bench.state(&edited);
    let counts = |r: &ImportResult| (r.imported, r.skipped, r.changed, r.remaining);
    let (names, result) = bench.run_scope(&state, ImportScope::New);
    assert_eq!((names, counts(&result)), (vec!["새것.md".to_owned()], (1, 3, 1, 0)));
    let (names, result) = bench.run_scope(&state, ImportScope::Changed);
    assert_eq!((names, counts(&result)), (vec!["고친 것 2.md".to_owned()], (1, 3, 0, 0)));
    assert_eq!((bench.read("고친 것.md"), bench.read("고친 것 2.md")), ("나\n".into(), "나2\n".into()));
    // 기록이 새 수정 시각으로 바뀌어서 또 가져오지 않아.
    let (names, result) = bench.run_scope(&state, ImportScope::Changed);
    assert_eq!((names, counts(&result)), (vec![], (0, 4, 0, 0)));
    let (names, result) = bench.run_scope(&state, ImportScope::All);
    assert_eq!((names, counts(&result)), (["고친 것 3.md", "그대로 2.md", "새것 2.md", "지운 것.md"].map(String::from).to_vec(), (4, 0, 0, 0)));
    assert_eq!(counts(&bench.run(&state).1), (0, 4, 0, 0));
}
#[test]
fn unknown_scope_is_rejected_and_the_limit_notice_matches_the_scope() {
    assert_eq!(ImportScope::parse(None).unwrap(), ImportScope::New);
    for (name, scope) in [("new", ImportScope::New), ("changed", ImportScope::Changed), ("all", ImportScope::All)] {
        assert_eq!((ImportScope::parse(Some(name)).unwrap(), scope.name()), (scope, name));
    }
    for name in ["", "All", "모두"] {
        assert_eq!(ImportScope::parse(Some(name)).unwrap_err().kind, "protocol");
    }
    // 상한을 2로 줄여서 돌려. 전부일 때는 아직 없는 메모가 먼저 와.
    let bench = Bench::new("limit");
    let world = |more: &str| format!("[{{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [note('a', '가', '가'), note('b', '나', '나'){more}])] }}]");
    bench.run(&bench.state(&world("")));
    let limited = |more: &str| bench.patched(&world(more), "{ maxNotes: 2 }");
    let (names, result) = bench.run_scope(&limited(", note('c', '다', '다')"), ImportScope::All);
    assert_eq!((names, result.remaining), (vec!["가 2.md".to_owned(), "다.md".to_owned()], 1));
    assert!(result.notices.len() == 1 && result.notices[0].contains("처음부터 시작해"), "{:?}", result.notices);
    let (names, result) = bench.run_scope(&limited(", note('c', '다', '다'), note('d', '라', '라'), note('e', '마', '마'), note('f', '바', '바')"), ImportScope::All);
    assert_eq!((names, result.remaining), (vec!["라.md".to_owned(), "마.md".to_owned()], 4));
    assert!(result.notices[0].contains("새 메모 1개는") && result.notices[0].contains("전에 가져온 3개는"), "{:?}", result.notices);
    assert!(over_notice(ImportScope::Changed, 3, 2).unwrap().ends_with("다시 실행하면 이어서 가져와요"));
    assert!(script_error("(-609)", ImportScope::New).message.contains("이어서 가져와") && !script_error("(-609)", ImportScope::All).message.contains("이어서 가져와"));
}
#[test]
fn links_are_dropped_only_when_the_same_address_is_already_there() {
    let link = |url: &str| ImportLink { name: "링크".into(), url: url.into() };
    let note = |url: &str| Current {
        note: ImportNote { index: 1, title: "t".into(), folder: String::new(), html: String::new(), images: vec![], files: vec![], links: vec![link(url)] },
        id: "n".into(), folder: vec![], created: None, modified: None, files: vec![], lost: vec![], retry: false,
    };
    let text = "[글](https://example.com/page) <https://a.test>";
    assert_eq!(render(text, &note("https://example.com/"), &[], ""), format!("{text}\n\n[링크](https://example.com/)\n"));
    assert_eq!(render(text, &note("https://example.com/page"), &[], ""), format!("{text}\n"));
    assert_eq!(render(text, &note("https://a.test"), &[], ""), format!("{text}\n"));
    assert_eq!(render("", &note("https://a.test/b\\c"), &[], ""), "[링크](https://a.test/b%5Cc)\n");
}
#[test]
fn attachments_with_names_the_disk_treats_as_one_are_all_kept() {
    let bench = Bench::new("names");
    let world = "[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [note('a', '메모', '가', { attachments: [
        { name: 'ſ.pdf', data: 'QQ==' }, { name: 's.pdf', data: 'Qg==' }, { name: 'S.PDF', data: 'Qw==' }, { name: '발표.pages', data: 'RA==', inside: 'x' }] })])] }]";
    let (_, result) = bench.run(&bench.state(world));
    assert!(result.failed.is_empty() && result.incomplete.is_empty(), "{result:?}");
    let folder = bench.visible().into_iter().find(|n| is_attachment_dir(n)).unwrap();
    let folder = bench.root.join("memos").join(folder);
    let mut bytes = fs::read_dir(&folder).unwrap().flatten().filter(|f| f.path().is_file()).map(|f| fs::read(f.path()).unwrap()).collect::<Vec<_>>();
    bytes.sort();
    assert_eq!(bytes, [b"A", b"B", b"C"]);
    assert_eq!(fs::read(folder.join("발표.pages/x")).unwrap(), b"D");
    // 폴더로 된 첨부도 안의 파일까지 더해서 상한을 봐.
    let bench = Bench::new("package");
    let big = world.replace("data: 'RA==', inside", &format!("data: '{}', inside", "QUFB".repeat(5000)));
    let (_, result) = bench.run(&bench.patched(&big, "{ maxAttachmentBytes: 10000 }"));
    assert_eq!(result.incomplete[0].reason, "첨부를 꺼내지 못했어요: 발표.pages(1GB 초과)");
    assert!(result.notices.is_empty());
}
#[test]
fn broken_letters_do_not_stop_the_reading() {
    let bench = Bench::new("letters");
    let world = r"[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [
        note('a', '잠김 \ud83d', '', { locked: true }), note('b', '실패 \udc00', '', { broken: -1728 }),
        note('c', '셋 \ud83d', '<div>\ud83d😀</div>', { attachments: [{ name: '누리\ud800집', url: 'https://a.test/\ud800' }, { name: 'x\udfff.bin', cid: '\ud800', data: 'QQ==' }] })])] }]";
    let (names, result) = bench.run(&bench.state(world));
    assert_eq!((names, result.locked, result.failed.len(), result.remaining), (vec!["셋 \u{fffd}.md".to_owned()], vec!["잠김 \u{fffd}".to_owned()], 1, 0));
    assert!(bench.read("셋 \u{fffd}.md").starts_with("\u{fffd}😀"));
    assert!(result.notices.is_empty(), "{:?}", result.notices);
}
#[test]
fn reading_waits_for_the_window_and_still_stops() {
    let bench = Bench::new("waiting");
    let world = "[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', Array.from({ length: 60 }, (_, i) => note('n' + i, '메모 ' + i, '가', { attachments: [{ name: 'a.bin', data: 'QQ==' }] })))] }]";
    let state = bench.state(world);
    let id = bench.begin(&state);
    let session = state.session("main", &id).unwrap();
    let kept = || fs::read_dir(&session.temp).unwrap().flatten().filter(|f| f.file_name().to_string_lossy().starts_with("files-")).count();
    let first = Bench::next(&state, &id).unwrap().unwrap();
    let started = Instant::now();
    while kept() < MAX_WAITING && started.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(10));
    }
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(kept(), MAX_WAITING);
    let mut stored = 0;
    let mut note = Some(first);
    while let Some(now) = note {
        state.store("main", &id, &bench.memos, now.index, "가").unwrap();
        stored += 1;
        assert!(kept() <= MAX_WAITING);
        note = Bench::next(&state, &id).unwrap();
    }
    assert_eq!((stored, state.end("main", &id).unwrap().imported), (60, 60));
    let id = state.begin("main", &bench.memos, ImportScope::All, |_, _, _| {}).unwrap().import_id;
    let session = state.session("main", &id).unwrap();
    while session.reading.lock().unwrap().ready.len() < MAX_WAITING {
        std::thread::sleep(Duration::from_millis(10));
    }
    let pid = session.child.lock().unwrap().as_ref().unwrap().id();
    assert_eq!(state.end("main", &id).unwrap().remaining, 60);
    assert!(process_is_gone(pid) && bench.temp_is_empty());
}
#[test]
fn lost_attachments_timeouts_and_a_full_disk_are_told_apart() {
    let bench = Bench::new("lost");
    let world = "[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [note('a', '첫째', '가', { attachments: [{ name: 'a.zip' }] }), note('b', '둘째', '나')])] }]";
    let result = bench.run(&bench.state(world)).1;
    assert_eq!((result.imported, result.incomplete.len(), result.notices.len()), (2, 1, 1));
    assert!(result.notices[0].contains("전부 다시 가져와야"));
    let bench = Bench::new("full");
    let state = bench.patched(world, "{ minFreeBytes: 1e18 }");
    let id = bench.begin(&state);
    assert_eq!(Bench::next(&state, &id).unwrap_err().kind, "disk_full");
    let result = state.end("main", &id).unwrap();
    assert_eq!((result.imported, result.remaining, result.notices), (0, 2, vec![disk_full().message]));
    assert_eq!(disk_error(std::io::Error::from_raw_os_error(28)).kind, "disk_full");
    let bench = Bench::new("timeout");
    let slow = "[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', ['a', 'b', 'c', 'd', 'e'].map((id) => note(id, id, 'x', { broken: id === 'b' ? 0 : -1712 })))] }]";
    let state = bench.state(slow);
    let id = bench.begin(&state);
    let b = Bench::next(&state, &id).unwrap().unwrap();
    state.store("main", &id, &bench.memos, b.index, "x").unwrap();
    assert_eq!(Bench::next(&state, &id).unwrap_err().kind, "io");
    let result = state.end("main", &id).unwrap();
    // a, c, d는 실패로 적히고, 이어서 세 번째인 e에서 멈춰.
    assert_eq!((result.failed.len(), result.imported, result.remaining), (3, 1, 1));
    assert!(result.notices[0].contains("응답하지 않아"));
    // 사이에 잠긴 메모라도 응답했으면 이어진 것이 아니라서 끝까지 읽어.
    let bench = Bench::new("answered");
    let mixed = slow.replace("'c', 'd', 'e'", "'c', 'k', 'd', 'e'").replace("note(id, id, 'x', {", "note(id, id, 'x', { locked: id === 'k',");
    let (_, result) = bench.run(&bench.state(&mixed));
    assert_eq!((result.failed.len(), result.imported, result.locked.len(), result.remaining), (4, 1, 1, 0));
}
#[test]
fn damaged_records_and_leftovers_are_reported_without_duplicates() {
    let bench = Bench::new("records");
    let world = "[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [note('a', '첫째', '가'), note('b', '둘째', '나', { attachments: [{ name: 'a.bin', data: 'QQ==' }] })])] }]";
    bench.run(&bench.state(world));
    let path = bench.root.join("record.jsonl");
    let raw = fs::read_to_string(&path).unwrap();
    let cut = raw.trim_end().rfind('\n').unwrap() + 1;
    // 확정 줄이 반만 남았고, 그 뒤로 사용자가 메모를 고쳤어.
    let memo = bench.root.join("memos/둘째.md");
    let created = fs::metadata(&memo).unwrap().created().unwrap();
    fs::OpenOptions::new().append(true).open(&memo).unwrap().write_all("고침".as_bytes()).unwrap();
    assert_eq!(fs::metadata(&memo).unwrap().created().unwrap(), created);
    fs::write(&path, &raw[..cut + 9]).unwrap();
    let result = bench.run(&bench.state(world)).1;
    assert_eq!((result.imported, result.skipped, result.notices), (0, 2, vec![]));
    // 첨부 폴더만 만들고 꺼졌어. 그 앞의 다른 줄도 하나 깨졌어.
    fs::remove_file(&memo).unwrap();
    fs::write(&path, format!("{{깨짐\n{}", &raw[..cut])).unwrap();
    let result = bench.run(&bench.state(world)).1;
    assert_eq!((result.imported, result.skipped, result.notices.len()), (1, 1, 2));
    assert!(result.notices[0].contains("1줄") && result.notices[1].contains("둘째 첨부 "), "{:?}", result.notices);
}
#[test]
fn trash_names_and_deep_folders_are_reported_even_when_interrupted() {
    let bench = Bench::new("trash");
    let world = "[{ name: 'iCloud', main: 'f1', folders: [
        folder('t1', '최근 삭제된 항목', [note('x', '지움', 'x')]), folder('t2', 'Eliminate', [note('y', '내 것', 'y')]),
        folder('d1', '1', [], [folder('d2', '2', [], [folder('d3', '3', [], [folder('d4', '4', [], [folder('d5', '5', [], [folder('d6', '6', [], [folder('d7', '7', [], [folder('d8', '8', [], [folder('d9', '9', [note('a', '깊은 메모', '가')])])])])])])])])]),
        folder('f1', 'Notes', [note('b', '끊김', '나', { broken: -609 })])] }]";
    let state = bench.state(world);
    let id = bench.begin(&state);
    let deep = Bench::next(&state, &id).unwrap().unwrap();
    assert_eq!(state.store("main", &id, &bench.memos, deep.index, "가").unwrap().name, "1/2/3/4/5/6/7/8/깊은 메모.md");
    assert!(Bench::next(&state, &id).is_err());
    let result = state.end("main", &id).unwrap();
    assert_eq!((result.imported, result.trashed, result.notices.len()), (1, 2, 3));
    assert!(result.notices[1].contains("8겹") && result.notices[2].contains("'Eliminate'") && !result.notices[2].contains("최근 삭제된 항목'"));
}
#[test]
fn a_slow_ending_does_not_block_closing_a_window() {
    let bench = Bench::new("slow-end");
    let world = "[{ name: 'iCloud', main: 'f1', folders: [folder('f1', 'Notes', [note('a', '첫째', '가', { wait: 60 })])] }]";
    let state = bench.state(world);
    let id = bench.begin(&state);
    let old = state.session("main", &id).unwrap();
    // 앞선 가져오기가 큰 첨부를 저장하는 중이야.
    let saving = old.work.lock().unwrap();
    let (other, memos) = (state.clone(), bench.memos.clone());
    let again = std::thread::spawn(move || other.begin("main", &memos, ImportScope::New, |_, _, _| {}));
    while state.core.active.lock().unwrap().as_ref().unwrap().id == id {
        std::thread::sleep(Duration::from_millis(5));
    }
    let started = Instant::now();
    state.release_window("main");
    assert!(started.elapsed() < Duration::from_secs(1));
    drop(saving);
    // 시작하는 사이에 창이 닫혀서 새로 띄우지 않아.
    assert_eq!(again.join().unwrap().unwrap_err().kind, "cancelled");
    while !bench.temp_is_empty() {
        assert!(started.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(state.core.active.lock().unwrap().is_none());
}
