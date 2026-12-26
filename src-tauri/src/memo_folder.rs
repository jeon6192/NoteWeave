//! 사용자가 Finder에서도 보는 메모 폴더(기본 ~/Documents/NoteWeave)의 목록·이름 변경·고정·휴지통 이동.
//! 본문 열기/저장은 기존 desktop pipeline이 담당해. 이름은 메모 폴더 기준 상대 경로(`업무/회의.md`)이고 구분자는 `/`야.
use crate::desktop::{DesktopReadTicket, DesktopState};
use crate::files::AppError;
use crate::recents::RecentsState;
use crate::window_state::WindowState;
use serde::Serialize;
use std::{
    collections::{HashSet, VecDeque},
    fs,
    hash::{BuildHasher, Hasher, RandomState},
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::UNIX_EPOCH,
};
/// 하위 폴더까지 합쳐 살펴보는 항목 수야. 숨김 항목도 하나로 세.
const MAX_ENTRIES: usize = 20_000;
/// 첨부 폴더는 메모마다 있을 수 있어서 따로 세. 안을 보지 않아서 넉넉해도 돼.
const MAX_ATTACHMENT_DIRS: usize = 100_000;
const MAX_FOLDERS: usize = 1_000;
const MAX_DEPTH: usize = 8;
const MAX_NAME_BYTES: usize = 1_000;
const MAX_PINS_BYTES: u64 = 256 * 1024;
const MAX_STEM_BYTES: usize = 200;
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoEntry {
    pub name: String,
    /// 메모가 있는 폴더의 상대 경로야. 맨 위는 빈 문자열이야.
    pub folder: String,
    pub kind: String,
    pub modified_at_ms: u64,
    pub bytes: u64,
    pub pinned: bool,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoListing {
    pub root: String,
    pub entries: Vec<MemoEntry>,
    /// 첨부 폴더를 뺀 하위 폴더의 상대 경로야. 빈 폴더도 들어 있어.
    pub folders: Vec<String>,
    /// 상한에 걸리거나 못 읽은 폴더가 있어서 목록이 전부가 아니야.
    pub truncated: bool,
    /// 너무 깊거나 읽지 못해 안을 보지 않은 폴더야.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped_folders: Vec<String>,
    /// 고정 기록을 못 읽었을 때만 있어. 메모 목록은 그대로 보여 줘.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pins_error: Option<String>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoFolderCreated {
    pub folder: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoMoved {
    #[serde(flatten)]
    pub entry: MemoEntry,
    /// 원래 폴더에 남긴 첨부가 있을 때만 있어.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoTrashed {
    /// 메모와 함께 옮기지 못한 첨부가 있을 때만 있어.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}
#[derive(Default)]
struct Walk {
    files: Vec<(String, fs::Metadata)>,
    folders: Vec<String>,
    truncated: bool,
    skipped: Vec<String>,
}
struct Core {
    root: PathBuf,
    pins: PathBuf,
    serial: Mutex<()>,
    searches: crate::memo_search::Searches,
    attachment_dirs: crate::memo_attachments::Remembered,
    trash: fn(&Path) -> Result<(), AppError>,
}
#[derive(Clone)]
pub struct MemoFolderState {
    core: Arc<Core>,
}
fn err(kind: &str, text: &str) -> AppError {
    AppError::new(kind, text)
}
pub(crate) fn kind_of(name: &str) -> Option<&'static str> {
    crate::files::kind_of(Path::new(name))
}
/// 경로 한 칸에 쓸 수 있는 보이는 이름이야. 경로 구분자·상위 이동·숨김 항목은 거부해.
pub(crate) fn component_valid(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !name.starts_with('.')
        && !name.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
}
/// 첨부 폴더 이름의 뒷부분(` 첨부 3f9a2c`)을 만들어. 가져오기도 이것을 써야 목록이 첨부 폴더로 알아봐.
pub(crate) fn attachment_suffix() -> String {
    loop {
        let tail = format!("{:06x}", RandomState::new().build_hasher().finish() & 0xff_ffff);
        if tail.bytes().any(|b| b.is_ascii_lowercase()) {
            return format!(" 첨부 {tail}");
        }
    }
}
/// 첨부 폴더 이름 `<이름> 첨부 <16진수 6자리>`야. Finder나 동기화가 조합형으로 바꾼 이름도 알아봐.
/// `업무 첨부 202601`처럼 날짜로 끝나는 사용자 폴더를 숨기지 않게 a~f가 있을 때만 그렇게 봐.
pub(crate) fn is_attachment_dir(name: &str) -> bool {
    attachment_tail(name).is_some()
}
pub(crate) fn attachment_tail(name: &str) -> Option<String> {
    let name = crate::memo_search::fold(name);
    let at = name.len().checked_sub(6)?;
    let (head, tail) = name.split_at(at);
    let marked = head.ends_with(&[' ', '첨', '부', ' ']) && head.len() > 4;
    let hex = tail.iter().all(char::is_ascii_hexdigit) && tail.iter().any(char::is_ascii_alphabetic);
    (marked && hex).then(|| tail.iter().collect())
}
fn folder_valid(folder: &str) -> bool {
    folder.len() <= MAX_NAME_BYTES
        && folder.split('/').count() <= MAX_DEPTH
        && folder.split('/').all(|c| component_valid(c) && !is_attachment_dir(c))
}
fn name_valid(name: &str) -> bool {
    let (folder, file) = split_name(name);
    name.len() <= MAX_NAME_BYTES
        && (!name.contains('/') || folder_valid(folder))
        && component_valid(file)
        && kind_of(file).is_some()
}
fn split_name(name: &str) -> (&str, &str) {
    name.rsplit_once('/').unwrap_or(("", name))
}
fn join_name(folder: &str, file: &str) -> String {
    if folder.is_empty() { file.into() } else { format!("{folder}/{file}") }
}
/// 첫 줄이나 사용자가 입력한 이름을 파일 이름 앞부분으로 정리해. 쓸 수 없으면 None.
pub fn clean_stem(raw: &str) -> Option<String> {
    // 제목 기호만 있거나 구분선(---)인 줄은 건너뛰고 첫 의미 있는 줄을 써.
    let line = raw
        .lines()
        .map(|l| l.trim().trim_start_matches('#').trim())
        .find(|l| !l.is_empty() && !l.chars().all(|c| matches!(c, '-' | '=' | '*' | '_')))?;
    let mut out = String::new();
    for c in line.chars() {
        // 파일 이름 255바이트 제한 안에서 확장자 자리를 남기고 문자 경계에서 잘라.
        if out.len() + c.len_utf8() > MAX_STEM_BYTES {
            break;
        }
        out.push(match c {
            '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*' => ' ',
            c if c.is_control() => ' ',
            c => c,
        });
    }
    let out = out.split_whitespace().collect::<Vec<_>>().join(" ");
    // `../../밖`은 `.. .. 밖`이 돼. 점과 빈칸이 번갈아 와도 다 떼야 숨김 이름이 되지 않아.
    let out = out.trim_start_matches(['.', ' ']).trim_end_matches('.').trim().to_string();
    (!out.is_empty()).then_some(out)
}
/// iCloud가 내려받지 않은 파일이야. 훑어볼 때 읽으면 파일마다 내려받기를 기다리게 돼.
pub(crate) fn not_downloaded(m: &fs::Metadata) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        m.st_flags() & 0x4000_0000 != 0
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = m;
        false
    }
}
/// 마지막 칸이 symlink나 장치로 바뀌어 있으면 열지 않아.
pub(crate) fn open_plain(path: &Path) -> Result<fs::File, AppError> {
    #[cfg(target_os = "macos")]
    let flags = 0x100 | 0x4; // O_NOFOLLOW | O_NONBLOCK
    #[cfg(not(target_os = "macos"))]
    let flags = 0x20000 | 0x800;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(flags)
        .open(path)
        .map_err(AppError::io)?;
    if !file.metadata().map_err(AppError::io)?.is_file() {
        return Err(err("scope", "일반 파일만 다뤄요"));
    }
    Ok(file)
}
/// 권한 거부는 macOS 개인정보 보호 설정 안내와 함께 알려. 조용히 빈 목록으로 보이지 않게 해.
fn read_error(e: std::io::Error) -> AppError {
    if e.kind() == std::io::ErrorKind::PermissionDenied {
        return err(
            "permission",
            "메모 폴더를 읽을 권한이 없어요. 시스템 설정 > 개인정보 보호 및 보안 > 파일 및 폴더에서 NoteWeave의 문서 폴더 접근을 허용해 주세요",
        );
    }
    AppError::io(e)
}
fn millis(m: &fs::Metadata) -> u64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
impl MemoFolderState {
    pub fn new(root: PathBuf, pins: PathBuf) -> Self {
        Self::with_trash(root, pins, move_to_trash)
    }
    fn with_trash(root: PathBuf, pins: PathBuf, trash: fn(&Path) -> Result<(), AppError>) -> Self {
        Self {
            core: Arc::new(Core {
                root,
                pins,
                serial: Mutex::new(()),
                searches: Default::default(),
                attachment_dirs: Default::default(),
                trash,
            }),
        }
    }
    pub(crate) fn guard(&self) -> Result<MutexGuard<'_, ()>, AppError> {
        self.core.serial.lock().map_err(|_| err("io", "메모 폴더 잠금이 손상됐어요"))
    }
    pub(crate) fn searches(&self) -> &crate::memo_search::Searches {
        &self.core.searches
    }
    pub(crate) fn attachment_dirs(&self) -> &crate::memo_attachments::Remembered {
        &self.core.attachment_dirs
    }
    /// 없으면 만들어. symlink나 일반 파일이면 쓰지 않아.
    pub fn ensure_root(&self) -> Result<PathBuf, AppError> {
        match fs::symlink_metadata(&self.core.root) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o755)
                    .create(&self.core.root)
                    .map_err(AppError::io)?;
            }
            Err(e) => return Err(AppError::io(e)),
            Ok(m) if !m.is_dir() || m.file_type().is_symlink() => {
                return Err(err("scope", "메모 폴더 자리에 폴더가 아닌 항목이 있어요"))
            }
            Ok(_) => {}
        }
        fs::canonicalize(&self.core.root).map_err(AppError::io)
    }
    pub(crate) fn existing_root(&self) -> Result<Option<PathBuf>, AppError> {
        match fs::symlink_metadata(&self.core.root) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(read_error(e)),
            Ok(m) if !m.is_dir() || m.file_type().is_symlink() => {
                Err(err("scope", "메모 폴더 자리에 폴더가 아닌 항목이 있어요"))
            }
            Ok(_) => Ok(Some(fs::canonicalize(&self.core.root).map_err(read_error)?)),
        }
    }
    /// 하위 폴더의 실제 경로야. 빈 문자열은 메모 폴더 맨 위야. symlink와 이름만 비슷한 별칭은 거부해.
    fn resolve_folder(&self, folder: &str) -> Result<PathBuf, AppError> {
        let root = self.existing_root()?.ok_or_else(|| err("scope", "메모 폴더가 없어요"))?;
        if folder.is_empty() {
            return Ok(root);
        }
        if !folder_valid(folder) {
            return Err(err("scope", "메모 폴더 안의 폴더 이름이 아니에요"));
        }
        let path = root.join(folder);
        let m = fs::symlink_metadata(&path).map_err(AppError::io)?;
        if !m.is_dir() || fs::canonicalize(&path).map_err(AppError::io)? != path {
            return Err(err("scope", "목록의 실제 폴더와 달라요. 목록을 새로고침해 주세요"));
        }
        Ok(path)
    }
    /// 이름을 메모 폴더 안 실제 일반 파일 경로로 바꿔. symlink를 거치는 경로와 숨김 파일은 거부해.
    pub fn resolve(&self, name: &str) -> Result<PathBuf, AppError> {
        if !name_valid(name) {
            return Err(err("scope", "메모 폴더의 MD/SQL/TXT/JSON 파일 이름이 아니에요"));
        }
        let root = self
            .existing_root()?
            .ok_or_else(|| err("scope", "메모 폴더가 없어요"))?;
        let path = root.join(name);
        let m = fs::symlink_metadata(&path).map_err(AppError::io)?;
        if !m.is_file() || m.file_type().is_symlink() {
            return Err(err("scope", "일반 파일만 다뤄요"));
        }
        // 대소문자만 다른 별칭으로 열린 문서 판정을 우회하지 않게 실제 저장 이름과 맞춰.
        if fs::canonicalize(&path).map_err(AppError::io)? != path {
            return Err(err("scope", "목록의 실제 파일 이름과 달라요. 목록을 새로고침해 주세요"));
        }
        Ok(path)
    }
    // 기록이 없을 때만 빈 목록이야. 못 읽은 기록을 빈 목록으로 보면 다음 고정 때 덮어써.
    fn load_pins(&self) -> Result<Vec<String>, AppError> {
        let failed = |reason: String| {
            err("io", &format!(
                "고정한 메모 기록을 읽지 못했어요. 기록은 그대로 뒀어요. 이 파일을 다른 곳으로 옮기면 고정을 새로 시작할 수 있어요: {} ({reason})",
                self.core.pins.display()
            ))
        };
        let m = match fs::metadata(&self.core.pins) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(failed(e.to_string())),
        };
        if !m.is_file() || m.len() > MAX_PINS_BYTES {
            return Err(failed("일반 파일이 아니거나 너무 커요".into()));
        }
        let raw = fs::read(&self.core.pins).map_err(|e| failed(e.to_string()))?;
        serde_json::from_slice(&raw).map_err(|e| failed(e.to_string()))
    }
    fn store_pins(&self, pins: &[String]) -> Result<(), AppError> {
        let parent = self
            .core
            .pins
            .parent()
            .ok_or_else(|| err("scope", "고정 기록 위치가 없어요"))?;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(AppError::io)?;
        let raw = serde_json::to_vec(pins).map_err(AppError::io)?;
        // 읽기 상한을 넘겨 쓰면 다음부터 고정 기록 전체를 못 읽어.
        if raw.len() as u64 > MAX_PINS_BYTES {
            return Err(err("size", "고정한 메모가 너무 많아요. 쓰지 않는 고정을 먼저 해제해 주세요"));
        }
        let temp = parent.join(format!(".memo-pins-{}.tmp", std::process::id()));
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temp)
            .map_err(AppError::io)?;
        f.write_all(&raw)
            .and_then(|_| f.sync_all())
            .map_err(AppError::io)?;
        fs::rename(&temp, &self.core.pins).map_err(AppError::io)
    }
    pub fn list(&self) -> Result<MemoListing, AppError> {
        let _guard = self.guard()?;
        let Some(root) = self.existing_root()? else {
            return Ok(MemoListing {
                root: self.core.root.to_string_lossy().into(),
                entries: vec![],
                folders: vec![],
                truncated: false,
                skipped_folders: vec![],
                pins_error: None,
            });
        };
        let (pins, pins_error) = match self.load_pins() {
            Ok(pins) => (pins, None),
            Err(e) => (vec![], Some(e.message)),
        };
        let walk = Self::walk(&root, MAX_ENTRIES, MAX_ATTACHMENT_DIRS)?;
        let pinned = pins.iter().map(String::as_str).collect::<HashSet<_>>();
        let mut entries = walk
            .files
            .iter()
            .map(|(name, m)| Self::describe(name, m, pinned.contains(name.as_str())))
            .collect::<Vec<_>>();
        entries.sort_by(|a, b| b.modified_at_ms.cmp(&a.modified_at_ms).then(a.name.cmp(&b.name)));
        Ok(MemoListing {
            root: root.to_string_lossy().into(),
            entries,
            folders: walk.folders,
            truncated: walk.truncated,
            skipped_folders: walk.skipped,
            pins_error,
        })
    }
    // 맨 위 폴더부터 차례로 내려가. 상한에 걸려도 맨 위의 메모가 먼저 나와.
    fn walk(root: &Path, max_entries: usize, max_attachments: usize) -> Result<Walk, AppError> {
        let mut out = Walk::default();
        let mut queue = VecDeque::from([String::new()]);
        let (mut seen, mut attachments) = (0, 0);
        while let Some(folder) = queue.pop_front() {
            let top = folder.is_empty();
            let items = match fs::read_dir(root.join(&folder)) {
                Ok(items) => items,
                Err(e) if top => return Err(read_error(e)),
                Err(_) => {
                    out.truncated = true;
                    out.skipped.push(folder);
                    continue;
                }
            };
            for item in items {
                let attachment = item.as_ref().is_ok_and(|item| {
                    item.file_name().to_str().is_some_and(is_attachment_dir) && item.file_type().is_ok_and(|t| t.is_dir())
                });
                let (count, max) = if attachment { (&mut attachments, max_attachments) } else { (&mut seen, max_entries) };
                if *count >= max {
                    out.truncated = true;
                    out.folders.sort();
                    return Ok(out);
                }
                *count += 1;
                if attachment {
                    continue;
                }
                let item = match item {
                    Ok(item) => item,
                    Err(e) if top => return Err(read_error(e)),
                    Err(_) => {
                        out.truncated = true;
                        out.skipped.push(folder.clone());
                        break;
                    }
                };
                let Some(file) = item.file_name().to_str().map(str::to_owned) else { continue };
                if !component_valid(&file) {
                    continue;
                }
                let m = match fs::symlink_metadata(item.path()) {
                    Ok(m) => m,
                    // 읽는 사이 지워졌거나, 볼륨이 이름을 다르게 돌려준 파일이야.
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        out.truncated = true;
                        continue;
                    }
                    Err(e) if top => return Err(read_error(e)),
                    Err(_) => {
                        out.truncated = true;
                        out.skipped.push(folder.clone());
                        break;
                    }
                };
                let name = join_name(&folder, &file);
                if m.is_dir() {
                    if !folder_valid(&name) || out.folders.len() >= MAX_FOLDERS {
                        out.truncated = true;
                        out.skipped.push(name);
                        continue;
                    }
                    out.folders.push(name.clone());
                    queue.push_back(name);
                } else if m.is_file() && name_valid(&name) {
                    out.files.push((name, m));
                }
            }
        }
        out.folders.sort();
        Ok(out)
    }
    fn describe(name: &str, m: &fs::Metadata, pinned: bool) -> MemoEntry {
        MemoEntry {
            name: name.into(),
            folder: split_name(name).0.into(),
            kind: kind_of(name).unwrap_or("txt").into(),
            modified_at_ms: millis(m),
            bytes: m.len(),
            pinned,
        }
    }
    /// `업무/새 폴더`처럼 상위 폴더까지 적어. 상위 폴더는 이미 있어야 해.
    pub fn create_folder(&self, name: &str) -> Result<MemoFolderCreated, AppError> {
        let _guard = self.guard()?;
        let (parent, last) = split_name(name);
        let last = clean_stem(last).ok_or_else(|| err("format", "쓸 수 있는 폴더 이름이 아니에요"))?;
        if is_attachment_dir(&last) {
            return Err(err("format", "'첨부 3f9a2c'처럼 끝나는 이름은 첨부 폴더가 써요. 다른 이름을 골라 주세요"));
        }
        let folder = join_name(parent, &last);
        if folder.split('/').count() > MAX_DEPTH {
            return Err(err("format", "폴더는 8겹까지 만들 수 있어요"));
        }
        if !folder_valid(&folder) {
            return Err(err("format", "쓸 수 있는 폴더 이름이 아니에요"));
        }
        let root = self.ensure_root()?;
        let path = self.resolve_folder(parent)?.join(&last);
        fs::DirBuilder::new().mode(0o755).create(&path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                err("conflict", "같은 이름의 폴더나 파일이 이미 있어요")
            } else {
                AppError::write_io(e)
            }
        })?;
        let path = fs::canonicalize(&path).map_err(AppError::io)?;
        let folder = path
            .strip_prefix(&root)
            .ok()
            .and_then(Path::to_str)
            .ok_or_else(|| err("scope", "만든 폴더가 메모 폴더 밖이에요"))?;
        Ok(MemoFolderCreated { folder: folder.into() })
    }
    pub fn set_pinned(&self, name: &str, pinned: bool) -> Result<(), AppError> {
        let _guard = self.guard()?;
        self.resolve(name)?;
        let mut pins = self.load_pins()?;
        pins.retain(|p| p != name);
        if pinned {
            pins.insert(0, name.to_owned());
        }
        self.store_pins(&pins)
    }
    fn ensure_closed(windows: &WindowState, path: &Path) -> Result<(), AppError> {
        if windows.owner_for_path(&path.to_string_lossy())?.is_some() {
            return Err(err("busy", "열려 있는 탭을 먼저 닫아 주세요. 열린 문서의 저장 대상은 바꾸지 않아요"));
        }
        Ok(())
    }
    /// 같은 폴더 안에서 이름만 바꿔. 확장자는 유지하고 기존 파일을 덮어쓰지 않아.
    pub fn rename(&self, windows: &WindowState, name: &str, new_stem: &str) -> Result<MemoEntry, AppError> {
        let _guard = self.guard()?;
        let from = self.resolve(name)?;
        Self::ensure_closed(windows, &from)?;
        let stem = clean_stem(new_stem).ok_or_else(|| err("format", "쓸 수 있는 이름이 아니에요"))?;
        let ext = Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .ok_or_else(|| err("format", "확장자를 확인하지 못했어요"))?;
        let target_name = join_name(split_name(name).0, &format!("{stem}.{ext}"));
        if !name_valid(&target_name) {
            return Err(err("format", "쓸 수 있는 이름이 아니에요"));
        }
        if target_name == name {
            return self.entry(name);
        }
        let to = from.with_file_name(split_name(&target_name).1);
        rename_exclusive(&from, &to)?;
        // 볼륨이 한글을 조합형으로 바꿔 적으면 목록과 같은 이름으로 돌려줘.
        let target_name = fs::canonicalize(&to)
            .ok()
            .and_then(|p| Some(join_name(split_name(name).0, p.file_name()?.to_str()?)))
            .unwrap_or(target_name);
        self.attachment_dirs().forget(&from);
        if let Ok(mut pins) = self.load_pins() {
            if let Some(p) = pins.iter_mut().find(|p| p.as_str() == name) {
                *p = target_name.clone();
                let _ = self.store_pins(&pins);
            }
        }
        self.entry(&target_name)
    }
    fn entry(&self, name: &str) -> Result<MemoEntry, AppError> {
        let path = self.resolve(name)?;
        let m = fs::symlink_metadata(&path).map_err(AppError::io)?;
        let pinned = self.load_pins().is_ok_and(|pins| pins.iter().any(|p| p == name));
        Ok(Self::describe(name, &m, pinned))
    }
    /// 메모는 이미 옮겨졌어. 최근 기록을 고치지 못해도 되돌리지 않고, 남은 옛 기록은 화면이 알려.
    fn follow_recent(&self, recents: &RecentsState, from: &Path, name: &str) {
        if let Ok(to) = self.resolve(name) {
            let _ = recents.moved(from, &to);
        }
    }
    /// 다른 폴더로 옮겨. 이 메모만 쓰는 첨부 폴더도 함께 옮기고, 중간에 실패하면 모두 되돌려.
    pub fn move_to(&self, windows: &WindowState, name: &str, folder: &str) -> Result<MemoMoved, AppError> {
        let _guard = self.guard()?;
        let from = self.resolve(name)?;
        Self::ensure_closed(windows, &from)?;
        let destination = self.resolve_folder(folder)?;
        let (old_folder, file) = split_name(name);
        if folder == old_folder {
            return Ok(MemoMoved { entry: self.entry(name)?, notice: None });
        }
        let new_name = join_name(folder, file);
        if !name_valid(&new_name) {
            return Err(err("format", "폴더와 메모 이름을 합치면 너무 길어요"));
        }
        let to = destination.join(file);
        if fs::symlink_metadata(&to).is_ok() {
            return Err(err("conflict", "그 폴더에 같은 이름의 메모가 있어요. 이름을 바꾼 뒤 옮겨 주세요"));
        }
        let parent = from.parent().ok_or_else(|| err("scope", "메모의 폴더가 없어요"))?;
        // 본문을 확인하지 못하는 메모도 옮길 수는 있어. 첨부는 남기고 알려.
        let (plan, unread) = match self.attachment_plan(&from) {
            Ok(plan) => (plan, false),
            Err(e) if matches!(e.kind.as_str(), "encoding" | "size") => (Default::default(), true),
            Err(e) => return Err(e),
        };
        let mut steps = plan
            .owned
            .iter()
            .map(|d| (parent.join(d), destination.join(d)))
            .collect::<Vec<_>>();
        // 메모를 마지막에 옮겨서, 첨부를 다 옮기지 못하면 메모는 제자리에 있어.
        steps.push((from.clone(), to));
        // 본문을 읽는 사이에 열렸을 수 있어.
        Self::ensure_closed(windows, &from)?;
        move_all(&steps)?;
        self.attachment_dirs().forget(&from);
        if let Ok(mut pins) = self.load_pins() {
            if let Some(p) = pins.iter_mut().find(|p| p.as_str() == name) {
                *p = new_name.clone();
                let _ = self.store_pins(&pins);
            }
        }
        let notice = if unread {
            Some("메모는 옮겼어요. 본문이 UTF-8이 아니거나 너무 커서 첨부 폴더를 확인하지 못했고, 있었다면 원래 폴더에 남아 있어요".into())
        } else {
            (!plan.kept.is_empty()).then(|| {
                format!("첨부 폴더 {}는 다른 메모도 쓰거나 쓰는지 확인하지 못해서 원래 폴더에 남겼어요. 옮긴 메모에서는 그 첨부가 보이지 않아요", quoted(&plan.kept))
            })
        };
        Ok(MemoMoved { entry: self.entry(&new_name)?, notice })
    }
    /// macOS 휴지통으로 옮겨. Finder의 되돌려 놓기로 복구할 수 있어. 이 메모만 쓰는 첨부 폴더도 함께 옮겨.
    pub fn trash(&self, windows: &WindowState, name: &str) -> Result<MemoTrashed, AppError> {
        let _guard = self.guard()?;
        let path = self.resolve(name)?;
        Self::ensure_closed(windows, &path)?;
        // 첨부를 확인하지 못해도 메모 삭제는 막지 않아. 첨부는 남기고 알려.
        let plan = self.attachment_plan(&path);
        Self::ensure_closed(windows, &path)?;
        (self.core.trash)(&path)?;
        self.attachment_dirs().forget(&path);
        if let Ok(mut pins) = self.load_pins() {
            let before = pins.len();
            pins.retain(|p| p != name);
            if pins.len() != before {
                let _ = self.store_pins(&pins);
            }
        }
        let mut left = Vec::new();
        let notice = match plan {
            Ok(plan) => {
                for d in plan.owned {
                    if (self.core.trash)(&path.with_file_name(&d)).is_err() {
                        left.push(d);
                    }
                }
                left.extend(plan.unknown);
                (!left.is_empty()).then(|| {
                    format!("메모는 휴지통으로 옮겼고 첨부 폴더 {}는 원래 폴더에 남아 있어요", quoted(&left))
                })
            }
            Err(_) => Some("메모는 휴지통으로 옮겼어요. 첨부 폴더를 확인하지 못해서, 있었다면 원래 폴더에 남아 있어요".into()),
        };
        Ok(MemoTrashed { notice })
    }
    pub fn open(&self, desktop: &DesktopState, name: &str) -> Result<DesktopReadTicket, AppError> {
        let path = self.resolve(name)?;
        let q = desktop.enqueue_open(path)?;
        match desktop.open_pending(&q.request_id) {
            Ok(t) => Ok(t),
            Err(e) => {
                let _ = desktop.dismiss(&q.request_id);
                Err(e)
            }
        }
    }
}
fn quoted(names: &[String]) -> String {
    let shown = names.iter().take(3).map(|n| format!("'{n}'")).collect::<Vec<_>>().join(", ");
    if names.len() > 3 { format!("{shown} 외 {}개", names.len() - 3) } else { shown }
}
/// 차례로 옮기다가 실패하면 옮긴 것을 되돌려. 되돌리지 못한 것은 지금 있는 자리를 알려.
fn move_all(steps: &[(PathBuf, PathBuf)]) -> Result<(), AppError> {
    for (n, (from, to)) in steps.iter().enumerate() {
        let Err(e) = rename_exclusive(from, to) else { continue };
        let stuck = steps[..n]
            .iter()
            .rev()
            .filter(|(from, to)| rename_exclusive(to, from).is_err())
            .map(|(_, to)| to.display().to_string())
            .collect::<Vec<_>>();
        let item = from.file_name().unwrap_or_default().to_string_lossy();
        return Err(if stuck.is_empty() {
            AppError::new(&e.kind, format!("'{item}'를 옮기지 못해서 모두 원래대로 뒀어요: {}", e.message))
        } else {
            AppError::new("partial", format!(
                "'{item}'를 옮기지 못했고 먼저 옮긴 첨부도 되돌리지 못했어요. 메모는 원래 폴더에 있고 첨부 폴더는 여기 있어요: {} ({})",
                stuck.join(", "), e.message
            ))
        });
    }
    Ok(())
}
#[cfg(target_os = "macos")]
fn rename_exclusive(from: &Path, to: &Path) -> Result<(), AppError> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    unsafe extern "C" {
        fn renamex_np(from: *const std::ffi::c_char, to: *const std::ffi::c_char, flags: u32) -> i32;
    }
    const RENAME_EXCL: u32 = 0x4;
    let a = CString::new(from.as_os_str().as_bytes()).map_err(AppError::io)?;
    let b = CString::new(to.as_os_str().as_bytes()).map_err(AppError::io)?;
    if unsafe { renamex_np(a.as_ptr(), b.as_ptr(), RENAME_EXCL) } != 0 {
        let e = std::io::Error::last_os_error();
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            return Err(err("conflict", "같은 이름의 파일이 이미 있어요. 기존 파일은 그대로 뒀어요"));
        }
        return Err(AppError::io(e));
    }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
