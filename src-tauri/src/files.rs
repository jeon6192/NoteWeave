//! 파일 읽기와 안전 저장. 원본 바이트와 속성을 지키고, 실패하면 원본과 복구 사본을 남겨.
use crate::encoding::{self, Cp949Reader, Encoding, Utf8Check};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::{Duration},
};

const CHUNK_BYTES: usize = 1024 * 1024;
const MAX_SESSIONS: usize = 128;
const MAX_EDIT_SESSIONS_PER_TARGET: usize = 1024;
const STALE_COPY_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// 사본을 남겼다고 알릴 때 붙여. 기간은 STALE_COPY_AGE와 같아.
pub(crate) const STALE_COPY_NOTICE: &str = "7일이 지나면 앱을 켤 때 지워요";
/// 형식을 아는 확장자야. 저장 창과 메모 목록이 같은 목록을 써. 여기 없는 파일도 글자 파일이면 열 수 있어.
pub(crate) const DOCUMENT_EXTENSIONS: [&str; 20] = [
    "md", "markdown", "sql", "ddl", "dml", "txt", "json", "jsonl", "ndjson", "csv", "tsv", "log", "yaml", "yml", "xml",
    "toml", "ini", "conf", "cfg", "properties",
];
pub(crate) const SAVE_FILTER_NAME: &str = "글자 파일";
/// 복구 기록과 메모 목록이 쓰는 큰 분류야. 세부 형식은 화면이 이름으로 정해. 모르는 확장자는 None이야.
pub(crate) fn kind_of(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "md" | "markdown" => Some("md"),
        "sql" | "ddl" | "dml" => Some("sql"),
        "json" => Some("json"),
        other => DOCUMENT_EXTENSIONS.contains(&other).then_some("txt"),
    }
}
/// 저장할 이름의 확장자는 아는 형식이거나 지금 문서와 같아야 해.
pub(crate) fn savable_name(target: &Path, current: &str) -> bool {
    let extension = |path: &Path| path.extension().map(|x| x.to_ascii_lowercase());
    kind_of(target).is_some() || extension(target) == extension(Path::new(current))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub kind: String,
    pub message: String,
}
impl AppError {
    pub(crate) fn new(kind: &str, message: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            message: message.into(),
        }
    }
    pub(crate) fn io(error: impl std::fmt::Display) -> Self {
        Self::new("io", error.to_string())
    }
    /// 사용자가 고를 폴더·디스크 문제는 다음에 할 일을 알려 줘. 나머지는 OS 문구 그대로야.
    pub(crate) fn write_io(error: std::io::Error) -> Self {
        let guide = match error.raw_os_error() {
            Some(1 | 13) => "이 폴더에 저장할 권한이 없어요. Finder의 정보 가져오기에서 폴더 권한을 확인하거나 다른 이름으로 다른 위치에 저장해 주세요",
            Some(28 | 69) => "디스크에 남은 공간이 부족해 저장하지 못했어요. 공간을 비우고 다시 저장하거나 다른 이름으로 다른 위치에 저장해 주세요",
            Some(30) => "읽기 전용 디스크라 저장하지 못했어요. 다른 이름으로 다른 위치에 저장해 주세요",
            _ => return Self::io(error),
        };
        Self::new("io", format!("{guide}: {error}"))
    }
    fn preserving(mut self, path: &Path) -> Self {
        if path.exists() {
            self.message
                .push_str(&format!("; 저장하려던 내용의 사본({STALE_COPY_NOTICE}): {}", path.display()));
        }
        self
    }
}
impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}
impl std::error::Error for AppError {}
fn lock<T>(value: &Mutex<T>) -> Result<MutexGuard<'_, T>, AppError> {
    value
        .lock()
        .map_err(|_| AppError::new("io", "파일 계층 잠금이 손상됐어요"))
}

