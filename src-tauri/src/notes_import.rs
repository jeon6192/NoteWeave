//! Apple 메모 가져오기. 메모 앱은 osascript로 읽기만 하고, 메모 하나를 `.md` 하나와 옆 첨부 폴더로 만들어.
//! 본문 HTML을 Markdown으로 바꾸는 일은 화면이 하고, 경로·이름·첨부·날짜·기록은 여기서 정해.
use crate::{
    files::AppError,
    memo_attachments::encode_component,
    memo_folder::{attachment_suffix, clean_stem, is_attachment_dir, MemoFolderState},
    window_state::WindowState,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::{self, File, OpenOptions},
    hash::{BuildHasher, Hasher, RandomState},
    io::{BufRead, BufReader, Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex, MutexGuard,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};
const PROGRESS: &str = "noteweave:notes-import";
const SCRIPT: &str = include_str!("notes_import.js");
/// 화면이 본문 이미지 자리에 넣는 표시야. 뒤에 fileIndex가 붙어.
const PLACEHOLDER: &str = "nw-attachment:";
const TEMP_PREFIX: &str = "noteweave-notes-";
const STAGE_PREFIX: &str = ".noteweave-import-";
const OWNED_MARK: &str = ".noteweave-owned";
/// 한 번에 가져오는 메모 수야. 넘은 메모는 결과에 적어.
const MAX_NOTES: usize = 10_000;
/// 화면이 가져가지 않은 메모가 이만큼 쌓이면 읽기를 기다리게 해. 모든 메모의 첨부가 임시 폴더에 쌓이지 않아.
const MAX_WAITING: usize = 20;
/// 첨부를 못 꺼냈을 때 남은 공간이 이보다 적으면 공간 부족으로 보고 멈춰.
const MIN_FREE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES: u64 = 1024 * 1024 * 1024;
/// 본문에 들어 있는 이미지를 뺀 글자 크기야.
const MAX_HTML_BYTES: usize = 10 * 1024 * 1024;
const MAX_INLINE_IMAGE_TEXT: usize = 128 * 1024 * 1024;
const MAX_MARKDOWN_BYTES: usize = 32 * 1024 * 1024;
const MAX_ROW_BYTES: u64 = 4 * 1024 * 1024;
const MAX_RECORD_BYTES: u64 = 64 * 1024 * 1024;
/// 메모 목록이 8겹, 상대 경로 1,000 bytes까지 보여 줘. 파일 이름 자리를 남겨.
const MAX_DEPTH: usize = 8;
const MAX_FOLDER_BYTES: usize = 700;
/// 최근 삭제된 항목은 사전에 구분 속성이 없어서 이름으로만 알 수 있어. macOS 27.2 메모 앱의 번역 35개야.
const TRASH_NAMES: [&str; 35] = [
    "Apagadas", "Baru Dihapus", "Eliminadas", "Eliminades fa poc", "Eliminate", "Nedavno izbrisano",
    "Nedavno obrisano", "Nedávno smazané", "Nedávno vymazané", "Nemrég törölt", "Nylig slettet",
    "Ostatnio usunięte", "Recent verwijderd", "Recently Deleted", "Recién eliminado", "Senast raderade",
    "Slettet for nylig", "Son Silinenler", "Suppr. récentes", "Terbaru Dipadam", "Zuletzt gelöscht",
    "Äskettäin poistetut", "Đã xóa gần đây", "Șterse recent", "Πρόσφατες διαγραφές", "Недавно видалені",
    "Недавно удаленные", "נמחקו לאחרונה", "المحذوفة مؤخرًا", "हालिया डिलीट किए गए", "ที่ลบล่าสุด",
    "最近删除", "最近刪除", "最近削除した項目", "최근 삭제된 항목",
];
/// 사용자가 직접 만든 폴더와 헷갈릴 일이 없는 이름이야.
const PLAIN_TRASH_NAMES: [&str; 2] = ["Recently Deleted", "최근 삭제된 항목"];
/// 계정의 기본 폴더 id를 못 받았을 때만 써.
const DEFAULT_NAMES: [&str; 2] = ["Notes", "메모"];
type Guarded<'a, T> = Result<MutexGuard<'a, T>, AppError>;
fn err(kind: &str, text: &str) -> AppError {
    AppError::new(kind, text)
}
fn cancelled() -> AppError {
    err("cancelled", "가져오기를 멈췄어요")
}
/// 공간이 모자라면 남은 메모도 모두 실패하니, 가져오기를 멈출 수 있게 따로 구분해.
fn disk_error(e: std::io::Error) -> AppError {
    match e.raw_os_error() {
        Some(28 | 69) => disk_full(),
        _ => AppError::write_io(e),
    }
}
fn disk_full() -> AppError {
    err("disk_full", "디스크에 남은 공간이 부족해서 가져오기를 멈췄어요. 공간을 비운 뒤 다시 가져와 주세요")
}
fn lock<T>(mutex: &Mutex<T>) -> Guarded<'_, T> {
    mutex.lock().map_err(|_| err("io", "가져오기 잠금이 손상됐어요"))
}
fn one_line(text: &str, max: usize) -> String {
    let text = text.split(|c: char| c.is_whitespace() || c.is_control()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    text.chars().take(max).collect()
}
fn title_of(raw: &str) -> String {
    let title = one_line(raw, 200);
    if title.is_empty() { "제목 없는 메모".into() } else { title }
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ImportIssue {
    title: String,
    reason: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub imported: usize,
    /// 전에 가져와서 건너뛴 수야.
    pub skipped: usize,
    /// 건너뛴 메모 가운데 가져온 뒤 메모 앱에서 바뀐 수야.
    pub changed: usize,
    pub locked: Vec<String>,
    pub trashed: usize,
    pub failed: Vec<ImportIssue>,
    /// 가져왔지만 첨부 일부가 빠진 메모야.
    pub incomplete: Vec<ImportIssue>,
    /// 취소·상한·중단으로 이번에 다루지 않은 수야.
    pub remaining: usize,
    /// 상한이나 중단처럼 메모 하나에 매이지 않은 안내야.
    pub notices: Vec<String>,
    pub folder: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportBegun {
    pub import_id: String,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportImage {
    #[serde(rename = "ref")]
    pub reference: String,
    pub file_index: usize,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFile {
    pub file_index: usize,
    pub name: String,
    pub is_image: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ImportLink {
    pub name: String,
    pub url: String,
}
#[derive(Clone, Debug, Serialize)]
pub struct ImportNote {
    pub index: usize,
    pub title: String,
    pub folder: String,
    pub html: String,
    pub images: Vec<ImportImage>,
    pub files: Vec<ImportFile>,
    pub links: Vec<ImportLink>,
}
#[derive(Debug, Serialize)]
pub struct ImportNext {
    pub note: Option<ImportNote>,
    pub pending: bool,
}
#[derive(Debug, Serialize)]
pub struct ImportStored {
    pub name: String,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    import_id: String,
    phase: &'static str,
    done: usize,
    total: usize,
}
/// 이미 가져온 메모를 어디까지 다시 가져올지야. 다시 가져와도 기존 파일은 두고 새 파일을 만들어.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ImportScope {
    New,
    Changed,
    All,
}
impl ImportScope {
    fn parse(value: Option<&str>) -> Result<Self, AppError> {
        match value {
            None | Some("new") => Ok(Self::New),
            Some("changed") => Ok(Self::Changed),
            Some("all") => Ok(Self::All),
            Some(_) => Err(err("protocol", "가져올 범위는 new, changed, all 가운데 하나여야 해요")),
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Changed => "changed",
            Self::All => "all",
        }
    }
}
/// 스크립트가 표준 출력에 적는 한 줄이야.
#[derive(Deserialize)]
struct Line {
    done: usize,
    total: usize,
    #[serde(default)]
    skipped: bool,
    #[serde(default)]
    changed: bool,
    #[serde(default)]
    trashed: bool,
    locked: Option<String>,
    failed: Option<ImportIssueLine>,
    ready: Option<usize>,
    trash: Option<TrashLine>,
    end: Option<EndLine>,
}
#[derive(Deserialize)]
struct ImportIssueLine {
    title: String,
    reason: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EndLine {
    over: usize,
    over_known: usize,
}
#[derive(Deserialize)]
struct TrashLine {
    count: usize,
    folders: Vec<String>,
}
#[derive(Deserialize)]
struct Row {
    id: String,
    title: String,
    folder: Vec<String>,
    created: Option<f64>,
    modified: Option<f64>,
    files: Vec<RowFile>,
    links: Vec<ImportLink>,
    lost: Vec<RowLost>,
}
#[derive(Deserialize)]
struct RowFile {
    number: usize,
    name: String,
    cid: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RowLost {
    name: String,
    too_large: bool,
}
/// 가져온 메모 기록 한 줄이야. `name`이 있으면 파일을 만들기 직전에 적은 줄이고, 없으면 확정한 줄이야.
#[derive(Deserialize, Serialize)]
struct RecordLine {
    id: String,
    modified: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    created: Option<u64>,
    /// 함께 만드는 첨부 폴더의 상대 경로야.
    #[serde(skip_serializing_if = "Option::is_none")]
    attachments: Option<String>,
}
impl RecordLine {
    fn done(id: String, modified: u64) -> Self {
        Self { id, modified, name: None, created: None, attachments: None }
    }
}
#[derive(Default)]
struct Record {
    known: HashMap<String, u64>,
    notices: Vec<String>,
}
#[derive(Default)]
struct Reading {
    done: usize,
    total: usize,
    ready: VecDeque<usize>,
    skipped: usize,
    changed: usize,
    trashed: usize,
    /// 계획에 넣은 뒤 최근 삭제된 항목에 있는 것으로 드러난 수야.
    moved: usize,
    over: usize,
    /// 상한을 넘은 메모 가운데 전에 가져온 수야.
    over_known: usize,
    locked: Vec<String>,
    failed: Vec<ImportIssue>,
    /// 시작할 때와 읽는 동안 알게 된 안내야.
    notices: Vec<String>,
    finished: Option<Result<(), AppError>>,
}
struct StoredFile {
    path: PathBuf,
    name: String,
    /// 화면에 보이는 이미지면 확장자야.
    image: Option<&'static str>,
    /// 본문에 든 이미지와 같은 것으로 보이는 첨부 원본이야. 두 번 보이지 않게 링크로만 남겨.
    duplicate: bool,
}
struct Current {
    note: ImportNote,
    id: String,
    folder: Vec<String>,
    created: Option<u64>,
    modified: Option<u64>,
    files: Vec<StoredFile>,
    lost: Vec<String>,
    /// 상한이 아니라 꺼내지 못해서 빠진 첨부가 있어. 다시 가져오면 나올 수도 있어.
    retry: bool,
}
struct Published {
    name: String,
    recorded: Result<(), AppError>,
    /// 폴더가 너무 깊어서 위쪽 폴더에 넣었어.
    shortened: bool,
}
#[derive(Default)]
struct Work {
    current: Option<Current>,
    imported: usize,
    failed: Vec<ImportIssue>,
    incomplete: Vec<ImportIssue>,
    retry: usize,
    shortened: usize,
    /// 남은 메모도 모두 실패할 오류야.
    halted: Option<AppError>,
    ended: bool,
}
struct Session {
    id: String,
    scope: ImportScope,
    label: String,
    temp: PathBuf,
    memo_root: PathBuf,
    child: Mutex<Option<Child>>,
    stopped: AtomicBool,
    reading: Mutex<Reading>,
    changed: Condvar,
    work: Mutex<Work>,
}
struct Core {
    temp_parent: PathBuf,
    record: PathBuf,
    script: String,
    active: Mutex<Option<Arc<Session>>>,
}
#[derive(Clone)]
pub struct NotesImportState {
    core: Arc<Core>,
}
fn process_is_gone(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    i32::try_from(pid).is_ok_and(|pid| {
        pid > 0 && unsafe { kill(pid, 0) } != 0 && std::io::Error::last_os_error().raw_os_error() == Some(3)
    })
}
fn unique() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    format!("{}-{:x}-{:x}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed), RandomState::new().build_hasher().finish())
}
/// 임시 폴더를 만들고 앱이 만들었다는 표시 파일에 폴더 이름을 적어.
fn create_marked(path: &Path) -> Result<(), AppError> {
    fs::DirBuilder::new().mode(0o700).create(path).map_err(disk_error)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    fs::write(path.join(OWNED_MARK), name).map_err(|e| {
        let _ = fs::remove_dir_all(path);
        disk_error(e)
    })
}
/// 앱이 강제로 꺼져 남은 폴더만 지워. 이름에 든 PID가 살아 있으면 다른 실행의 것이라 두어.
/// 사용자의 폴더와 이름이 겹칠 수 있어서, 안에 든 표시가 폴더 이름과 같을 때만 지워.
fn clean_stale(parent: &Path, prefix: &str) {
    let has_mark = |mark: &Path, name: &str| {
        fs::symlink_metadata(mark).is_ok_and(|m| m.is_file() && m.len() == name.len() as u64) && fs::read(mark).is_ok_and(|raw| raw == name.as_bytes())
    };
    let Ok(items) = fs::read_dir(parent) else { return };
    for item in items.flatten() {
        let name = item.file_name();
        let Some(name) = name.to_str() else { continue };
        let pid = name.strip_prefix(prefix).and_then(|n| n.split('-').next()).and_then(|pid| pid.parse().ok());
        let ours = || item.file_type().is_ok_and(|t| t.is_dir()) && has_mark(&item.path().join(OWNED_MARK), name);
        if pid.is_some_and(process_is_gone) && ours() {
            let _ = fs::remove_dir_all(item.path());
        }
    }
}
/// 메모 앱이 저장하던 파일이 뒤늦게 생기면 폴더가 비지 않아서 몇 번 더 지워.
fn remove_tree(path: &Path) {
    for _ in 0..5 {
        match fs::remove_dir_all(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => std::thread::sleep(Duration::from_millis(50)),
            _ => return,
        }
    }
}
#[cfg(target_os = "macos")]
fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    unsafe extern "C" {
        fn renamex_np(from: *const std::ffi::c_char, to: *const std::ffi::c_char, flags: u32) -> i32;
    }
    const RENAME_EXCL: u32 = 0x4;
    let (a, b) = (CString::new(from.as_os_str().as_bytes())?, CString::new(to.as_os_str().as_bytes())?);
    if unsafe { renamex_np(a.as_ptr(), b.as_ptr(), RENAME_EXCL) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
fn rename_exclusive(_from: &Path, _to: &Path) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}
fn set_dates(file: &File, created: Option<u64>, modified: Option<u64>) -> std::io::Result<()> {
    let at = |ms: u64| UNIX_EPOCH + Duration::from_millis(ms);
    let mut times = fs::FileTimes::new();
    if let Some(ms) = modified.or(created) {
        times = times.set_modified(at(ms));
    }
    #[cfg(target_os = "macos")]
    if let Some(ms) = created {
        use std::os::macos::fs::FileTimesExt;
        times = times.set_created(at(ms));
    }
    file.set_times(times)
}
/// 화면이 이미지로 보여 줄 수 있는 형식만 앞부분 bytes로 알아봐.
fn image_extension(head: &[u8]) -> Option<&'static str> {
    Some(match head {
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, ..] => "png",
        [0xff, 0xd8, 0xff, ..] => "jpg",
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => "gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
        [b'I', b'I', 0x2a, 0, ..] | [b'M', b'M', 0, 0x2a, ..] => "tiff",
        [_, _, _, _, b'f', b't', b'y', b'p', brand @ ..] if [b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx", b"mif1", b"msf1"].iter().any(|b| brand.starts_with(*b)) => "heic",
        [_, _, _, _, b'f', b't', b'y', b'p', b'a', b'v', b'i', b'f' | b's', ..] => "avif",
        _ => return None,
    })
}
fn file_image(path: &Path) -> std::io::Result<Option<&'static str>> {
    let mut head = Vec::new();
    File::open(path)?.take(16).read_to_end(&mut head)?;
    Ok(image_extension(&head))
}
fn file_hash(path: &Path) -> std::io::Result<[u8; 32]> {
    let (mut file, mut hash, mut chunk) = (File::open(path)?, Sha256::new(), vec![0; 256 * 1024]);
    loop {
        let n = file.read(&mut chunk)?;
        if n == 0 {
            return Ok(hash.finalize().into());
        }
        hash.update(&chunk[..n]);
    }
}
fn decode_base64(text: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut bits, mut count) = (0u32, 0);
    for &c in text {
        let value = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' | b' ' => continue,
            _ => return None,
        };
        bits = bits << 6 | u32::from(value);
        count += 6;
        if count >= 8 {
            count -= 8;
            out.push((bits >> count) as u8);
            bits &= (1 << count) - 1;
        }
    }
    Some(out)
}
fn decode_data_url(value: &[u8]) -> Option<Vec<u8>> {
    let comma = value.iter().position(|b| *b == b',')?;
    let head = std::str::from_utf8(&value[..comma]).ok()?.to_ascii_lowercase();
    if !head.starts_with("data:") || !head.ends_with(";base64") {
        return None;
    }
    decode_base64(&value[comma + 1..]).filter(|data| !data.is_empty())
}
struct Body {
    html: String,
    /// 본문에 나온 자리 번호별 파일 번호야.
    images: Vec<usize>,
    /// 첨부 목록에 없던, 본문에만 든 이미지 파일이야.
    inline: Vec<PathBuf>,
}
/// 본문의 data: 이미지를 파일로 꺼내고 자리표만 남겨. 사진이 많은 본문도 이미지 하나씩만 메모리에 올려.
fn split_body(path: &Path, files: &[(PathBuf, Option<String>)], directory: &Path) -> Result<Body, AppError> {
    let mut reader = BufReader::with_capacity(256 * 1024, File::open(path).map_err(AppError::io)?);
    let (mut html, mut images, mut inline) = (Vec::<u8>::new(), Vec::new(), Vec::new());
    let mut hashes: HashMap<[u8; 32], usize> = HashMap::new();
    let mut hashed = false;
    loop {
        let source = html.ends_with(b"src=\"");
        let limit = if source { MAX_INLINE_IMAGE_TEXT } else { MAX_HTML_BYTES };
        let mut part = Vec::new();
        let n = (&mut reader).take(limit as u64 + 1).read_until(b'"', &mut part).map_err(AppError::io)?;
        if n == 0 {
            break;
        }
        if n > limit {
            return Err(err("size", if source { "본문 이미지 하나가 너무 커서 가져오지 못했어요" } else { "본문이 10MB를 넘어서 가져오지 못했어요" }));
        }
        let value = part.strip_suffix(b"\"").unwrap_or(&part);
        let mut index = None;
        if source {
            if let Some(data) = decode_data_url(value) {
                if !hashed {
                    hashed = true;
                    for (i, (path, _)) in files.iter().enumerate() {
                        if path.is_file() && file_image(path).map_err(AppError::io)?.is_some() {
                            hashes.entry(file_hash(path).map_err(AppError::io)?).or_insert(i + 1);
                        }
                    }
                }
                let hash = <[u8; 32]>::from(Sha256::digest(&data));
                index = Some(match hashes.get(&hash) {
                    Some(known) => *known,
                    None => {
                        let number = files.len() + inline.len() + 1;
                        fs::create_dir_all(directory).map_err(disk_error)?;
                        let target = directory.join(format!("body-{number}.bin"));
                        fs::write(&target, &data).map_err(disk_error)?;
                        inline.push(target);
                        hashes.insert(hash, number);
                        number
                    }
                });
            } else if !value.is_empty() {
                let bare = |v: &[u8]| v.strip_prefix(b"cid:").unwrap_or(v).to_vec();
                index = files.iter().position(|(_, cid)| cid.as_deref().is_some_and(|c| !c.is_empty() && bare(c.as_bytes()) == bare(value))).map(|i| i + 1);
            }
        }
        match index {
            Some(number) => {
                images.push(number);
                html.extend_from_slice(format!("{PLACEHOLDER}{number}\"").as_bytes());
            }
            None => html.extend_from_slice(&part),
        }
        if html.len() > MAX_HTML_BYTES {
            return Err(err("size", "본문이 10MB를 넘어서 가져오지 못했어요"));
        }
    }
    let html = String::from_utf8(html).map_err(|_| err("encoding", "본문 글자를 읽지 못했어요"))?;
    Ok(Body { html, images, inline })
}
fn label(text: &str) -> String {
    one_line(text, 200).replace('\\', "\\\\").replace('[', "\\[").replace(']', "\\]")
}
/// 주소가 거기서 끝날 때만 같은 링크야. 더 긴 주소의 앞부분은 다른 곳이야.
fn has_url(text: &str, url: &str) -> bool {
    text.match_indices(url).any(|(at, _)| text[at + url.len()..].chars().next().is_none_or(|c| c.is_whitespace() || matches!(c, ')' | '>' | ']' | '<' | '"' | '\'' | '`')))
}
/// 자리표를 상대 경로로 바꾸고, 본문이 가리키지 않는 첨부와 링크를 끝에 붙여.
fn render(markdown: &str, note: &Current, names: &[String], folder: &str) -> String {
    let path = |i: usize| format!("{}/{}", encode_component(folder), encode_component(&names[i]));
    let mut used = HashSet::new();
    let (mut out, mut rest) = (String::with_capacity(markdown.len() + 256), markdown);
    while let Some(at) = rest.find(PLACEHOLDER) {
        let (head, tail) = rest.split_at(at);
        out.push_str(head);
        let digits = tail[PLACEHOLDER.len()..].bytes().take_while(u8::is_ascii_digit).count();
        let end = PLACEHOLDER.len() + digits;
        // 주소 자리에 있는 것만 바꿔. 본문 글자로 적힌 같은 문자열은 그대로 두어.
        let index = tail[PLACEHOLDER.len()..end].parse::<usize>().ok()
            .filter(|n| (1..=names.len()).contains(n) && head.ends_with(['(', '<', '"', '\'']));
        match index {
            Some(n) => {
                used.insert(n - 1);
                out.push_str(&path(n - 1));
            }
            None => out.push_str(&tail[..end]),
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    let mut added = Vec::new();
    for (i, file) in note.files.iter().enumerate().filter(|(i, _)| !used.contains(i)) {
        added.push(match (file.image, file.duplicate) {
            (Some(_), false) => format!("![{}]({})", label(&file.name), path(i)),
            (Some(_), true) => format!("[{} (원본)]({})", label(&file.name), path(i)),
            (None, _) => format!("[{}]({})", label(&file.name), path(i)),
        });
    }
    for link in &note.note.links {
        let lower = link.url.to_ascii_lowercase();
        let safe = ["http://", "https://", "mailto:"].iter().any(|s| lower.starts_with(s)) && !link.url.chars().any(char::is_control);
        let url = ['(', ')', '<', '>', ' ', '\\'].iter().fold(link.url.clone(), |url, c| url.replace(*c, &format!("%{:02X}", *c as u32)));
        if has_url(markdown, &link.url) || has_url(markdown, &url) {
            continue;
        }
        added.push(if safe { format!("[{}]({url})", label(&link.name)) } else { format!("{}: `{}`", label(&link.name), one_line(&link.url, 2000).replace('`', "%60")) });
    }
    let mut out = out.trim_end().to_owned();
    for line in added {
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(&line);
    }
    out.push('\n');
    out
}
/// 첨부 폴더로 알아보는 이름이면 메모 목록에서 숨으니 뒤에 글자를 붙여.
fn folder_name(raw: &str) -> String {
    let name = clean_stem(raw).unwrap_or_else(|| "이름 없는 폴더".into());
    if is_attachment_dir(&name) { format!("{name} 폴더") } else { name }
}
fn exists(path: &Path) -> Result<bool, AppError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(AppError::io(e)),
    }
}
/// 있는 폴더는 그대로 쓰고 없으면 만들어. 같은 이름의 파일이나 symlink가 있으면 번호를 붙여.
/// 목록이 보여 주지 못할 만큼 깊으면 그 위 폴더에서 멈추고 true를 함께 돌려줘.
fn ensure_folder(root: &Path, folder: &[String], made: &mut Vec<PathBuf>) -> Result<(PathBuf, bool), AppError> {
    let (mut path, mut bytes) = (root.to_owned(), 0);
    let mut shortened = folder.len() > MAX_DEPTH;
    for raw in folder.iter().take(MAX_DEPTH) {
        let name = folder_name(raw);
        bytes += name.len() + 1;
        if bytes > MAX_FOLDER_BYTES {
            shortened = true;
            break;
        }
        let mut suffix = 1;
        path = loop {
            let next = path.join(if suffix == 1 { name.clone() } else { format!("{name} {suffix}") });
            match fs::DirBuilder::new().mode(0o755).create(&next) {
                Ok(()) => {
                    made.push(next.clone());
                    break next;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    if fs::symlink_metadata(&next).map_err(AppError::io)?.is_dir() {
                        break next;
                    }
                    suffix += 1;
                }
                Err(e) => return Err(disk_error(e)),
            }
        };
    }
    // 대소문자나 한글 조합만 다른 기존 폴더를 만나면 실제 이름으로 알려야 목록과 맞아.
    let path = fs::canonicalize(&path).map_err(AppError::io)?;
    if !path.starts_with(root) {
        return Err(err("scope", "가져올 폴더가 메모 폴더 밖이에요"));
    }
    Ok((path, shortened))
}
fn record_file(path: &Path) -> std::io::Result<File> {
    #[cfg(target_os = "macos")]
    const NOFOLLOW: i32 = 0x100;
    #[cfg(not(target_os = "macos"))]
    const NOFOLLOW: i32 = 0x20000;
    OpenOptions::new().read(true).append(true).create(true).mode(0o600).custom_flags(NOFOLLOW).open(path)
}
fn append_record(path: &Path, line: &RecordLine, sync: bool) -> Result<(), AppError> {
    let mut raw = serde_json::to_vec(line).map_err(AppError::io)?;
    raw.push(b'\n');
    let mut file = record_file(path).map_err(disk_error)?;
    file.write_all(&raw).map_err(disk_error)?;
    if sync {
        file.sync_all().map_err(AppError::io)?;
    }
    Ok(())
}
/// 가져온 메모 id와 그때의 수정 시각이야. 한 줄씩 덧붙여서 메모가 많아도 확정할 때마다 전체를 다시 쓰지 않아.
fn load_record(path: &Path, root: &Path) -> Result<Record, AppError> {
    let mut file = record_file(path).map_err(AppError::write_io)?;
    let size = file.metadata().map_err(AppError::io)?.len();
    if size > MAX_RECORD_BYTES {
        return Err(err("size", "가져온 메모 기록이 너무 커서 읽지 못했어요"));
    }
    let mut raw = Vec::new();
    file.read_to_end(&mut raw).map_err(AppError::io)?;
    // 쓰다가 꺼지면 마지막 줄이 잘려. 다음 줄과 붙지 않게 줄을 끝내.
    if raw.last().is_some_and(|b| *b != b'\n') {
        file.write_all(b"\n").map_err(AppError::write_io)?;
    }
    let mut known = HashMap::new();
    // 준비한 줄만 있고 확정한 줄이 없는 메모야.
    let mut open: HashMap<String, RecordLine> = HashMap::new();
    let (mut broken, mut after_open) = (0, false);
    for line in raw.split(|b| *b == b'\n').filter(|l| !l.is_empty()) {
        let Ok(line) = serde_json::from_slice::<RecordLine>(line) else {
            // 준비한 줄 바로 뒤가 깨졌으면 그 메모의 확정이라, 아래에서 파일을 보고 정해.
            broken += usize::from(!after_open);
            after_open = false;
            continue;
        };
        after_open = line.name.is_some();
        if after_open {
            open.insert(line.id.clone(), line);
        } else {
            open.remove(&line.id);
            known.insert(line.id, line.modified);
        }
    }
    let (mut notices, mut left) = (Vec::new(), Vec::new());
    for (id, line) in open {
        // 파일이 그 자리에 있으면 만든 직후 꺼진 거야. 그 뒤로 고쳤어도 만든 날짜는 남아서, 두 번 만들지 않아.
        let made = line.name.as_ref().and_then(|name| fs::symlink_metadata(root.join(name)).ok()).filter(fs::Metadata::is_file);
        let same = |time: std::io::Result<SystemTime>, want: u64| time.is_ok_and(|t| millis(t).abs_diff(want) < 1000);
        if made.is_some_and(|m| same(m.modified(), line.modified) || line.created.is_some_and(|c| same(m.created(), c))) {
            append_record(path, &RecordLine::done(id.clone(), line.modified), true)?;
            known.insert(id, line.modified);
        } else if let Some(folder) = line.attachments.filter(|f| fs::symlink_metadata(root.join(f)).is_ok_and(|m| m.is_dir())) {
            left.push(folder);
        }
    }
    if broken > 0 {
        notices.push(format!("가져온 기록 {broken}줄이 깨져서 읽지 못했어요. 그 메모는 한 번 더 가져올 수 있어요"));
    }
    if !left.is_empty() {
        left.sort();
        let more = left.len().saturating_sub(5);
        left.truncate(5);
        notices.push(format!("전에 가져오다가 꺼져서 첨부 폴더만 남았어요. 쓰는 메모가 없으면 지워도 돼요: {}{}", left.join(", "), if more > 0 { format!(" 외 {more}개") } else { String::new() }));
    }
    Ok(Record { known, notices })
}
fn millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}
fn script_error(detail: &str, scope: ImportScope) -> AppError {
    if detail.contains("-1743") {
        return err("permission", "메모 앱을 읽을 권한이 없어요. 시스템 설정 > 개인정보 보호 및 보안 > 자동화에서 NoteWeave의 메모를 켠 뒤 다시 가져와 주세요");
    }
    if detail.contains("nw-disk-full") || detail.contains("(-34)") {
        return disk_full();
    }
    let detail = if detail.contains("-1712") { "메모 앱이 응답하지 않아요. 메모 앱을 껐다가 켜 보세요" } else { detail };
    // 전부 다시 가져오기는 이미 만든 메모도 또 만들어서, 이어서 가져온다고 하면 틀려.
    let next = if scope == ImportScope::All { "남은 새 메모는 새 메모만 가져오면 돼요. 전부 다시 가져오면 처음부터 또 만들어요" } else { "다시 실행하면 이어서 가져와요" };
    AppError::new("io", format!("메모 앱을 끝까지 읽지 못했어요. {next}: {}", one_line(detail, 300)))
}
impl Session {
    fn stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
    /// 우리가 띄운 osascript만 끝내.
    fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        if let Ok(mut child) = self.child.lock() {
            if let Some(child) = child.as_mut() {
                let _ = child.kill();
            }
        }
        // 잠금을 잡고 알려야 기다리기 직전의 화면 요청이 놓치지 않아.
        drop(self.reading.lock());
        self.changed.notify_all();
    }
    fn read_output(&self, output: impl Read, progress: &dyn Fn(usize, usize)) {
        let mut ended = false;
        let mut sent: Option<(Instant, usize)> = None;
        for line in BufReader::new(output).split(b'\n') {
            let Some(line) = line.ok().and_then(|raw| serde_json::from_slice::<Line>(&raw).ok()) else { break };
            let (done, total) = (line.done, line.total);
            let last = line.end.is_some();
            {
                let Ok(mut state) = self.reading.lock() else { break };
                (state.done, state.total) = (done, total);
                state.skipped += usize::from(line.skipped);
                state.changed += usize::from(line.changed);
                state.moved += usize::from(line.trashed);
                state.locked.extend(line.locked.map(|t| title_of(&t)));
                state.failed.extend(line.failed.map(|f| ImportIssue { title: title_of(&f.title), reason: format!("메모 앱에서 읽지 못했어요: {}", one_line(&f.reason, 300)) }));
                state.ready.extend(line.ready);
                if let Some(trash) = line.trash {
                    state.trashed = trash.count;
                    let names = trash.folders.iter().filter(|n| !PLAIN_TRASH_NAMES.contains(&n.as_str())).map(|n| format!("'{}'", one_line(n, 100))).collect::<Vec<_>>();
                    if !names.is_empty() {
                        state.notices.push(format!("최근 삭제된 항목으로 보고 뺀 폴더예요: {}. 직접 만든 폴더라면 메모 앱에서 이름을 바꾼 뒤 다시 가져와 주세요", names.join(", ")));
                    }
                }
                if let Some(end) = line.end {
                    (state.over, state.over_known) = (end.over, end.over_known);
                    ended = true;
                }
            }
            self.changed.notify_all();
            // 이미 가져온 메모는 한꺼번에 지나가서 화면에 너무 자주 알리지 않아.
            if last || sent.is_none_or(|(at, n)| n != done && at.elapsed() >= Duration::from_millis(100)) {
                sent = Some((Instant::now(), done));
                progress(done, total);
            }
        }
        let status = loop {
            let Ok(mut child) = self.child.lock() else { break None };
            match child.as_mut().map(Child::try_wait) {
                Some(Ok(None)) => drop(child),
                Some(Ok(Some(status))) => break Some(status),
                _ => break None,
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        let result = if self.stopped() {
            Err(cancelled())
        } else if ended && status.is_some_and(|s| s.success()) {
            Ok(())
        } else {
            let mut detail = Vec::new();
            if let Ok(file) = File::open(self.temp.join("stderr.txt")) {
                let _ = file.take(4096).read_to_end(&mut detail);
            }
            Err(script_error(&String::from_utf8_lossy(&detail), self.scope))
        };
        self.close(result);
    }
    fn close(&self, result: Result<(), AppError>) {
        if let Ok(mut state) = self.reading.lock() {
            state.finished = Some(result);
        }
        self.changed.notify_all();
    }
    fn load(&self, index: usize) -> Result<Current, (String, AppError)> {
        let read = |path: PathBuf| -> Result<Vec<u8>, AppError> {
            let mut raw = Vec::new();
            File::open(path).map_err(AppError::io)?.take(MAX_ROW_BYTES + 1).read_to_end(&mut raw).map_err(AppError::io)?;
            if raw.len() as u64 > MAX_ROW_BYTES {
                return Err(err("size", "메모 정보가 너무 커서 읽지 못했어요"));
            }
            Ok(raw)
        };
        let row = read(self.temp.join(format!("note-{index}.json")))
            .and_then(|raw| serde_json::from_slice::<Row>(&raw).map_err(AppError::io))
            .map_err(|e| (title_of(""), e))?;
        let title = title_of(&row.title);
        self.build(index, row, &title).map_err(|e| (title, e))
    }
    fn build(&self, index: usize, row: Row, title: &str) -> Result<Current, AppError> {
        let directory = self.temp.join(format!("files-{index}"));
        let saved = row.files.iter().map(|f| (directory.join(format!("{}.bin", f.number)), f.cid.clone())).collect::<Vec<_>>();
        let body = split_body(&self.temp.join(format!("body-{index}.html")), &saved, &directory)?;
        let shown = body.images.iter().copied().collect::<HashSet<_>>();
        let mut files = Vec::new();
        for (i, (path, _)) in saved.into_iter().enumerate() {
            let image = if path.is_file() { file_image(&path).map_err(AppError::io)? } else { None };
            let name = one_line(&row.files[i].name, 200);
            files.push(StoredFile { path, name: if name.is_empty() { format!("첨부 {}", i + 1) } else { name }, image, duplicate: false });
        }
        // bytes가 달라도 본문 이미지 수가 모자라지 않으면 본문에 든 것은 같은 첨부의 변환본이야.
        let unmatched = |i: usize, f: &StoredFile| f.image.is_some() && !shown.contains(&(i + 1));
        if files.iter().enumerate().filter(|(i, f)| unmatched(*i, f)).count() <= body.inline.len() {
            for i in 0..files.len() {
                files[i].duplicate = unmatched(i, &files[i]);
            }
        }
        for (i, path) in body.inline.into_iter().enumerate() {
            let image = file_image(&path).map_err(AppError::io)?;
            files.push(StoredFile { path, name: format!("이미지 {}", i + 1), image, duplicate: false });
        }
        let date = |ms: Option<f64>| ms.filter(|ms| ms.is_finite() && *ms > 0.0).map(|ms| ms as u64);
        let mut seen = HashSet::new();
        Ok(Current {
            note: ImportNote {
                index,
                title: title.into(),
                folder: row.folder.iter().map(|f| one_line(f, 200)).collect::<Vec<_>>().join("/"),
                html: body.html,
                images: body.images.into_iter().filter(|n| seen.insert(*n)).map(|n| ImportImage { reference: format!("{PLACEHOLDER}{n}"), file_index: n }).collect(),
                files: files.iter().enumerate().map(|(i, f)| ImportFile { file_index: i + 1, name: f.name.clone(), is_image: f.image.is_some() }).collect(),
                links: row.links,
            },
            id: row.id,
            folder: row.folder,
            created: date(row.created),
            modified: date(row.modified),
            files,
            retry: row.lost.iter().any(|l| !l.too_large),
            lost: row.lost.into_iter().map(|l| format!("{}{}", one_line(&l.name, 100), if l.too_large { "(1GB 초과)" } else { "" })).collect(),
        })
    }
    fn discard(&self, index: usize) {
        let _ = fs::remove_file(self.temp.join(format!("note-{index}.json")));
        let _ = fs::remove_file(self.temp.join(format!("body-{index}.html")));
        let _ = fs::remove_dir_all(self.temp.join(format!("files-{index}")));
    }
    fn next(&self) -> Result<ImportNext, AppError> {
        let mut work = lock(&self.work)?;
        if self.stopped() || work.ended {
            return Err(cancelled());
        }
        if let Some(e) = &work.halted {
            return Err(e.clone());
        }
        if let Some(current) = &work.current {
            return Ok(ImportNext { note: Some(current.note.clone()), pending: true });
        }
        let until = Instant::now() + Duration::from_millis(500);
        loop {
            let mut state = lock(&self.reading)?;
            let index = loop {
                if self.stopped() {
                    return Err(cancelled());
                }
                if let Some(index) = state.ready.pop_front() {
                    break index;
                }
                if let Some(finished) = &state.finished {
                    return finished.clone().map(|_| ImportNext { note: None, pending: false });
                }
                let left = until.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Ok(ImportNext { note: None, pending: true });
                }
                state = self.changed.wait_timeout(state, left).map_err(|_| err("io", "가져오기 잠금이 손상됐어요"))?.0;
            };
            drop(state);
            match self.load(index) {
                Ok(current) => {
                    let note = current.note.clone();
                    work.current = Some(current);
                    return Ok(ImportNext { note: Some(note), pending: true });
                }
                Err((title, e)) => {
                    self.discard(index);
                    work.failed.push(ImportIssue { title, reason: e.message.clone() });
                    if e.kind == "disk_full" {
                        work.halted = Some(e.clone());
                        return Err(e);
                    }
                }
            }
        }
    }
    fn store(&self, memos: &MemoFolderState, record: &Path, index: usize, markdown: &str) -> Result<ImportStored, AppError> {
        let mut work = lock(&self.work)?;
        if self.stopped() || work.ended {
            return Err(cancelled());
        }
        if work.current.as_ref().is_none_or(|c| c.note.index != index) {
            return Err(err("protocol", "지금 가져오는 메모가 아니에요"));
        }
        // 메모 폴더를 못 쓰면 이 메모의 문제가 아니라서 실패로 적지 않고 그대로 남겨.
        let root = memos.ensure_root()?;
        let Some(current) = work.current.take() else { return Err(cancelled()) };
        let result = if markdown.len() > MAX_MARKDOWN_BYTES {
            Err(err("size", "바꾼 본문이 32MB를 넘어서 저장하지 못했어요"))
        } else {
            self.write_note(&root, record, &current, markdown)
        };
        self.discard(index);
        let title = current.note.title;
        match result {
            Ok(Published { name, recorded, shortened }) => {
                work.imported += 1;
                work.retry += usize::from(current.retry);
                work.shortened += usize::from(shortened);
                if !current.lost.is_empty() {
                    let names = current.lost.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
                    let more = current.lost.len().saturating_sub(5);
                    let reason = format!("첨부를 꺼내지 못했어요: {names}{}", if more > 0 { format!(" 외 {more}개") } else { String::new() });
                    work.incomplete.push(ImportIssue { title: title.clone(), reason });
                }
                if let Err(e) = recorded {
                    work.incomplete.push(ImportIssue { title, reason: format!("파일은 만들었지만 가져온 기록을 남기지 못해서 다음에 또 가져올 수 있어요: {}", e.message) });
                }
                Ok(ImportStored { name })
            }
            Err(e) => {
                if e.kind != "cancelled" {
                    work.failed.push(ImportIssue { title, reason: e.message.clone() });
                }
                if e.kind == "disk_full" {
                    work.halted = Some(e.clone());
                }
                Err(e)
            }
        }
    }
    fn write_note(&self, root: &Path, record: &Path, note: &Current, markdown: &str) -> Result<Published, AppError> {
        // 메모 폴더와 같은 디스크의 숨김 폴더에서 다 만든 뒤 이름만 바꿔서, 반쪽 메모가 보이지 않아.
        let stage = root.join(format!("{STAGE_PREFIX}{}", unique()));
        create_marked(&stage)?;
        let mut made = Vec::new();
        let result = self.publish(root, &stage, record, note, markdown, &mut made);
        let _ = fs::remove_dir_all(&stage);
        if result.is_err() {
            // 비어 있을 때만 지워져.
            for path in made.iter().rev() {
                let _ = fs::remove_dir(path);
            }
        }
        result
    }
    fn publish(&self, root: &Path, stage: &Path, record: &Path, note: &Current, markdown: &str, made: &mut Vec<PathBuf>) -> Result<Published, AppError> {
        let files = stage.join("files");
        let mut names: Vec<String> = Vec::new();
        if !note.files.is_empty() {
            fs::DirBuilder::new().mode(0o755).create(&files).map_err(disk_error)?;
        }
        for (i, file) in note.files.iter().enumerate() {
            if self.stopped() {
                return Err(cancelled());
            }
            // 어떤 이름을 같게 보는지는 디스크마다 달라서, 이미 있는지는 디스크에 물어.
            let name = attachment_name(i + 1, file, |name| exists(&files.join(name)))?;
            let target = files.join(&name);
            match rename_exclusive(&file.path, &target) {
                Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices && file.path.is_file() => {
                    fs::copy(&file.path, &target).map_err(disk_error)?;
                }
                other => other.map_err(disk_error)?,
            }
            // 페이지 문서처럼 폴더로 된 첨부도 있어.
            if fs::symlink_metadata(&target).map_err(AppError::io)?.is_file() {
                fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).map_err(AppError::write_io)?;
                File::open(&target).and_then(|f| f.sync_all()).map_err(AppError::io)?;
            }
            names.push(name);
        }
        let (folder, shortened) = ensure_folder(root, &note.folder, made)?;
        let stem = clean_stem(&note.note.title).unwrap_or_else(|| "제목 없는 메모".into());
        let draft = stage.join("note.md");
        for suffix in 1..10_000 {
            let stem = if suffix == 1 { stem.clone() } else { format!("{stem} {suffix}") };
            let target = folder.join(format!("{stem}.md"));
            if exists(&target)? {
                continue;
            }
            let attachments = format!("{stem}{}", attachment_suffix());
            let beside = folder.join(&attachments);
            if !names.is_empty() && exists(&beside)? {
                continue;
            }
            let mut file = OpenOptions::new().write(true).create(true).truncate(true).mode(0o644).open(&draft).map_err(disk_error)?;
            file.write_all(render(markdown, note, &names, &attachments).as_bytes()).map_err(disk_error)?;
            set_dates(&file, note.created, note.modified).map_err(AppError::io)?;
            file.sync_all().map_err(disk_error)?;
            let relative = |path: &Path| path.strip_prefix(root).ok().and_then(Path::to_str).map(str::to_owned).ok_or_else(|| err("scope", "만들 파일이 메모 폴더 밖이에요"));
            let name = relative(&target)?;
            if self.stopped() {
                return Err(cancelled());
            }
            let modified = note.modified.or(note.created).unwrap_or(0);
            let prepared = RecordLine {
                id: note.id.clone(),
                modified,
                name: Some(name.clone()),
                created: note.created,
                attachments: if names.is_empty() { None } else { Some(relative(&beside)?) },
            };
            append_record(record, &prepared, false)?;
            if !names.is_empty() {
                rename_exclusive(&files, &beside).map_err(disk_error)?;
            }
            match rename_exclusive(&draft, &target) {
                Ok(()) => {
                    let recorded = append_record(record, &RecordLine::done(note.id.clone(), modified), true);
                    return Ok(Published { name, recorded, shortened });
                }
                Err(e) => {
                    if !names.is_empty() {
                        rename_exclusive(&beside, &files).map_err(|back| {
                            AppError::new("io", format!("메모 파일을 만들지 못했고({e}) 첨부 폴더도 치우지 못했어요({back}). 첨부 폴더는 여기 남아 있어요: {}", beside.display()))
                        })?;
                    }
                    if e.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(disk_error(e));
                    }
                }
            }
        }
        Err(err("conflict", "같은 이름의 메모가 너무 많아서 새 이름을 정하지 못했어요"))
    }
    fn skip(&self, index: usize, reason: &str) -> Result<(), AppError> {
        let mut work = lock(&self.work)?;
        // 저장 실패는 이미 결과에 적었으니, 끝난 번호를 다시 건너뛰어도 두 번 적지 않아.
        if let Some(current) = work.current.take_if(|c| c.note.index == index) {
            let reason = one_line(reason, 300);
            work.failed.push(ImportIssue { title: current.note.title, reason: if reason.is_empty() { "본문을 바꾸지 못했어요".into() } else { reason } });
            self.discard(index);
        }
        Ok(())
    }
    /// 읽기를 멈추고 임시 폴더를 지워. 저장 중인 메모가 있으면 그 메모가 정리될 때까지 기다려.
    fn end(&self) -> ImportResult {
        let already = self.stopped();
        let complete = self.reading.lock().map(|s| s.finished.clone()).unwrap_or_default();
        self.stop();
        let mut work = self.work.lock().unwrap_or_else(|e| e.into_inner());
        let mut state = self.reading.lock().unwrap_or_else(|e| e.into_inner());
        while state.finished.is_none() {
            state = self.changed.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        work.ended = true;
        work.current = None;
        remove_tree(&self.temp);
        let failed = state.failed.iter().chain(&work.failed).cloned().collect::<Vec<_>>();
        let settled = state.skipped + state.moved + state.locked.len() + failed.len() + work.imported;
        let mut notices = Vec::new();
        if let Some(e) = work.halted.take().or(complete.filter(|_| !already).and_then(Result::err)) {
            notices.push(e.message);
        }
        notices.extend(over_notice(self.scope, state.over, state.over_known));
        if work.retry > 0 {
            notices.push(format!("첨부가 빠진 메모 {}개도 가져온 것으로 적었어요. 빠진 첨부를 다시 받으려면 전부 다시 가져와야 해요", work.retry));
        }
        if work.shortened > 0 {
            notices.push(format!("폴더가 {MAX_DEPTH}겹보다 깊거나 이름이 긴 메모 {}개는 그 위쪽 폴더에 넣었어요", work.shortened));
        }
        notices.extend(state.notices.iter().cloned());
        ImportResult {
            imported: work.imported,
            skipped: state.skipped,
            changed: state.changed,
            locked: state.locked.clone(),
            trashed: state.trashed + state.moved,
            remaining: state.total.saturating_sub(settled),
            failed,
            incomplete: work.incomplete.clone(),
            notices,
            folder: self.memo_root.to_string_lossy().into(),
        }
    }
}
fn over_notice(scope: ImportScope, over: usize, known: usize) -> Option<String> {
    let head = format!("한 번에 {MAX_NOTES}개까지 가져와서 {over}개가 남았어요.");
    let fresh = over.saturating_sub(known);
    match scope {
        _ if over == 0 => None,
        ImportScope::New | ImportScope::Changed => Some(format!("{head} 다시 실행하면 이어서 가져와요")),
        ImportScope::All if known == 0 => Some(format!("{head} 새 메모만 가져오면 이어서 가져와요")),
        // 새 메모를 먼저 가져오니 전에 가져온 메모가 늘 뒤에 남아.
        ImportScope::All if fresh == 0 => Some(format!("{head} 모두 전에 가져온 메모예요. 전부 다시 가져오기는 이어지지 않고 처음부터 시작해요")),
        ImportScope::All => Some(format!("{head} 이 가운데 새 메모 {fresh}개는 새 메모만 가져오면 이어져요. 전에 가져온 {known}개는 이어서 다시 가져올 수 없어요")),
    }
}
fn attachment_name(number: usize, file: &StoredFile, taken: impl Fn(&str) -> Result<bool, AppError>) -> Result<String, AppError> {
    if let Some(extension) = file.image {
        return Ok(format!("{number}.{extension}"));
    }
    let (stem, extension) = match file.name.rsplit_once('.') {
        Some((stem, e)) if !stem.is_empty() && (1..=10).contains(&e.len()) && e.bytes().all(|b| b.is_ascii_alphanumeric()) => (stem, format!(".{e}")),
        _ => (file.name.as_str(), String::new()),
    };
    let stem = clean_stem(stem).unwrap_or_else(|| "첨부".into());
    let mut suffix = 1;
    loop {
        let name = if suffix == 1 { format!("{stem}{extension}") } else { format!("{stem} {suffix}{extension}") };
        // 이미지 이름은 번호라서, 번호만 있는 이름도 피해.
        let numeric = stem.bytes().all(|b| b.is_ascii_digit()) && suffix == 1;
        if !numeric && !taken(&name)? {
            return Ok(name);
        }
        suffix += 1;
    }
}
impl NotesImportState {
    pub fn new(temp_parent: PathBuf, record: PathBuf) -> Self {
        Self::with_script(temp_parent, record, SCRIPT.into())
    }
    fn with_script(temp_parent: PathBuf, record: PathBuf, script: String) -> Self {
        Self { core: Arc::new(Core { temp_parent, record, script, active: Mutex::new(None) }) }
    }
    pub fn clean_left_behind(&self) {
        let parent = self.core.temp_parent.clone();
        // 정리는 시작을 늦추지 않아. 스레드를 못 만들면 다음 시작에 해.
        let _ = std::thread::Builder::new().name("noteweave-clean-notes".into()).spawn(move || clean_stale(&parent, TEMP_PREFIX));
    }
    /// 같은 창이 다시 시작하면 앞선 가져오기를 끝내. 화면을 다시 불러온 창은 앞선 번호를 알 수 없어.
    pub fn begin(&self, label: &str, memos: &MemoFolderState, scope: ImportScope, progress: impl Fn(&str, usize, usize) + Send + 'static) -> Result<ImportBegun, AppError> {
        let root = memos.ensure_root()?;
        let id = unique();
        let session = Arc::new(Session {
            id: id.clone(),
            scope,
            label: label.into(),
            temp: self.core.temp_parent.join(format!("{TEMP_PREFIX}{id}")),
            memo_root: root,
            child: Mutex::default(),
            stopped: AtomicBool::new(false),
            reading: Mutex::default(),
            changed: Condvar::new(),
            work: Mutex::default(),
        });
        let old = {
            let mut active = lock(&self.core.active)?;
            if active.as_ref().is_some_and(|old| old.label != label) {
                return Err(err("busy", "다른 창에서 Apple 메모를 가져오는 중이에요"));
            }
            active.replace(session.clone())
        };
        // 앞선 가져오기가 저장을 마칠 때까지 걸릴 수 있어. 창 닫기와 앱 종료가 기다리지 않게 잠금을 놓고 끝내.
        if let Some(old) = old {
            old.end();
        }
        if let Err(e) = self.launch(&session, progress) {
            session.close(Err(e.clone()));
            remove_tree(&session.temp);
            lock(&self.core.active)?.take_if(|s| s.id == id);
            return Err(e);
        }
        Ok(ImportBegun { import_id: id })
    }
    fn launch(&self, session: &Arc<Session>, progress: impl Fn(&str, usize, usize) + Send + 'static) -> Result<(), AppError> {
        clean_stale(&session.memo_root, STAGE_PREFIX);
        let record = load_record(&self.core.record, &session.memo_root)?;
        lock(&session.reading)?.notices = record.notices;
        create_marked(&session.temp)?;
        let config = serde_json::json!({
            "scope": session.scope.name(),
            "known": record.known.iter().collect::<Vec<_>>(), "trashNames": TRASH_NAMES.as_slice(), "defaultNames": DEFAULT_NAMES.as_slice(),
            "maxNotes": MAX_NOTES, "maxWaiting": MAX_WAITING, "maxAttachmentBytes": MAX_ATTACHMENT_BYTES, "minFreeBytes": MIN_FREE_BYTES,
        });
        fs::write(session.temp.join("config.json"), config.to_string()).map_err(disk_error)?;
        let errors = File::create(session.temp.join("stderr.txt")).map_err(disk_error)?;
        if session.stopped() {
            return Err(cancelled());
        }
        // 원문은 앱 안의 고정 글자야. 파일로 두지 않아서 실행 전에 바뀔 수 없어.
        let mut child = Command::new("/usr/bin/osascript")
            .args(["-l", "JavaScript", "-e", &self.core.script])
            .arg(&session.temp)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(errors)
            .spawn()
            .map_err(|e| AppError::new("io", format!("메모 읽기를 시작하지 못했어요: {e}")))?;
        let output = child.stdout.take();
        {
            let mut slot = lock(&session.child)?;
            let child = slot.insert(child);
            // 띄우는 사이에 멈추라고 했으면 아직 끝낼 프로세스를 몰랐어.
            if session.stopped() {
                let _ = child.kill();
            }
        }
        let (reader, import) = (session.clone(), session.id.clone());
        let spawned = output.ok_or_else(|| err("io", "메모 읽기 출력을 연결하지 못했어요")).and_then(|output| {
            std::thread::Builder::new()
                .name("noteweave-notes-import".into())
                .spawn(move || reader.read_output(output, &|done, total| progress(&import, done, total)))
                .map_err(AppError::io)
        });
        if spawned.is_err() {
            if let Some(child) = lock(&session.child)?.as_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        spawned.map(|_| ())
    }
    fn session(&self, label: &str, id: &str) -> Result<Arc<Session>, AppError> {
        lock(&self.core.active)?
            .as_ref()
            .filter(|s| s.label == label && s.id == id)
            .cloned()
            .ok_or_else(|| err("scope", "이 창에서 진행 중인 가져오기가 아니에요"))
    }
    pub fn next(&self, label: &str, id: &str) -> Result<ImportNext, AppError> {
        self.session(label, id)?.next()
    }
    pub fn store(&self, label: &str, id: &str, memos: &MemoFolderState, index: usize, markdown: &str) -> Result<ImportStored, AppError> {
        self.session(label, id)?.store(memos, &self.core.record, index, markdown)
    }
    pub fn skip(&self, label: &str, id: &str, index: usize, reason: &str) -> Result<(), AppError> {
        self.session(label, id)?.skip(index, reason)
    }
    /// 다 끝났을 때와 취소할 때가 같아. 읽는 중이면 멈추고 여기까지의 결과를 돌려줘.
    pub fn end(&self, label: &str, id: &str) -> Result<ImportResult, AppError> {
        let session = self.session(label, id)?;
        let result = session.end();
        let mut active = lock(&self.core.active)?;
        active.take_if(|s| s.id == id);
        Ok(result)
    }
    /// 창이 닫히거나 화면 프로세스가 꺼졌을 때야. 프로세스는 바로 끝내고 폴더는 뒤에서 지워.
    pub fn release_window(&self, label: &str) {
        let session = self.core.active.lock().ok().and_then(|mut active| active.take_if(|s| s.label == label));
        if let Some(session) = session {
            session.stop();
            std::thread::spawn(move || session.end());
        }
    }
    /// 앱이 꺼질 때야. 저장 중인 메모가 정리될 시간을 주되 종료를 오래 붙잡지 않아.
    pub fn shutdown(&self) {
        let session = self.core.active.lock().ok().and_then(|mut active| active.take());
        if let Some(session) = session {
            session.stop();
            let (done, wait) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                session.end();
                let _ = done.send(());
            });
            let _ = wait.recv_timeout(Duration::from_secs(3));
        }
    }
}
async fn blocking<T: Send + 'static>(state: &NotesImportState, task: impl FnOnce(NotesImportState) -> Result<T, AppError> + Send + 'static) -> Result<T, AppError> {
    let state = state.clone();
    tauri::async_runtime::spawn_blocking(move || task(state)).await.map_err(AppError::io)?
}
#[tauri::command]
pub async fn notes_import_begin(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, NotesImportState>,
    memos: tauri::State<'_, MemoFolderState>,
    windows: tauri::State<'_, WindowState>,
    scope: Option<String>,
) -> Result<ImportBegun, AppError> {
    let scope = ImportScope::parse(scope.as_deref())?;
    let generation = windows.generation(window.label())?;
    windows.check_open_allowed(window.label())?;
    let (label, memos) = (window.label().to_owned(), memos.inner().clone());
    let begun = blocking(&state, move |s| {
        let target = label.clone();
        s.begin(&label, &memos, scope, move |id, done, total| {
            let _ = app.emit_to(&target, PROGRESS, Progress { import_id: id.into(), phase: "reading", done, total });
        })
    })
    .await?;
    // 시작하는 사이에 창이 사라지면 끝낼 화면이 없어.
    if windows.generation(window.label()).ok() != Some(generation) {
        state.release_window(window.label());
        return Err(cancelled());
    }
    Ok(begun)
}
#[tauri::command(rename_all = "camelCase")]
pub async fn notes_import_next(window: tauri::WebviewWindow, state: tauri::State<'_, NotesImportState>, import_id: String) -> Result<ImportNext, AppError> {
    let label = window.label().to_owned();
    blocking(&state, move |s| s.next(&label, &import_id)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn notes_import_store(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, NotesImportState>,
    memos: tauri::State<'_, MemoFolderState>,
    import_id: String,
    index: usize,
    markdown: String,
) -> Result<ImportStored, AppError> {
    let (label, memos) = (window.label().to_owned(), memos.inner().clone());
    blocking(&state, move |s| s.store(&label, &import_id, &memos, index, &markdown)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn notes_import_skip(window: tauri::WebviewWindow, state: tauri::State<'_, NotesImportState>, import_id: String, index: usize, reason: String) -> Result<(), AppError> {
    let label = window.label().to_owned();
    blocking(&state, move |s| s.skip(&label, &import_id, index, &reason)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn notes_import_finish(window: tauri::WebviewWindow, state: tauri::State<'_, NotesImportState>, import_id: String) -> Result<ImportResult, AppError> {
    let label = window.label().to_owned();
    blocking(&state, move |s| s.end(&label, &import_id)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn notes_import_cancel(window: tauri::WebviewWindow, state: tauri::State<'_, NotesImportState>, import_id: String) -> Result<ImportResult, AppError> {
    let label = window.label().to_owned();
    blocking(&state, move |s| s.end(&label, &import_id)).await
}
/// 창이 닫히거나 화면이 꺼지면 그 창의 가져오기를 끝내.
pub fn release_window(app: &tauri::AppHandle, label: &str) {
    if let Some(state) = app.try_state::<NotesImportState>() {
        state.release_window(label);
    }
}
#[cfg(test)]
#[path = "notes_import_tests.rs"]
mod tests;