fn rename_exclusive(from: &Path, to: &Path) -> Result<(), AppError> {
    fs::hard_link(from, to).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            err("conflict", "같은 이름의 파일이 이미 있어요. 기존 파일은 그대로 뒀어요")
        } else {
            AppError::io(e)
        }
    })?;
    fs::remove_file(from).map_err(AppError::io)
}
#[cfg(target_os = "macos")]
fn move_to_trash(path: &Path) -> Result<(), AppError> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    unsafe extern "C" {
        fn nw_macos_trash(path: *const std::ffi::c_char, error_code: *mut i64) -> i32;
    }
    let c = CString::new(path.as_os_str().as_bytes()).map_err(AppError::io)?;
    let mut code = 0i64;
    if unsafe { nw_macos_trash(c.as_ptr(), &mut code) } != 1 {
        return Err(AppError::new("io", format!("휴지통으로 옮기지 못했어요(코드 {code}). 파일은 그대로 뒀어요")));
    }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
fn move_to_trash(_path: &Path) -> Result<(), AppError> {
    Err(err("unsupported", "휴지통 이동은 아직 macOS에서만 지원해요. 파일은 그대로 뒀어요"))
}
#[tauri::command(rename_all = "camelCase")]
pub async fn memo_list(state: tauri::State<'_, MemoFolderState>) -> Result<MemoListing, AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.list())
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn memo_create_folder(
    state: tauri::State<'_, MemoFolderState>,
    name: String,
) -> Result<MemoFolderCreated, AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.create_folder(&name))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn memo_set_pinned(
    state: tauri::State<'_, MemoFolderState>,
    name: String,
    pinned: bool,
) -> Result<(), AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.set_pinned(&name, pinned))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn memo_rename(
    state: tauri::State<'_, MemoFolderState>,
    windows: tauri::State<'_, WindowState>,
    recents: tauri::State<'_, RecentsState>,
    name: String,
    new_stem: String,
) -> Result<MemoEntry, AppError> {
    let (s, w, r) = (state.inner().clone(), windows.inner().clone(), recents.inner().clone());
    tauri::async_runtime::spawn_blocking(move || {
        let from = s.resolve(&name)?;
        let renamed = s.rename(&w, &name, &new_stem)?;
        s.follow_recent(&r, &from, &renamed.name);
        Ok(renamed)
    })
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn memo_move(
    state: tauri::State<'_, MemoFolderState>,
    windows: tauri::State<'_, WindowState>,
    recents: tauri::State<'_, RecentsState>,
    name: String,
    folder: String,
) -> Result<MemoMoved, AppError> {
    let (s, w, r) = (state.inner().clone(), windows.inner().clone(), recents.inner().clone());
    tauri::async_runtime::spawn_blocking(move || {
        let from = s.resolve(&name)?;
        let moved = s.move_to(&w, &name, &folder)?;
        s.follow_recent(&r, &from, &moved.entry.name);
        Ok(moved)
    })
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn memo_trash(
    state: tauri::State<'_, MemoFolderState>,
    windows: tauri::State<'_, WindowState>,
    name: String,
) -> Result<MemoTrashed, AppError> {
    let (s, w) = (state.inner().clone(), windows.inner().clone());
    tauri::async_runtime::spawn_blocking(move || s.trash(&w, &name))
        .await
        .map_err(AppError::io)?
}
#[cfg(test)]
#[path = "memo_folder_tests.rs"]
mod tests;