#[cfg(test)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fixture {
    pub name: String,
    pub bytes: u64,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBegin {
    pub read_id: String,
    pub document_id: String,
    pub bytes: u64,
    pub bom: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenMeta {
    pub document_id: String,
    pub revision: String,
    pub bom: bool,
    pub encoding: String,
    pub bytes: u64,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadChunk {
    pub text: String,
    pub done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<OpenMeta>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveRequest {
    pub request_id: String,
    pub document_id: String,
    pub edit_session_id: String,
    pub buffer_version: u64,
    pub expected_revision: String,
    pub expected_utf16_length: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub request_id: String,
    pub revision: String,
    pub saved_buffer_version: u64,
    pub bytes: u64,
    pub encoding: String,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveBegin {
    pub request_id: String,
    pub next_sequence: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed: Option<SaveResult>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Stamp {
    dev: u64,
    ino: u64,
    len: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}
impl Stamp {
    fn of(m: &Metadata) -> Result<Self, AppError> {
        if !m.is_file() || m.nlink() != 1 {
            return Err(AppError::new(
                "scope",
                "일반 파일의 단일 hardlink만 지원해요",
            ));
        }
        Ok(Self {
            dev: m.dev(),
            ino: m.ino(),
            len: m.len(),
            modified: (m.mtime(), m.mtime_nsec()),
            changed: (m.ctime(), m.ctime_nsec()),
        })
    }
    fn revision(&self, hash: &str) -> String {
        format!("{}:{}:{hash}", self.dev, self.ino)
    }
}
struct Scan {
    stamp: Stamp,
    digest: String,
    bom: bool,
    encoding: Encoding,
    // 영문·숫자뿐이면 어느 인코딩으로 봐도 같은 파일이야.
    ascii: bool,
}
impl Scan {
    fn revision(&self) -> String {
        self.stamp.revision(&self.digest)
    }
}
struct ReadSession {
    name: String,
    target: PathBuf,
    file: File,
    before: Stamp,
    digest: Sha256,
    carry: Vec<u8>,
    cp949: Option<Cp949Reader>,
    unreadable: Option<AppError>,
    first: bool,
    bom: bool,
    header_bom: bool,
    bytes_read: u64,
}
struct ReadHandle {
    session: Mutex<ReadSession>,
    cancelled: AtomicBool,
}
enum SaveStatus {
    Receiving,
    Completed(SaveResult),
    Failed(AppError),
    Cancelled,
    Acknowledged,
}
struct SaveSession {
    encoding: Encoding,
    preserve_bom: bool,
    published: bool,
    request: SaveRequest,
    target: PathBuf,
    bom: bool,
    staging: PathBuf,
    file: File,
    utf16_length: u64,
    written_bytes: u64,
    digest: Sha256,
    chunks: Vec<[u8; 32]>,
    status: SaveStatus,
    commit_gate: Arc<Mutex<()>>,
    cleanup_stamps: Option<(Stamp, Stamp)>,
}
struct Inner {
    reads: HashMap<String, Arc<ReadHandle>>,
    saves: HashMap<String, Arc<Mutex<SaveSession>>>,
    committed_versions: HashMap<(PathBuf, String), u64>,
}
impl Inner {
    fn check_save_version(&self, key: &(PathBuf, String), version: u64) -> Result<(), AppError> {
        if let Some(committed) = self.committed_versions.get(key) {
            if *committed >= version {
                return Err(AppError::new("stale", "이미 저장한 내용보다 오래된 요청이에요"));
            }
        } else if self.committed_versions.keys().filter(|(target, _)| target == &key.0).count() >= MAX_EDIT_SESSIONS_PER_TARGET {
            return Err(AppError::new("budget", "이 파일을 너무 여러 번 다시 열어서 더 저장할 수 없어요. 다른 이름으로 저장한 뒤 앱을 다시 시작해 주세요"));
        }
        Ok(())
    }
}
struct Core {
    selected: bool,
    root: PathBuf,
    root_identity: Mutex<(u64, u64)>,
    staging: PathBuf,
    staging_identity: Mutex<(u64, u64)>,
    registered: BTreeMap<String, PathBuf>,
    next_id: AtomicU64,
    inner: Mutex<Inner>,
    commit_lock: Mutex<()>,
    // 이 문서를 저장할 인코딩이야. 마지막으로 끝까지 읽거나 저장한 파일을 따라가.
    encoding: Mutex<Encoding>,
}
#[derive(Clone)]
pub struct FileStore {
    core: Arc<Core>,
}

fn identity(path: &Path) -> Result<(u64, u64), AppError> {
    let m = fs::metadata(path).map_err(AppError::io)?;
    Ok((m.dev(), m.ino()))
}
// revision은 dev:ino:sha256이야. 내용이 같으면 다른 프로그램이 파일을 새로 만들어 바꿔 넣었어도 충돌이 아니야.
fn same_content(a: &str, b: &str) -> bool {
    a.rsplit(':').next() == b.rsplit(':').next()
}
fn changed_elsewhere() -> AppError {
    AppError::new(
        "conflict",
        "다른 프로그램이 파일을 바꿨어요. 디스크와 비교하거나 다른 이름으로 저장해 주세요",
    )
}
/// 지워진 앱 전용 폴더만 다시 만들고 만들었는지 알려. 이미 있는 항목은 호출자의 identity 검사에 맡겨.
pub(crate) fn recreate_private_directory(path: &Path) -> Result<bool, AppError> {
    match fs::symlink_metadata(path) {
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(AppError::io(e)),
    }
    let unsafe_parent = || AppError::new("scope", "앱 전용 폴더의 상위 경로가 실제 경로와 달라요");
    let parent = path
        .ancestors()
        .skip(1)
        .find(|p| fs::symlink_metadata(p).is_ok())
        .ok_or_else(unsafe_parent)?;
    if fs::canonicalize(parent).map_err(AppError::io)? != parent {
        return Err(unsafe_parent());
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
        .map_err(AppError::io)?;
    if fs::canonicalize(path).map_err(AppError::io)? != path {
        return Err(unsafe_parent());
    }
    Ok(true)
}
fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}
pub(crate) fn looks_binary(path: &Path) -> Result<bool, AppError> {
    let mut head = Vec::new();
    open_regular(path).and_then(|file| file.take(8192).read_to_end(&mut head)).map_err(AppError::io)?;
    // UTF-16은 NUL이 있어도 글자 파일이야. 인코딩 안내는 읽을 때 해.
    Ok(head.contains(&0) && !head.starts_with(b"\xff\xfe") && !head.starts_with(b"\xfe\xff"))
}
fn scanned_encoding(check: &Utf8Check, file: &mut File) -> Result<Encoding, AppError> {
    if !check.invalid {
        return Ok(Encoding::Utf8);
    }
    encoding::require_cp949(file).map(|_| Encoding::Cp949)
}
fn validate_utf8(bytes: &[u8], carry: &mut Vec<u8>, eof: bool) -> Result<String, AppError> {
    let mut data = std::mem::take(carry);
    data.extend_from_slice(bytes);
    match std::str::from_utf8(&data) {
        Ok(text) => Ok(text.to_owned()),
        Err(error) if error.error_len().is_none() && !eof => {
            let valid = error.valid_up_to();
            carry.extend_from_slice(&data[valid..]);
            Ok(std::str::from_utf8(&data[..valid])
                .map_err(AppError::io)?
                .to_owned())
        }
        Err(_) => Err(AppError::new(
            "encoding",
            "엄격한 UTF-8 디코딩에 실패했어요; 원본은 바꾸지 않았어요",
        )),
    }
}
impl Core {
    // 폴더가 옮겨졌거나 심볼릭 링크로 바뀌면 다시 읽어도 이을 수 없어서, 드라이브를 다시 꽂은 경우와 다르게 안내해.
    fn check_root_path(&self) -> Result<(), AppError> {
        if fs::canonicalize(&self.root).map_err(AppError::io)? != self.root {
            return Err(AppError::new("scope", if self.selected {
                "파일이 있던 폴더의 위치나 이름이 바뀌어서 이 문서로는 다시 읽거나 저장할 수 없어요. 편집한 내용은 그대로 있으니 '다른 이름으로 저장'에서 원래 파일과 다른 이름으로 저장해 주세요"
            } else {
                "합성 root가 교체됐어요"
            }));
        }
        Ok(())
    }
    fn check_root(&self) -> Result<(), AppError> {
        self.check_root_path()?;
        if identity(&self.root)? != *lock(&self.root_identity)? {
            return Err(AppError::new("scope", if self.selected {
                "파일이 있던 폴더나 드라이브가 다시 연결됐어요. '디스크와 비교'를 한 번 하면 편집한 내용을 그대로 두고 다시 저장할 수 있어요"
            } else {
                "합성 root가 교체됐어요"
            }));
        }
        Ok(())
    }
    fn check_staging(&self) -> Result<(), AppError> {
        self.check_root()?;
        let mut expected = lock(&self.staging_identity)?;
        if self.selected && recreate_private_directory(&self.staging)? {
            *expected = identity(&self.staging)?;
        }
        if fs::canonicalize(&self.staging).map_err(AppError::io)? != self.staging
            || identity(&self.staging)? != *expected
        {
            return Err(AppError::new("scope", "임시 폴더가 다른 것으로 바뀌었어요"));
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    fn same_selected_alias(&self, initial: &Path, actual: &Path) -> Result<bool, AppError> {
        if !self.selected
            || initial.parent() != Some(self.root.as_path())
            || actual.parent() != Some(self.root.as_path())
        {
            return Ok(false);
        }
        // root identity는 target 진입에서 확인해. filename alias만 허용하고 symlink/hardlink는 거부해.
        let first = Stamp::of(&fs::symlink_metadata(initial).map_err(AppError::io)?)?;
        let current = Stamp::of(&fs::symlink_metadata(actual).map_err(AppError::io)?)?;
        Ok((first.dev, first.ino) == (current.dev, current.ino))
    }
    fn target(&self, name: &str) -> Result<PathBuf, AppError> {
        self.check_root()?;
        let mut parts = Path::new(name).components();
        if !matches!(parts.next(), Some(Component::Normal(_))) || parts.next().is_some() {
            return Err(AppError::new("scope", "등록한 basename만 열 수 있어요"));
        }
        let initial = self
            .registered
            .get(name)
            .ok_or_else(|| AppError::new("scope", "등록되지 않은 파일이에요"))?;
        let actual = fs::canonicalize(if self.selected {
            initial.clone()
        } else {
            self.root.join(name)
        })
        .map_err(AppError::io)?;
        let same_registered = &actual == initial;
        #[cfg(target_os = "macos")]
        let same_registered = same_registered || self.same_selected_alias(initial, &actual)?;
        if !actual.starts_with(&self.root) || actual.starts_with(&self.staging) || !same_registered
        {
            return Err(AppError::new(
                "scope",
                "연결의 실제 대상이 root 밖이거나 바뀌었어요",
            ));
        }
        Stamp::of(&fs::metadata(&actual).map_err(AppError::io)?)?;
        // 선택 문서는 logical 경로를 유지해 SaveSession.target/ledger key가 나뉘지 않게 해.
        Ok(if self.selected {
            initial.clone()
        } else {
            actual
        })
    }
    fn scan(&self, name: &str, cancelled: Option<&AtomicBool>) -> Result<Scan, AppError> {
        let path = self.target(name)?;
        let mut file = open_regular(&path).map_err(AppError::io)?;
        let before = Stamp::of(&file.metadata().map_err(AppError::io)?)?;
        if before != Stamp::of(&fs::metadata(&path).map_err(AppError::io)?)? {
            return Err(AppError::new("conflict", "읽기 시작 중 파일이 바뀌었어요"));
        }
        let mut digest = Sha256::new();
        let mut bytes = vec![0; CHUNK_BYTES];
        let mut check = Utf8Check::default();
        let mut bom = false;
        let mut first = true;
        loop {
            if cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
                return Err(AppError::new("cancelled", "읽기를 취소했어요"));
            }
            let n = file.read(&mut bytes).map_err(AppError::io)?;
            if first {
                bom = bytes[..n].starts_with(b"\xef\xbb\xbf");
                first = false;
            }
            digest.update(&bytes[..n]);
            check.push(&bytes[..n], n == 0);
            if n == 0 {
                break;
            }
        }
        // 인코딩 오류를 숨긴 채 새로운 revision을 만들지 않는다.
        let encoding = scanned_encoding(&check, &mut file)?;
        if before != Stamp::of(&file.metadata().map_err(AppError::io)?)?
            || before != Stamp::of(&fs::metadata(&path).map_err(AppError::io)?)?
            || self.target(name)? != path
        {
            return Err(AppError::new(
                "conflict",
                "확인하는 동안 파일이 바뀌었어요",
            ));
        }
        Ok(Scan {
            stamp: before,
            digest: format!("{:x}", digest.finalize()),
            bom,
            encoding,
            ascii: !check.wide,
        })
    }
}

impl FileStore {
    #[cfg(test)]
    pub fn new(root: PathBuf) -> Result<Self, AppError> {
        let root = fs::canonicalize(root).map_err(AppError::io)?;
        if !root.is_dir() {
            return Err(AppError::new("scope", "합성 root 디렉터리가 필요해요"));
        }
        let mut registered = BTreeMap::new();
        for entry in fs::read_dir(&root).map_err(AppError::io)? {
            let entry = entry.map_err(AppError::io)?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            if let Ok(actual) = fs::canonicalize(entry.path()) {
                // 범위 밖 symlink도 목록에는 등록하되 열기 시 명시 scope 오류를 낸다.
                if actual.is_file() {
                    registered.insert(name, actual);
                }
            }
        }
        let staging = root.join(".noteweave-staging");
        match fs::DirBuilder::new().mode(0o700).create(&staging) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(AppError::io(e)),
        }
        if fs::canonicalize(&staging).map_err(AppError::io)? != staging || !staging.is_dir() {
            return Err(AppError::new("scope", "임시 폴더로 링크를 쓸 수 없어요"));
        }
        let core = Core {
            selected: false,
            root_identity: Mutex::new(identity(&root)?),
            staging_identity: Mutex::new(identity(&staging)?),
            root,
            staging,
            registered,
            next_id: AtomicU64::new(1),
            inner: Mutex::new(Inner {
                reads: HashMap::new(),
                saves: HashMap::new(),
                committed_versions: HashMap::new(),
            }),
            commit_lock: Mutex::new(()),
                encoding: Mutex::new(Encoding::Utf8),
        };
        Ok(Self {
            core: Arc::new(core),
        })
    }
    // OS 선택으로 허용된 파일 하나만 등록해. 원본 부모는 열거/생성하지 않아.
    pub fn selected_file(target: PathBuf, cache: PathBuf) -> Result<Self, AppError> {
        let target = fs::canonicalize(target).map_err(AppError::io)?;
        Stamp::of(&fs::metadata(&target).map_err(AppError::io)?)?;
        let root = target
            .parent()
            .ok_or_else(|| AppError::new("scope", "부모 경로가 없어요"))?
            .to_path_buf();
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&cache)
            .map_err(AppError::io)?;
        let staging = fs::canonicalize(&cache).map_err(AppError::io)?;
        if staging != cache || staging == root {
            return Err(AppError::new(
                "scope",
                "임시 폴더는 원본 폴더 밖에 있어야 해요",
            ));
        }
        Ok(Self {
            core: Arc::new(Core {
                selected: true,
                root_identity: Mutex::new(identity(&root)?),
                staging_identity: Mutex::new(identity(&staging)?),
                root,
                staging,
                registered: BTreeMap::from([("selected".into(), target)]),
                next_id: AtomicU64::new(1),
                inner: Mutex::new(Inner {
                    reads: HashMap::new(),
                    saves: HashMap::new(),
                    committed_versions: HashMap::new(),
                }),
                commit_lock: Mutex::new(()),
                encoding: Mutex::new(Encoding::Utf8),
            }),
        })
    }
    // 폴더를 다시 만들거나 드라이브를 다시 꽂으면 같은 경로라도 identity가 바뀌어.
    // 사용자가 다시 읽거나 다시 연 때만 새 폴더로 이어. 내용이 달라졌으면 저장 때 충돌로 막혀.
    pub(crate) fn rebind_root(&self) -> Result<(), AppError> {
        if !self.core.selected {
            return Ok(());
        }
        let _commit = lock(&self.core.commit_lock)?;
        self.core.check_root_path()?;
        *lock(&self.core.root_identity)? = identity(&self.core.root)?;
        Ok(())
    }
    // 외부 변경 감시용이야. stat 값이 알고 있던 값과 같으면 본문을 다시 읽지 않고, 다르면 revision을 새로 계산해.
    pub(crate) fn disk_probe(&self, known_stamp: Option<&str>) -> Result<(String, Option<String>), AppError> {
        if !self.core.selected {
            return Err(AppError::new("scope", "OS에서 선택해 등록한 문서만 외부 변경을 확인할 수 있어요"));
        }
        let path = self.core.target("selected")?;
        let s = Stamp::of(&fs::metadata(&path).map_err(AppError::io)?)?;
        let stamp = format!("{}:{}:{}:{}.{}:{}.{}", s.dev, s.ino, s.len, s.modified.0, s.modified.1, s.changed.0, s.changed.1);
        if known_stamp == Some(stamp.as_str()) {
            return Ok((stamp, None));
        }
        let revision = self.core.scan("selected", None)?.revision();
        Ok((stamp, Some(revision)))
    }
    pub(crate) fn bound_selected_path(&self) -> Result<PathBuf, AppError> {
        if !self.core.selected {
            return Err(AppError::new("scope", "OS에서 선택해 등록한 문서만 경로를 조회할 수 있어요"));
        }
        self.core.target("selected")
    }
    #[cfg(test)]
    pub fn fixtures(&self) -> Result<Vec<Fixture>, AppError> {
        let mut result = Vec::new();
        for name in self.core.registered.keys() {
            let target = self.core.target(name)?;
            result.push(Fixture {
                name: name.clone(),
                bytes: fs::metadata(target).map_err(AppError::io)?.len(),
            });
        }
        Ok(result)
    }
    pub fn begin_open(&self, name: &str) -> Result<OpenBegin, AppError> {
        let target = self.core.target(name)?;
        let mut file = open_regular(&target).map_err(AppError::io)?;
        let before = Stamp::of(&file.metadata().map_err(AppError::io)?)?;
        let mut header = vec![0; 3.min(before.len as usize)];
        file.read_exact(&mut header).map_err(AppError::io)?;
        file.seek(SeekFrom::Start(0)).map_err(AppError::io)?;
        let header_bom = header == b"\xef\xbb\xbf";
        // 읽을 수 없는 인코딩은 첫 조각을 읽을 때 알려. 위치는 어느 쪽이든 맨 앞으로 되돌려.
        let detected = encoding::detect(&mut file);
        file.seek(SeekFrom::Start(0)).map_err(AppError::io)?;
        let (cp949, unreadable) = match detected {
            Ok(encoding) => ((encoding == Encoding::Cp949).then(Cp949Reader::new), None),
            Err(error) => (None, Some(error)),
        };
        let after_header = Stamp::of(&fs::metadata(&target).map_err(AppError::io)?)?;
        if before != after_header {
            return Err(AppError::new("conflict", format!(
                "여는 동안 파일이 바뀌었어요. 다시 열어 주세요 (식별 {}, 크기 {}, 수정 시각 {}, 변경 시각 {})",
                (before.dev, before.ino) == (after_header.dev, after_header.ino),
                before.len == after_header.len,
                before.modified == after_header.modified,
                before.changed == after_header.changed,
            )));
        }
        let bytes = before.len;
        let read_id = format!("read-{}", self.core.next_id.fetch_add(1, Ordering::Relaxed));
        let session = ReadSession {
            name: name.into(),
            target,
            file,
            before,
            digest: Sha256::new(),
            carry: Vec::new(),
            cp949,
            unreadable,
            first: true,
            bom: false,
            header_bom,
            bytes_read: 0,
        };
        let mut inner = lock(&self.core.inner)?;
        if inner.reads.len() >= MAX_SESSIONS {
            return Err(AppError::new("protocol", "동시 읽기 한도에 도달했어요"));
        }
        inner.reads.insert(
            read_id.clone(),
            Arc::new(ReadHandle {
                session: Mutex::new(session),
                cancelled: AtomicBool::new(false),
            }),
        );
        Ok(OpenBegin {
            read_id,
            document_id: name.into(),
            bytes,
            bom: header_bom,
        })
    }
    pub fn pull_read(&self, read_id: &str) -> Result<ReadChunk, AppError> {
        let handle = lock(&self.core.inner)?
            .reads
            .get(read_id)
            .cloned()
            .ok_or_else(|| AppError::new("cancelled", "종료되거나 취소된 읽기예요"))?;
        let result = (|| {
            if handle.cancelled.load(Ordering::Acquire) {
                return Err(AppError::new("cancelled", "취소된 읽기예요"));
            }
            let mut r = lock(&handle.session)?;
            if let Some(error) = r.unreadable.take() {
                return Err(error);
            }
            let mut bytes = vec![0; CHUNK_BYTES];
            let n = CHUNK_BYTES.min(r.before.len.saturating_sub(r.bytes_read) as usize);
            r.file.read_exact(&mut bytes[..n]).map_err(|e| {
                AppError::new("conflict", format!("읽기 도중 파일이 짧아졌어요: {e}"))
            })?;
            bytes.truncate(n);
            r.digest.update(&bytes);
            r.bytes_read += n as u64;
            if r.first {
                r.bom = bytes.starts_with(b"\xef\xbb\xbf");
                r.first = false;
                if r.bom {
                    bytes.drain(..3);
                }
            }
            let text = match &mut r.cp949 {
                Some(reader) => reader.push(&bytes, n == 0)?,
                None => validate_utf8(&bytes, &mut r.carry, n == 0)?,
            };
            if n != 0 {
                return Ok(ReadChunk {
                    text,
                    done: false,
                    metadata: None,
                });
            }
            let raw_digest = format!("{:x}", r.digest.clone().finalize());
            let verified = self.core.scan(&r.name, Some(&handle.cancelled))?;
            let stamp_matches = verified.stamp == r.before;
            let digest_matches = verified.digest == raw_digest;
            let bom_matches = r.bom == r.header_bom && verified.bom == r.header_bom;
            let length_matches = r.bytes_read == r.before.len;
            if !stamp_matches || !digest_matches || !bom_matches || !length_matches
                || Stamp::of(&r.file.metadata().map_err(AppError::io)?)? != r.before
                || self.core.target(&r.name)? != r.target
            {
                // 진단 조회 실패가 앞서 확인한 conflict를 다른 오류로 덮지 않게 해.
                let descriptor_matches = r.file.metadata().ok()
                    .and_then(|m| Stamp::of(&m).ok()).as_ref() == Some(&r.before);
                let target_matches = self.core.target(&r.name).ok().as_ref() == Some(&r.target);
                // 본문/경로/hash/속성값 없이 실패한 검증 경계만 전달해.
                return Err(AppError::new(
                    "conflict",
                    format!(
                        "읽는 동안 파일이 바뀌었어요. 다시 열어 주세요 (진단 stamp={stamp_matches} digest={digest_matches} bom={bom_matches} length={length_matches} descriptor={descriptor_matches} target={target_matches}; identity={} size={} mtime={} ctime={})",
                        (verified.stamp.dev, verified.stamp.ino) == (r.before.dev, r.before.ino),
                        verified.stamp.len == r.before.len,
                        verified.stamp.modified == r.before.modified,
                        verified.stamp.changed == r.before.changed,
                    ),
                ));
            }
            if handle.cancelled.load(Ordering::Acquire) {
                return Err(AppError::new("cancelled", "취소된 읽기예요"));
            }
            // 영문뿐이면 인코딩을 알 수 없어서 이미 알던 값을 바꾸지 않아.
            let mut known = lock(&self.core.encoding)?;
            if !verified.ascii {
                *known = verified.encoding;
            }
            Ok(ReadChunk {
                text,
                done: true,
                metadata: Some(OpenMeta {
                    document_id: r.name.clone(),
                    revision: verified.revision(),
                    bom: r.bom,
                    encoding: known.label().into(),
                    bytes: r.bytes_read,
                }),
            })
        })();
        if result.as_ref().map_or(true, |part| part.done) {
            lock(&self.core.inner)?.reads.remove(read_id);
        }
        result
    }
    pub fn cancel_open(&self, read_id: &str) -> Result<(), AppError> {
        if let Some(read) = lock(&self.core.inner)?.reads.remove(read_id) {
            read.cancelled.store(true, Ordering::Release);
        }
        Ok(())
    }
    pub fn begin_save(&self, request: SaveRequest) -> Result<SaveBegin, AppError> {
        if !identifier(&request.request_id)
            || !identifier(&request.edit_session_id)
            || request.buffer_version > (1 << 53)
            || request.expected_utf16_length > (1 << 53)
        {
            return Err(AppError::new(
                "protocol",
                "요청 ID나 JS 정수 범위가 잘못됐어요",
            ));
        }
        let existing = lock(&self.core.inner)?
            .saves
            .get(&request.request_id)
            .cloned();
        if let Some(existing) = existing {
            let saved = lock(&existing)?;
            if saved.request != request {
                return Err(AppError::new(
                    "protocol",
                    "같은 요청에 다른 내용을 저장할 수 없어요",
                ));
            }
            let completed = match &saved.status {
                SaveStatus::Completed(result) => Some(result.clone()),
                SaveStatus::Acknowledged => return Err(AppError::new("protocol", "최종 확인한 저장 요청이에요")),
                SaveStatus::Failed(e) => return Err(e.clone()),
                SaveStatus::Cancelled => {
                    return Err(
                        AppError::new("cancelled", "취소한 저장이에요").preserving(&saved.staging)
                    )
                }
                SaveStatus::Receiving => None,
            };
            return Ok(SaveBegin {
                request_id: request.request_id,
                next_sequence: saved.chunks.len() as u64,
                completed,
            });
        }
        let target = self.core.target(&request.document_id)?;
        lock(&self.core.inner)?.check_save_version(&(target.clone(), request.edit_session_id.clone()), request.buffer_version)?;
        let current = self.core.scan(&request.document_id, None)?;
        if !same_content(&current.revision(), &request.expected_revision) {
            return Err(changed_elsewhere());
        }
        self.core.check_staging()?;
        let mut inner = lock(&self.core.inner)?;
        if inner.saves.contains_key(&request.request_id) {
            drop(inner);
            return self.begin_save(request);
        }
        inner.check_save_version(&(target.clone(), request.edit_session_id.clone()), request.buffer_version)?;
        if inner.saves.len() >= MAX_SESSIONS {
            return Err(AppError::new(
                "protocol",
                "저장 요청이 너무 많이 쌓였어요. 다른 이름으로 저장한 뒤 앱을 다시 시작해 주세요",
            ));
        }
        let nonce = self.core.next_id.fetch_add(1, Ordering::Relaxed);
        let staging = self.core.staging.join(format!(
            "{}-{}-{nonce}.stage",
            request.request_id,
            std::process::id()
        ));
        let file = OpenOptions::new()
            .write(true)
            .read(true)
            .create_new(true)
            .mode(0o600)
            .open(&staging)
            .map_err(AppError::io)?;
        let answer = SaveBegin {
            request_id: request.request_id.clone(),
            next_sequence: 0,
            completed: None,
        };
        inner.saves.insert(
            request.request_id.clone(),
            Arc::new(Mutex::new(SaveSession {
                // 비교하느라 읽은 파일이 아니라 지금 바꿀 파일을 따라가. 영문뿐인 파일은 알던 인코딩을 지켜.
                encoding: if current.ascii { *lock(&self.core.encoding)? } else { current.encoding },
                preserve_bom: true,
                published: false,
                request,
                target,
                bom: current.bom,
                staging,
                file,
                utf16_length: 0,
                written_bytes: 0,
                digest: Sha256::new(),
                chunks: Vec::new(),
                status: SaveStatus::Receiving,
                commit_gate: Arc::new(Mutex::new(())),
                cleanup_stamps: None,
            })),
        );
        Ok(answer)
    }
    #[cfg(test)]
    pub(crate) fn save_lifetime_counts_for_test(&self) -> (usize, usize) {
        let inner = self.core.inner.lock().unwrap();
        (inner.saves.len(), inner.committed_versions.len())
    }
    pub(crate) fn has_save_request(&self, request_id: &str) -> Result<bool, AppError> {
        Ok(lock(&self.core.inner)?.saves.contains_key(request_id))
    }
    fn save_handle(&self, request_id: &str) -> Result<Arc<Mutex<SaveSession>>, AppError> {
        lock(&self.core.inner)?
            .saves
            .get(request_id)
            .cloned()
            .ok_or_else(|| AppError::new("protocol", "알 수 없는 저장 요청이에요"))
    }
    // Save As는 선택 대상의 BOM·인코딩이 아니라 업로드 snapshot의 BOM과 UTF-8로 써.
    pub(crate) fn begin_target_save(&self, request: SaveRequest) -> Result<SaveBegin, AppError> {
        let id = request.request_id.clone();
        let result = self.begin_save(request)?;
        let handle = self.save_handle(&id)?;
        let mut saved = lock(&handle)?;
        saved.preserve_bom = false;
        saved.encoding = Encoding::Utf8;
        Ok(result)
    }
    pub(crate) fn target_was_published(&self, id: &str) -> Result<bool, AppError> {
        let handle = self.save_handle(id)?;
        let published = lock(&handle)?.published;
        Ok(published)
    }
    pub fn push_save(&self, request_id: &str, sequence: u64, text: &str) -> Result<(), AppError> {
        let handle = self.save_handle(request_id)?;
        let mut saved = lock(&handle)?;
        match &saved.status {
            SaveStatus::Acknowledged => return Err(AppError::new("protocol", "최종 확인한 저장 요청이에요")),
            SaveStatus::Failed(e) => return Err(e.clone()),
            SaveStatus::Cancelled => {
                return Err(
                    AppError::new("cancelled", "취소한 저장이에요").preserving(&saved.staging)
                )
            }
            _ => {}
        }
        if text.len() > CHUNK_BYTES + 4 {
            return Err(
                AppError::new("protocol", "한 번에 보낸 내용이 1MB를 넘었어요")
                    .preserving(&saved.staging),
            );
        }
        let digest: [u8; 32] = Sha256::digest(text.as_bytes()).into();
        if sequence < saved.chunks.len() as u64 {
            return if saved.chunks[sequence as usize] == digest {
                Ok(())
            } else {
                Err(AppError::new("protocol", "같은 sequence의 내용이 달라요")
                    .preserving(&saved.staging))
            };
        }
        if sequence != saved.chunks.len() as u64 || matches!(saved.status, SaveStatus::Completed(_))
        {
            return Err(
                AppError::new("protocol", "sequence가 누락되거나 완료 후 추가됐어요")
                    .preserving(&saved.staging),
            );
        }
        let length = text.encode_utf16().count() as u64;
        if saved
            .utf16_length
            .checked_add(length)
            .is_none_or(|n| n > saved.request.expected_utf16_length)
        {
            return Err(
                AppError::new("protocol", "저장 문자열 길이가 예상을 초과했어요")
                    .preserving(&saved.staging),
            );
        }
        let bytes = match saved.encoding {
            Encoding::Utf8 => std::borrow::Cow::Borrowed(text.as_bytes()),
            Encoding::Cp949 => match encoding::to_cp949(text) {
                Ok(bytes) => bytes.into(),
                Err(error) => {
                    saved.status = SaveStatus::Failed(error.clone());
                    return Err(error);
                }
            },
        };
        self.core.check_staging()?;
        // 시험에서는 앞부분만 쓴 뒤 공간 부족 오류를 돌려줘서 일부만 쓰인 경우를 검사해.
        let write_result = if !self.core.selected && sequence == 1 && injected("upload_after_prefix_enospc") {
            text.as_bytes()
                .get(..6)
                .ok_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "합성 prefix 6bytes가 없어요",
                    )
                })
                .and_then(|prefix| saved.file.write_all(prefix))
                .and_then(|_| Err(std::io::Error::from_raw_os_error(28)))
        } else {
            saved.file.write_all(&bytes)
        };
        if let Err(e) = write_result {
            let error = AppError::write_io(e).preserving(&saved.staging);
            saved.status = SaveStatus::Failed(error.clone());
            return Err(error);
        }
        saved.utf16_length += length;
        saved.written_bytes += bytes.len() as u64;
        saved.digest.update(&bytes);
        saved.chunks.push(digest);
        Ok(())
    }
    pub(crate) fn cancel_if_present(&self, request_id: &str) -> Result<(), AppError> {
        if lock(&self.core.inner)?.saves.contains_key(request_id) {
            self.cancel_save(request_id)
        } else {
            Ok(())
        }
    }
    pub fn cancel_save(&self, request_id: &str) -> Result<(), AppError> {
        let handle = self.save_handle(request_id)?;
        let mut saved = lock(&handle)?;
        if matches!(saved.status, SaveStatus::Receiving) {
            let result = saved.file.sync_all().map_err(AppError::io);
            saved.status = SaveStatus::Cancelled;
            if !self.core.selected {
            }
            result.map_err(|e| e.preserving(&saved.staging))?;
        }
        Ok(())
    }
    pub fn commit_save(&self, request_id: &str) -> Result<SaveResult, AppError> {
        let handle = self.save_handle(request_id)?;
        let gate = lock(&handle)?.commit_gate.clone();
        let _request_commit = lock(&gate)?;
        {
            let saved = lock(&handle)?;
            match &saved.status {
                SaveStatus::Completed(done) => return Ok(done.clone()),
                SaveStatus::Acknowledged => return Err(AppError::new("protocol", "최종 확인한 저장 요청이에요")),
                SaveStatus::Failed(e) => return Err(e.clone()),
                SaveStatus::Cancelled => {
                    return Err(
                        AppError::new("cancelled", "취소한 저장이에요").preserving(&saved.staging)
                    )
                }
                _ => {}
            }
        }
        #[cfg(test)]
        // 요청별 barrier는 대상 큐를 잡기 전이다. V2가 V1을 추월할 수 있다.
        if let Err(error) = self.barrier(request_id, &handle) {
            let mut saved = lock(&handle)?;
            if matches!(saved.status, SaveStatus::Cancelled) {
                return Err(AppError::new("cancelled", "기다리던 저장을 취소했어요")
                    .preserving(&saved.staging));
            }
            let error = error.preserving(&saved.staging);
            saved.status = SaveStatus::Failed(error.clone());
            return Err(error);
        }
        let _commit = lock(&self.core.commit_lock)?;
        let mut saved = lock(&handle)?;
        match &saved.status {
            SaveStatus::Completed(done) => return Ok(done.clone()),
            SaveStatus::Acknowledged => return Err(AppError::new("protocol", "최종 확인한 저장 요청이에요")),
            SaveStatus::Failed(e) => return Err(e.clone()),
            SaveStatus::Cancelled => {
                return Err(
                    AppError::new("cancelled", "취소한 저장이에요").preserving(&saved.staging)
                )
            }
            _ => {}
        }
        let result = self.commit_locked(&mut saved);
        match result {
            Ok(done) => {
                saved.status = SaveStatus::Completed(done.clone());
                Ok(done)
            }
            Err(error) => {
                let error = error.preserving(&saved.staging);
                saved.status = SaveStatus::Failed(error.clone());
                Err(error)
            }
        }
    }
    // 유효한 최종 receipt는 세션을 회수해. ack_cleanup 오류도 저장 성공을 취소하지 않아.
    pub fn ack_save(&self, request_id: &str, revision: &str, version: u64) -> Result<(), AppError> {
        let handle = self.save_handle(request_id)?;
        let gate = lock(&handle)?.commit_gate.clone();
        let _request_commit = lock(&gate)?;
        let _commit = lock(&self.core.commit_lock)?;
        let mut saved = lock(&handle)?;
        let done = match &saved.status {
            SaveStatus::Completed(done) if done.revision == revision && done.saved_buffer_version == version => done.clone(),
            _ => return Err(AppError::new("protocol", "성공한 저장 receipt와 최종 확인 값이 달라요; 자료를 유지했어요")),
        };
        let cleanup = (|| {
            self.core.check_staging()?;
            if !same_content(&self.core.scan(&saved.request.document_id, None)?.revision(), &done.revision) {
                return Err(AppError::new("conflict", "최종 확인 전에 디스크가 바뀌어 성공 복구 사본을 유지했어요"));
            }
            let (stage_stamp, backup_stamp) = saved.cleanup_stamps.as_ref()
                .ok_or_else(|| AppError::new("scope", "저장한 임시 파일을 확인하지 못해서 사본을 남겨 뒀어요"))?;
            let backup = saved.staging.with_extension("original");
            for (path, expected) in [(&saved.staging, stage_stamp), (&backup, backup_stamp)] {
                let actual = Stamp::of(&fs::symlink_metadata(path).map_err(AppError::io)?)?;
                if &actual != expected { return Err(AppError::new("scope", "성공 artifact가 바뀌어 사본을 유지했어요")); }
            }
            for (path, expected) in [(&saved.staging, stage_stamp), (&backup, backup_stamp)] {
                self.core.check_staging()?;
                if &Stamp::of(&fs::symlink_metadata(path).map_err(AppError::io)?)? != expected {
                    return Err(AppError::new("scope", "정리 직전 artifact가 바뀌었어요"));
                }
                fs::remove_file(path).map_err(AppError::io)?;
            }
            File::open(&self.core.staging).and_then(|f| f.sync_all()).map_err(AppError::io)
        })();
        saved.status = SaveStatus::Acknowledged;
        lock(&self.core.inner)?.saves.remove(request_id);
        cleanup.map_err(|e| AppError::new("ack_cleanup", format!("저장은 이미 성공했고 요청 수명은 종료됐어요; 사본 정리 경고: {}. 남은 사본은 {STALE_COPY_NOTICE}", e.message)))
    }
    fn commit_locked(&self, saved: &mut SaveSession) -> Result<SaveResult, AppError> {
        let key = (saved.target.clone(), saved.request.edit_session_id.clone());
        // commit_lock을 잡은 상태에서 교체 전에 새 key 예산과 버전을 다시 확인해.
        lock(&self.core.inner)?.check_save_version(&key, saved.request.buffer_version)?;
        if saved.utf16_length != saved.request.expected_utf16_length {
            return Err(AppError::new(
                "protocol",
                "저장할 내용이 알려 준 길이보다 짧아요",
            ));
        }
        self.core.check_staging()?;
        if self.core.target(&saved.request.document_id)? != saved.target {
            return Err(AppError::new("scope", "저장 대상이 바뀌었어요"));
        }
        let current = self.core.scan(&saved.request.document_id, None)?;
        if !same_content(&current.revision(), &saved.request.expected_revision) {
            return Err(changed_elsewhere());
        }
        let original_file_metadata = fs::metadata(&saved.target).map_err(AppError::io)?;
        let original_mode = original_file_metadata.mode();
        if original_file_metadata.permissions().readonly() {
            return Err(AppError::new("io", "읽기 전용 파일이라 저장하지 못했어요. Finder의 정보 가져오기에서 쓰기 권한을 주거나 다른 이름으로 저장해 주세요"));
        }
        #[cfg(target_os = "macos")]
        if file_flags(&original_file_metadata) & LOCKED_FLAGS != 0 {
            return Err(AppError::new("io", "파일이 잠겨 있어 저장하지 못했어요. Finder의 정보 가져오기에서 '잠금'을 풀거나 다른 이름으로 저장해 주세요"));
        }
        let original_metadata = if self.core.selected {
            Some(selected_metadata(&saved.target, None)?)
        } else {
            None
        };
        saved.file.sync_all().map_err(AppError::io)?;
        #[cfg(target_os="macos")]
        if self.core.selected && fs::canonicalize(&saved.target).map_err(AppError::io)? != saved.target {
            return Err(AppError::new("conflict","선택 파일의 이름 case/표기가 바뀌었어요. 원본 이름과 본문은 변경하지 않았어요; 사본으로 현재 내용을 보존한 뒤 다시 선택해 주세요"));
        }
        if !saved.staging.exists() {
            return Err(AppError::new("io", "저장하던 임시 파일이 지워졌어요. 원래 파일은 그대로예요. 다시 저장해 주세요"));
        }
        let staged = scan_private(&saved.staging)?;
        if saved.preserve_bom && staged.bom != saved.bom {
            return Err(AppError::new(
                "protocol",
                "저장할 내용의 BOM이 원본과 달라요",
            ));
        }
        // 아주 짧은 CP949 글은 우연히 UTF-8로도 읽혀. 다시 열 때 다른 글자가 되니 쓰지 않아.
        if staged.encoding != saved.encoding && !staged.ascii {
            return Err(AppError::new("encoding", "CP949로 저장하면 다시 열 때 다른 글자로 읽힐 수 있어요. ‘다른 이름으로 저장’을 쓰면 UTF-8로 저장돼요"));
        }
        let uploaded_digest = format!("{:x}", saved.digest.clone().finalize());
        if staged.digest != uploaded_digest || staged.stamp.len != saved.written_bytes {
            return Err(AppError::new(
                "conflict",
                "임시 파일이 저장할 내용과 달라요",
            ));
        }
        let staged_bytes = staged.stamp.len;
        if identity(&saved.staging)? != {
            let m = saved.file.metadata().map_err(AppError::io)?;
            (m.dev(), m.ino())
        } {
            return Err(AppError::new("scope", "임시 파일이 다른 것으로 바뀌었어요"));
        }
        // 선택 파일 권한은 부모의 read/list 권한이 아니야. 교체 전에 search-only FD를 pin해.
        let root_identity = *lock(&self.core.root_identity)?;
        let parent_sync = open_directory_for_sync(&self.core.root, root_identity)?;
        // 실패 뒤에도 snapshot과 이전 원본을 읽을 수 있게 별도 사본을 남긴다.
        let backup = saved.staging.with_extension("original");
        let publication = if self.core.selected {
            saved
                .target
                .parent()
                .ok_or_else(|| AppError::new("scope", "부모 경로가 없어요"))?
                .join(format!(
                    ".noteweave-{}-{}-{}.publish",
                    saved.request.request_id,
                    std::process::id(),
                    self.core.next_id.fetch_add(1, Ordering::Relaxed)
                ))
        } else {
            saved.staging.with_extension("publish")
        };
        copy_synced(&saved.target, &backup)?;
        if scan_private(&backup)?.digest != current.digest {
            return Err(AppError::new(
                "conflict",
                "원본 복구 사본을 만드는 중 변경됐어요",
            ));
        }
        let mut publication_guard = Publication {
            file: copy_synced(&saved.staging, &publication)?,
            path: publication.clone(),
            keep: !self.core.selected,
        };
        if scan_private(&publication)?.digest != uploaded_digest {
            return Err(AppError::new(
                "conflict",
                "저장 직전의 사본이 저장할 내용과 달라요",
            ));
        }
        if self.core.selected {
            selected_metadata(&saved.target, Some(&publication))?;
        }
        fs::set_permissions(
            &publication,
            fs::metadata(&saved.target)
                .map_err(AppError::io)?
                .permissions(),
        )
        .map_err(AppError::io)?;
        #[cfg(target_os = "macos")]
        copy_user_flags(&original_file_metadata, &publication_guard.file)?;
        File::open(&publication)
            .and_then(|f| f.sync_all())
            .map_err(AppError::io)?;
        File::open(&self.core.staging)
            .and_then(|f| f.sync_all())
            .map_err(AppError::io)?;
        self.core.check_staging()?;
        let final_scan = self.core.scan(&saved.request.document_id, None)?;
        // 저장하는 동안의 교체는 내용이 같아도 막아. 위에서 읽은 바로 그 파일만 바꿔.
        if final_scan.revision() != current.revision() {
            return Err(changed_elsewhere());
        }
        if let Some(attributes) = &original_metadata {
            if &selected_metadata(&saved.target, None)? != attributes
                || !same_transferable_metadata(&selected_metadata(&publication, None)?, attributes)
            {
                return Err(AppError::new(
                    "conflict",
                    "commit 직전 확장 속성이 달라졌어요",
                ));
            }
        }
        if !self.core.selected && injected("before_replace") {
            return Err(AppError::new("io", "before_replace 합성 실패 주입"));
        }
        saved.cleanup_stamps = Some((
            Stamp::of(&fs::symlink_metadata(&saved.staging).map_err(AppError::io)?)?,
            Stamp::of(&fs::symlink_metadata(&backup).map_err(AppError::io)?)?,
        ));
        if self.core.selected {
            if let Err(error) = selected_replace(&saved.target, &publication) {
                // 원본이 제자리에 없으면 새 내용이 이 파일에만 있을 수 있어 남겨.
                publication_guard.keep = identity(&saved.target).ok()
                    != Some((current.stamp.dev, current.stamp.ino));
                return Err(if publication_guard.keep {
                    AppError::new(&error.kind, format!("{}; 문서 옆에 남긴 새 내용: {}", error.message, publication.display()))
                } else {
                    error
                });
            }
        } else {
            fs::rename(&publication, &saved.target).map_err(AppError::io)?;
        }
        saved.published = true;
        *lock(&self.core.encoding)? = saved.encoding;
        lock(&self.core.inner)?
            .committed_versions
            .insert(key, saved.request.buffer_version);
        if let Some(attributes) = &original_metadata {
            let replaced_metadata = selected_metadata(&saved.target, None)?;
            if !same_transferable_metadata(&replaced_metadata, attributes)
                || (attributes.iter().any(|(name, _)| name == b"com.apple.macl")
                    && !replaced_metadata
                        .iter()
                        .any(|(name, _)| name == b"com.apple.macl"))
                || fs::metadata(&saved.target).map_err(AppError::io)?.mode() != original_mode
            {
                return Err(AppError::new(
                    "metadata",
                    "OS 교체 뒤 파일 속성 검증에 실패했어요; 대상 본문은 이미 바뀌었을 수 있어요. 이전 본문 복구 사본은 아래 사본과 같은 폴더에 있어요",
                ));
            }
            File::open(&saved.target)
                .and_then(|f| f.sync_all())
                .map_err(AppError::io)?;
        }
        if !self.core.selected && injected("after_replace_sync") {
            return Err(AppError::new(
                "io",
                "after_replace_sync 합성 실패 주입; 대상 교체 뒤 내구성 확인 실패",
            ));
        }
        // rename 후 디렉터리 sync 실패는 saved로 표시하지 않는다. 두 복구 사본은 남는다.
        self.core.check_root()?;
        parent_sync.sync_all().map_err(|e| {
            AppError::io(e)
        })?;
        self.core.check_root()?;
        let result = self.core.scan(&saved.request.document_id, None)?;
        if result.digest != uploaded_digest || result.stamp.len != staged_bytes {
            return Err(AppError::new(
                "conflict",
                "저장한 직후 파일이 달라졌어요",
            ));
        }
        Ok(SaveResult {
            request_id: saved.request.request_id.clone(),
            revision: result.revision(),
            saved_buffer_version: saved.request.buffer_version,
            bytes: staged_bytes,
            encoding: saved.encoding.label().into(),
        })
    }
    /// 시험이 저장 순서를 붙잡아 두는 자리야.
    #[cfg(test)]
    fn barrier(&self, request_id: &str, session: &Mutex<SaveSession>) -> Result<(), AppError> {
        if self.core.selected {
            return Ok(());
        }
        let Some(control) = std::env::var_os("NOTEWEAVE_BARRIERS") else {
            return Ok(());
        };
        let directory = fs::canonicalize(control).map_err(AppError::io)?;
        if !directory.is_dir() || directory.starts_with(&self.core.root) {
            return Err(AppError::new(
                "scope",
                "barrier는 root와 분리된 합성 제어 디렉터리만 허용해요",
            ));
        }
        let waiting = directory.join(format!("{request_id}.waiting"));
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&waiting)
            .and_then(|mut f| {
                f.write_all(b"waiting before commit queue\n")?;
                f.sync_all()
            })
            .map_err(AppError::io)?;
        eprintln!("barrier waiting {request_id}");
        let until = std::time::Instant::now() + Duration::from_secs(30);
        while !directory.join(format!("{request_id}.release")).is_file() {
            if matches!(lock(session)?.status, SaveStatus::Cancelled) {
                eprintln!("barrier cancelled {request_id}");
                return Err(AppError::new("cancelled", "기다리던 저장을 취소했어요"));
            }
            if std::time::Instant::now() >= until {
                eprintln!("barrier timeout {request_id}");
                return Err(AppError::new("io", "commit barrier 30초 타임아웃"));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        eprintln!("barrier released {request_id}");
        Ok(())
    }
}
fn scan_private(path: &Path) -> Result<Scan, AppError> {
    let mut file = File::open(path).map_err(AppError::io)?;
    let before = Stamp::of(&file.metadata().map_err(AppError::io)?)?;
    if before != Stamp::of(&fs::metadata(path).map_err(AppError::io)?)? {
        return Err(AppError::new("scope", "복구 파일이 교체됐어요"));
    }
    let mut digest = Sha256::new();
    let mut buffer = vec![0; CHUNK_BYTES];
    let mut check = Utf8Check::default();
    let mut header = Vec::new();
    loop {
        let n = file.read(&mut buffer).map_err(AppError::io)?;
        header.extend_from_slice(&buffer[..n.min(3 - header.len())]);
        digest.update(&buffer[..n]);
        check.push(&buffer[..n], n == 0);
        if n == 0 {
            break;
        }
    }
    let encoding = scanned_encoding(&check, &mut file)?;
    if before != Stamp::of(&file.metadata().map_err(AppError::io)?)?
        || before != Stamp::of(&fs::metadata(path).map_err(AppError::io)?)?
    {
        return Err(AppError::new(
            "conflict",
            "복구 파일을 검증하는 중 변경됐어요",
        ));
    }
    Ok(Scan {
        stamp: before,
        digest: format!("{:x}", digest.finalize()),
        bom: header == b"\xef\xbb\xbf",
        encoding,
        ascii: !check.wide,
    })
}
// 교체하지 못한 문서 옆 임시 파일을 지워. 같은 이름에 다른 파일이 들어왔으면 건드리지 않아.
struct Publication {
    path: PathBuf,
    file: File,
    keep: bool,
}
impl Drop for Publication {
    fn drop(&mut self) {
        if !self.keep {
            remove_own_file(&self.path, &self.file);
        }
    }
}
fn remove_own_file(path: &Path, file: &File) {
    if let (Ok(own), Ok(current)) = (file.metadata(), fs::symlink_metadata(path)) {
        if (own.dev(), own.ino()) == (current.dev(), current.ino()) {
            let _ = fs::remove_file(path);
        }
    }
}
// sys/stat.h의 UF_/SF_ IMMUTABLE·APPEND와 사용자가 바꿀 수 있는 UF_NODUMP·OPAQUE·HIDDEN이야.
#[cfg(target_os = "macos")]
const LOCKED_FLAGS: u32 = 0x2 | 0x4 | 0x20000 | 0x40000;
#[cfg(target_os = "macos")]
const KEPT_FLAGS: u32 = 0x1 | 0x8 | 0x8000;
#[cfg(target_os = "macos")]
fn file_flags(m: &Metadata) -> u32 {
    std::os::macos::fs::MetadataExt::st_flags(m)
}
#[cfg(target_os = "macos")]
fn copy_user_flags(from: &Metadata, to: &File) -> Result<(), AppError> {
    use std::os::fd::AsRawFd;
    unsafe extern "C" {
        fn fchflags(fd: i32, flags: u32) -> i32;
    }
    let kept = file_flags(from) & KEPT_FLAGS;
    let current = file_flags(&to.metadata().map_err(AppError::io)?);
    if current & KEPT_FLAGS != kept
        && unsafe { fchflags(to.as_raw_fd(), current & !KEPT_FLAGS | kept) } != 0
    {
        return Err(AppError::io(std::io::Error::last_os_error()));
    }
    Ok(())
}
// macl 값은 OS safe-save가 관리해. 다른 속성은 복사 전후 bytes를 정확히 대조해.
fn same_transferable_metadata(a: &[(Vec<u8>, Vec<u8>)], b: &[(Vec<u8>, Vec<u8>)]) -> bool {
    a.iter()
        .filter(|(name, _)| name != b"com.apple.macl")
        .eq(b.iter().filter(|(name, _)| name != b"com.apple.macl"))
}

#[cfg(target_os = "macos")]
fn selected_replace(target: &Path, publication: &Path) -> Result<(), AppError> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    unsafe extern "C" {
        fn nw_macos_safe_replace(
            target: *const std::ffi::c_char,
            publication: *const std::ffi::c_char,
            error_code: *mut i64,
        ) -> i32;
    }
    let target = CString::new(target.as_os_str().as_bytes()).map_err(AppError::io)?;
    let publication = CString::new(publication.as_os_str().as_bytes()).map_err(AppError::io)?;
    let mut code = 0;
    if unsafe { nw_macos_safe_replace(target.as_ptr(), publication.as_ptr(), &mut code) } != 1 {
        return Err(AppError::new(
            "io",
            match code {
                513 => format!("파일이나 폴더를 바꿀 권한이 없어 저장하지 못했어요. Finder의 정보 가져오기에서 권한과 '잠금'을 확인하거나 다른 이름으로 저장해 주세요 (코드 {code})"),
                640 => format!("디스크에 남은 공간이 부족해 저장하지 못했어요. 공간을 비우고 다시 저장하거나 다른 이름으로 다른 위치에 저장해 주세요 (코드 {code})"),
                _ => format!("파일을 새 내용으로 바꾸지 못했어요. 다시 저장하거나 다른 이름으로 저장해 주세요 (코드 {code})"),
            },
        ));
    }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
fn selected_replace(_: &Path, _: &Path) -> Result<(), AppError> {
    Err(AppError::new(
        "metadata",
        "이 OS의 안전 교체는 아직 검증하지 않았어요",
    ))
}

// mode 외 metadata를 조용히 떨어뜨리지 않아. ACL/본문 결합 속성은 지원 정책 동결 전 거부해.
#[cfg(target_os = "macos")]
fn selected_metadata(
    path: &Path,
    destination: Option<&Path>,
) -> Result<Vec<(Vec<u8>, Vec<u8>)>, AppError> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    unsafe extern "C" {
        fn listxattr(
            path: *const std::ffi::c_char,
            names: *mut std::ffi::c_char,
            size: usize,
            options: i32,
        ) -> isize;
        fn getxattr(
            path: *const std::ffi::c_char,
            name: *const std::ffi::c_char,
            value: *mut std::ffi::c_void,
            size: usize,
            position: u32,
            options: i32,
        ) -> isize;
        fn setxattr(
            path: *const std::ffi::c_char,
            name: *const std::ffi::c_char,
            value: *const std::ffi::c_void,
            size: usize,
            position: u32,
            options: i32,
        ) -> i32;
        fn acl_get_file(path: *const std::ffi::c_char, kind: i32) -> *mut std::ffi::c_void;
        fn acl_free(acl: *mut std::ffi::c_void) -> i32;
    }
    let source = CString::new(path.as_os_str().as_bytes()).map_err(AppError::io)?;
    let target = destination
        .map(|p| CString::new(p.as_os_str().as_bytes()))
        .transpose()
        .map_err(AppError::io)?;
    let mut result = Vec::new();
    unsafe {
        let count = listxattr(source.as_ptr(), std::ptr::null_mut(), 0, 0x21);
        if count < 0 {
            return Err(AppError::io(std::io::Error::last_os_error()));
        }
        if count > 1024 * 1024 {
            return Err(AppError::new(
                "metadata",
                "파일의 확장 속성이 너무 많아서 저장하지 않았어요",
            ));
        }
        let mut names = vec![0u8; count as usize];
        if listxattr(
            source.as_ptr(),
            names.as_mut_ptr().cast(),
            names.len(),
            0x21,
        ) != count
        {
            return Err(AppError::new("conflict", "확장 속성 목록이 바뀌었어요"));
        }
        let acl = acl_get_file(source.as_ptr(), 0x100);
        if !acl.is_null() {
            acl_free(acl);
            return Err(AppError::new(
                "metadata",
                "명시 ACL 원본은 아직 안전 저장을 지원하지 않아요; 저장하지 않았어요",
            ));
        }
        let acl_error = std::io::Error::last_os_error();
        // macOS는 extended ACL이 없는 기존 파일에 ENOENT를 반환해.
        if acl_error.raw_os_error() != Some(2) || !path.is_file() {
            return Err(AppError::io(acl_error));
        }
        let mut total = 0usize;
        for name in names.split(|b| *b == 0).filter(|n| !n.is_empty()) {
            if name == b"com.apple.decmpfs" || name == b"com.apple.ResourceFork" {
                return Err(AppError::new(
                    "metadata",
                    "본문 결합 속성 원본은 아직 안전 저장을 지원하지 않아요",
                ));
            }
            let key = CString::new(name).map_err(AppError::io)?;
            let size = getxattr(
                source.as_ptr(),
                key.as_ptr(),
                std::ptr::null_mut(),
                0,
                0,
                0x21,
            );
            if size < 0 {
                return Err(AppError::io(std::io::Error::last_os_error()));
            }
            total = total
                .checked_add(size as usize)
                .ok_or_else(|| AppError::new("metadata", "속성 크기 오류"))?;
            if total > 8 * 1024 * 1024 {
                return Err(AppError::new(
                    "metadata",
                    "파일의 확장 속성이 8MB를 넘어서 저장하지 않았어요",
                ));
            }
            let mut value = vec![0u8; size as usize];
            if getxattr(
                source.as_ptr(),
                key.as_ptr(),
                value.as_mut_ptr().cast(),
                value.len(),
                0,
                0x21,
            ) != size
            {
                return Err(AppError::new("conflict", "확장 속성 값이 바뀌었어요"));
            }
            // com.apple.macl만 Foundation safe replacement에 위임해. 읽기/예산/원본 안정성 검사는 유지해.
            if let Some(target) = target.as_ref().filter(|_| name != b"com.apple.macl") {
                if setxattr(
                    target.as_ptr(),
                    key.as_ptr(),
                    value.as_ptr().cast(),
                    value.len(),
                    0,
                    0,
                ) != 0
                {
                    return Err(AppError::io(std::io::Error::last_os_error()));
                }
                let mut verified = vec![0u8; value.len()];
                let verified_size = getxattr(
                    target.as_ptr(),
                    key.as_ptr(),
                    verified.as_mut_ptr().cast(),
                    verified.len(),
                    0,
                    0x21,
                );
                if verified_size != size || verified != value {
                    let read_errno = (verified_size < 0)
                        .then(|| std::io::Error::last_os_error().raw_os_error())
                        .flatten();
                    return Err(AppError::new(
                        "metadata",
                        format!(
                            "확장 속성 복사 검증에 실패했어요: {} (expectedBytes={size}, actualBytes={verified_size}, readErrno={read_errno:?})",
                            String::from_utf8_lossy(name)
                        ),
                    ));
                }
            }
            result.push((name.to_vec(), value));
        }
    }
    result.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(result)
}
#[cfg(not(target_os = "macos"))]
fn selected_metadata(_: &Path, _: Option<&Path>) -> Result<Vec<(Vec<u8>, Vec<u8>)>, AppError> {
    Err(AppError::new(
        "metadata",
        "이 OS의 파일 속성 보존은 아직 검증하지 않았어요",
    ))
}
// macOS SDK sys/fcntl.h: O_SEARCH=(O_EXEC|O_DIRECTORY), O_NOFOLLOW.
// O_RDONLY/O_EVTONLY의 부모 read-data 대신 같은 부모의 fsync용 FD만 얻어.
fn open_directory_for_sync(path: &Path, expected: (u64, u64)) -> Result<File, AppError> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(target_os = "macos")]
    options.custom_flags(0x40100100);
    #[cfg(target_os = "linux")]
    options.custom_flags(0x10000 | 0x20000); // O_DIRECTORY | O_NOFOLLOW
    let file = options.open(path).map_err(AppError::io)?;
    let metadata = file.metadata().map_err(AppError::io)?;
    if !metadata.is_dir() || (metadata.dev(), metadata.ino()) != expected
        || identity(path)? != expected
    {
        return Err(AppError::new("scope", "파일이 있는 폴더가 다른 것으로 바뀌었어요"));
    }
    Ok(file)
}
/// 시험이 고른 저장 단계에서만 실패를 흉내 내. 배포하는 앱에는 들어가지 않아.
#[cfg(test)]
fn injected(stage: &str) -> bool {
    std::env::var("NOTEWEAVE_FAIL_STAGE").as_deref() == Ok(stage)
}
#[cfg(not(test))]
const fn injected(_stage: &str) -> bool {
    false
}
fn open_regular(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(target_os = "macos")]
    options.custom_flags(0x100); // SDK O_NOFOLLOW: 마지막 symlink 교체를 따라 읽지 않아.
    #[cfg(target_os = "linux")]
    options.custom_flags(0x20000);
    options.open(path)
}
fn copy_synced(source: &Path, destination: &Path) -> Result<File, AppError> {
    let mut from = open_regular(source).map_err(AppError::io)?;
    let mut to = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(destination)
        .map_err(AppError::write_io)?;
    if let Err(e) = std::io::copy(&mut from, &mut to).and_then(|_| to.sync_all()) {
        // 중간까지만 쓴 사본은 복구에 못 써.
        remove_own_file(destination, &to);
        return Err(AppError::write_io(e));
    }
    Ok(to)
}

// 꺼진 실행이 남긴 사본만 치워. PID를 다른 프로그램이 쓰고 있으면 다음 시작으로 미뤄.
fn process_is_gone(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    i32::try_from(pid).is_ok_and(|pid| {
        pid > 0
            && unsafe { kill(pid, 0) } != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(3)
    })
}
fn numbers<const N: usize>(name: &str, radix: u32) -> Option<[u128; N]> {
    let parts = name
        .split('-')
        .map(|part| u128::from_str_radix(part, radix).ok())
        .collect::<Option<Vec<_>>>()?;
    parts.try_into().ok()
}
fn left_by_gone_process(pid: u128) -> bool {
    u32::try_from(pid).is_ok_and(process_is_gone)
}
fn entries(directory: &Path) -> Vec<(String, PathBuf, Metadata)> {
    let Ok(read) = fs::read_dir(directory) else { return vec![] };
    read.flatten()
        .filter_map(|e| {
            let metadata = fs::symlink_metadata(e.path()).ok()?;
            Some((e.file_name().into_string().ok()?, e.path(), metadata))
        })
        .collect()
}
fn remove_stale_file(path: &Path, metadata: &Metadata) {
    let old = metadata
        .modified()
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age > STALE_COPY_AGE);
    if metadata.is_file() && (metadata.len() == 0 || old) {
        let _ = fs::remove_file(path);
    }
}
fn clean_snapshot_directory(directory: &Path) {
    for (name, path, metadata) in entries(directory) {
        if [".stage", ".original", ".publish"].iter().any(|end| name.ends_with(end)) {
            remove_stale_file(&path, &metadata);
        }
    }
    // 남은 파일이 있으면 실패해서 폴더도 남아.
    let _ = fs::remove_dir(directory);
}
/// 꺼진 실행의 빈 폴더와 7일 넘은 실패 사본을 치워. 앱이 만드는 이름이 아니거나 symlink면 건드리지 않아.
pub(crate) fn clean_stale_copies(cache: PathBuf) {
    let clean = move || {
        if fs::canonicalize(&cache).ok().as_ref() != Some(&cache) {
            return;
        }
        for (name, path, metadata) in entries(&cache) {
            if metadata.is_dir() {
                if let Some([pid, _]) = name.strip_prefix("desktop-").and_then(|n| numbers(n, 10)) {
                    if !left_by_gone_process(pid) {
                        continue;
                    }
                    for (name, path, metadata) in entries(&path) {
                        if metadata.is_dir() && name.strip_prefix("snapshot-").and_then(|n| numbers::<1>(n, 10)).is_some() {
                            clean_snapshot_directory(&path);
                        } else if name.strip_prefix("untitled-").and_then(|n| n.split_once('.'))
                            .is_some_and(|(n, kind)| numbers::<1>(n, 10).is_some() && DOCUMENT_EXTENSIONS.contains(&kind))
                        {
                            remove_stale_file(&path, &metadata);
                        }
                    }
                    let _ = fs::remove_dir(&path);
                } else if let Some([pid, _]) = name.strip_prefix("target-").and_then(|n| numbers(n, 10)) {
                    if left_by_gone_process(pid) {
                        clean_snapshot_directory(&path);
                    }
                }
            } else if let Some([pid, _, _]) = name.strip_prefix("export-")
                .and_then(|n| n.strip_suffix(".stage").or_else(|| n.strip_suffix(".request.json")))
                .and_then(|n| numbers(n, 16))
            {
                if left_by_gone_process(pid) {
                    remove_stale_file(&path, &metadata);
                }
            }
        }
    };
    // 정리는 시작을 늦추지 않아. 스레드를 못 만들면 다음 시작에 해.
    let _ = std::thread::Builder::new().name("noteweave-clean-copies".into()).spawn(clean);
}

#[cfg(test)]
#[path = "files_tests.rs"]
mod tests;

#[cfg(all(test, target_os = "macos"))]
pub(crate) fn desktop_metadata_for_test(path: &Path) -> Vec<(Vec<u8>, Vec<u8>)> {
    selected_metadata(path, None).unwrap()
}
