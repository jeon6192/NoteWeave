//! 표시 설정 v1 전용 host. 본문/문서 경로를 저장하지 않고 고정 앱 설정 파일만 다뤄.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Seek, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
const MAX_BYTES: u64 = 64 * 1024;
const DATA: &str = "preferences.json";
const LOCK: &str = "preferences.lock";
/// 메모 자동 저장은 켰을 때만 이 파일로 남겨. 0.1.1은 preferences.json에 모르는 항목이 있으면 읽기를 거부해서 거기에 넣지 않아.
const AUTO_SAVE: &str = "memo-auto-save.json";
const AUTO_SAVE_ON: &[u8] = b"{\"memoAutoSave\":true}";
const AUTO_SAVE_REVISION: &str = "+memo-auto-save";
/// 편집 도우미도 같은 이유로 따로 둬. 처음 값과 같으면 파일을 만들지 않아.
const AIDS: &str = "editor-aids.json";
static TEMP_NEXT: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisplayPreferences {
    pub schema_version: u32,
    #[serde(default)]
    pub app_theme_id: AppTheme,
    #[serde(default)]
    pub editor_font: EditorFont,
    pub editor_font_size: u16,
    #[serde(default = "default_indent_size")]
    pub indent_size: u8,
    pub line_wrapping: bool,
    pub line_numbers: bool,
    pub reader_style: ReaderStyle,
    pub reader_font: ReaderFont,
    pub reader_font_size: u16,
    pub reader_line_height: f64,
    pub reader_width: u16,
    pub outline_visible: bool,
    #[serde(default)]
    pub memo_auto_save: bool,
    #[serde(default)]
    pub aids: EditorAids,
}
/// 편집 도우미의 켜고 끄는 항목이야. 없는 항목은 처음 값으로, 모르는 항목은 무시해서 버전이 달라도 읽혀.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct EditorAids {
    pub bracket_colors: bool,
    pub bracket_match: bool,
    pub indent_guides: bool,
    pub same_text: bool,
    pub folding: bool,
    pub sticky_lines: bool,
    pub hidden_chars: bool,
    pub trailing_space: bool,
    pub todo_marks: bool,
    pub color_swatches: bool,
    pub close_brackets: bool,
    pub problems: bool,
    pub problem_text: bool,
    pub csv_columns: bool,
    pub log_levels: bool,
    pub mask_env: bool,
}
impl Default for EditorAids {
    fn default() -> Self {
        Self {
            bracket_colors: true,
            bracket_match: true,
            indent_guides: true,
            same_text: true,
            folding: true,
            sticky_lines: false,
            hidden_chars: true,
            trailing_space: false,
            todo_marks: true,
            color_swatches: true,
            close_brackets: false,
            problems: true,
            problem_text: true,
            csv_columns: true,
            log_levels: true,
            mask_env: false,
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum AppTheme {
    #[default]
    Noteweave,
    OneDark,
    Dracula,
    Monokai,
    RosePineDawn,
    RosePine,
    TokyoStorm,
    Nord,
    TokyoNight,
    CatppuccinMocha,
    CatppuccinLatte,
    DarkPlus,
    GithubDark,
    GithubLight,
    SolarizedDark,
    SolarizedLight,
    GruvboxDark,
    GruvboxLight,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ReaderStyle {
    Paper,
    Night,
    Sepia,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum EditorFont {
    #[default]
    Monospace,
    #[serde(untagged)]
    Family(String),
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ReaderFont {
    System,
    Serif,
    /// 사용자가 고른 설치 글꼴 family 이름. CSS에 넣기 전에 형식만 검증해.
    #[serde(untagged)]
    Family(String),
}
/// 글꼴 family 이름으로 쓸 수 있는지 확인해. CSS 문자열을 깨는 문자는 받지 않아.
pub fn font_family_valid(name: &str) -> bool {
    let n = name.chars().count();
    (1..=128).contains(&n)
        && name.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}') == name
        && !name.starts_with('.')
        && !name.chars().any(|c| c.is_control() || matches!(c, '"' | '\\' | ';' | '{' | '}' | '<' | '>'))
}
const fn default_indent_size() -> u8 {
    4
}
impl Default for DisplayPreferences {
    fn default() -> Self {
        Self {
            schema_version: 1,
            app_theme_id: AppTheme::Noteweave,
            editor_font: EditorFont::Monospace,
            editor_font_size: 14,
            indent_size: default_indent_size(),
            line_wrapping: false,
            line_numbers: true,
            reader_style: ReaderStyle::Paper,
            reader_font: ReaderFont::System,
            reader_font_size: 16,
            reader_line_height: 1.7,
            reader_width: 800,
            outline_visible: false,
            memo_auto_save: false,
            aids: EditorAids::default(),
        }
    }
}
impl DisplayPreferences {
    fn validate(&self) -> Result<(), PreferencesError> {
        if self.schema_version != 1 {
            return Err(PreferencesError::new(
                "schema",
                "지원하지 않는 표시 설정 schemaVersion이에요",
            ));
        }
        if !(12..=28).contains(&self.editor_font_size)
            || !matches!(self.indent_size, 2 | 4)
            || !(12..=28).contains(&self.reader_font_size)
            || !(480..=1040).contains(&self.reader_width)
            || !self.reader_line_height.is_finite()
            || !(1.3..=2.2).contains(&self.reader_line_height)
            || matches!(&self.editor_font, EditorFont::Family(name) if !font_family_valid(name))
            || matches!(&self.reader_font, ReaderFont::Family(name) if !font_family_valid(name))
        {
            return Err(PreferencesError::new(
                "validation",
                "표시 설정 값이 허용 범위를 벗어났어요",
            ));
        }
        Ok(())
    }
}
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreferencesSnapshot {
    pub revision: String,
    pub preferences: DisplayPreferences,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreferencesReset {
    pub loaded: PreferencesSnapshot,
    pub preserved_path: Option<String>,
}
#[derive(Debug, Clone, Serialize)]
pub struct PreferencesError {
    pub kind: String,
    pub message: String,
}
impl PreferencesError {
    fn new(kind: &str, message: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            message: message.into(),
        }
    }
    fn io(error: impl std::fmt::Display) -> Self {
        Self::new("io", format!("표시 설정 I/O 실패: {error}"))
    }
}
impl std::fmt::Display for PreferencesError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}
impl std::error::Error for PreferencesError {}
struct Core {
    config: PathBuf,
    serial: Mutex<()>,
    #[cfg(test)]
    before_rename: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}
#[derive(Clone)]
pub struct PreferencesState {
    core: Arc<Core>,
}
struct Directory {
    path: PathBuf,
    identity: (u64, u64),
}
struct LockedDirectory {
    directory: Directory,
    file: File,
}
struct Stored {
    snapshot: PreferencesSnapshot,
    readonly: bool,
}
fn identity(metadata: &Metadata) -> (u64, u64) {
    (metadata.dev(), metadata.ino())
}
fn stamp(metadata: &Metadata) -> (u64, u64, u64, i64, i64, i64, i64) {
    (
        metadata.dev(),
        metadata.ino(),
        metadata.len(),
        metadata.mtime(),
        metadata.mtime_nsec(),
        metadata.ctime(),
        metadata.ctime_nsec(),
    )
}
fn regular(metadata: &Metadata) -> Result<(), PreferencesError> {
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(PreferencesError::new(
            "scope",
            "설정과 잠금은 symlink/hardlink 없는 일반 파일이어야 해요",
        ));
    }
    Ok(())
}
fn nofollow(options: &mut OpenOptions) {
    #[cfg(target_os = "macos")]
    options.custom_flags(0x100); // SDK O_NOFOLLOW
    #[cfg(target_os = "linux")]
    options.custom_flags(0x20000);
}
impl PreferencesState {
    // 생성 실패로 기본 편집을 막지 않아. 권한/형식/경로 오류는 load/save에서 명시 반환해.
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            core: Arc::new(Core {
                config: config_dir,
                serial: Mutex::new(()),
                #[cfg(test)]
                before_rename: Mutex::new(None),
            }),
        }
    }
    fn directory(&self, create: bool) -> Result<Option<Directory>, PreferencesError> {
        if !self.core.config.is_absolute() {
            return Err(PreferencesError::new(
                "scope",
                "앱의 절대 설정 경로가 필요해요",
            ));
        }
        match fs::symlink_metadata(&self.core.config) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !create => return Ok(None),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(&self.core.config)
                    .map_err(PreferencesError::io)?;
            }
            Err(e) => return Err(PreferencesError::io(e)),
            Ok(m) if !m.is_dir() || m.file_type().is_symlink() => {
                return Err(PreferencesError::new(
                    "scope",
                    "설정 디렉터리 symlink/일반 파일은 허용하지 않아요",
                ))
            }
            Ok(_) => {}
        }
        let path = fs::canonicalize(&self.core.config).map_err(PreferencesError::io)?;
        let m = fs::symlink_metadata(&self.core.config).map_err(PreferencesError::io)?;
        if !m.is_dir() || m.file_type().is_symlink() {
            return Err(PreferencesError::new("scope", "설정 디렉터리가 교체됐어요"));
        }
        Ok(Some(Directory {
            path,
            identity: identity(&m),
        }))
    }
    fn check_directory(&self, directory: &Directory) -> Result<(), PreferencesError> {
        let m = fs::symlink_metadata(&self.core.config).map_err(PreferencesError::io)?;
        if !m.is_dir()
            || m.file_type().is_symlink()
            || identity(&m) != directory.identity
            || fs::canonicalize(&self.core.config).map_err(PreferencesError::io)? != directory.path
        {
            return Err(PreferencesError::new(
                "scope",
                "표시 설정 디렉터리가 교체됐어요",
            ));
        }
        Ok(())
    }
    fn lock_directory(&self, directory: Directory) -> Result<LockedDirectory, PreferencesError> {
        self.check_directory(&directory)?;
        let path = directory.path.join(LOCK);
        match fs::symlink_metadata(&path) {
            Ok(m) => regular(&m)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(PreferencesError::io(e)),
        }
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).mode(0o600);
        nofollow(&mut options);
        let file = options.open(&path).map_err(PreferencesError::io)?;
        regular(&file.metadata().map_err(PreferencesError::io)?)?;
        file.lock().map_err(PreferencesError::io)?;
        let locked = LockedDirectory { directory, file };
        self.check_lock(&locked)?;
        Ok(locked)
    }
    fn check_lock(&self, locked: &LockedDirectory) -> Result<(), PreferencesError> {
        self.check_directory(&locked.directory)?;
        let m =
            fs::symlink_metadata(locked.directory.path.join(LOCK)).map_err(PreferencesError::io)?;
        regular(&m)?;
        if identity(&m) != identity(&locked.file.metadata().map_err(PreferencesError::io)?) {
            return Err(PreferencesError::new("scope", "잠금 파일이 교체됐어요"));
        }
        Ok(())
    }
    fn read(&self, locked: &LockedDirectory) -> Result<Stored, PreferencesError> {
        let mut stored = self.read_display(locked)?;
        stored.snapshot.preferences.memo_auto_save = Self::auto_save_on(locked);
        if stored.snapshot.preferences.memo_auto_save {
            stored.snapshot.revision.push_str(AUTO_SAVE_REVISION);
        }
        let aids = Self::extra(locked, AIDS);
        stored.snapshot.preferences.aids =
            aids.as_deref().and_then(|bytes| serde_json::from_slice(bytes).ok()).unwrap_or_default();
        if let Some(bytes) = aids {
            stored.snapshot.revision.push_str(&format!("+aids:{:x}", Sha256::digest(&bytes)));
        }
        Ok(stored)
    }
    /// 읽지 못하거나 내용이 다르면 꺼진 것으로 봐. 잘못 켜져서 원본을 덮는 쪽보다 안전해.
    fn auto_save_on(locked: &LockedDirectory) -> bool {
        Self::extra(locked, AUTO_SAVE).as_deref() == Some(AUTO_SAVE_ON)
    }
    fn extra(locked: &LockedDirectory, name: &str) -> Option<Vec<u8>> {
        let path = locked.directory.path.join(name);
        let mut options = OpenOptions::new();
        options.read(true);
        nofollow(&mut options);
        let mut bytes = Vec::new();
        (fs::symlink_metadata(&path).is_ok_and(|m| regular(&m).is_ok())
            && options.open(&path).and_then(|f| f.take(MAX_BYTES).read_to_end(&mut bytes)).is_ok())
        .then_some(bytes)
    }
    /// 내용이 None이면 처음 값이라는 뜻이라 파일을 지워.
    fn write_extra(&self, locked: &LockedDirectory, name: &str, content: Option<&[u8]>) -> Result<(), PreferencesError> {
        let path = locked.directory.path.join(name);
        let Some(content) = content else {
            return match fs::remove_file(&path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(PreferencesError::io(e)),
                _ => Ok(()),
            };
        };
        let temp = locked.directory.path.join(format!(
            ".{name}-{}-{}.tmp",
            std::process::id(),
            TEMP_NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true).mode(0o600);
        nofollow(&mut options);
        let result = options
            .open(&temp)
            .and_then(|mut f| f.write_all(content).and_then(|_| f.sync_all()))
            .and_then(|_| fs::rename(&temp, &path));
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result.map_err(PreferencesError::io)
    }
    fn read_display(&self, locked: &LockedDirectory) -> Result<Stored, PreferencesError> {
        self.check_lock(locked)?;
        let path = locked.directory.path.join(DATA);
        let before = match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Stored {
                    snapshot: Self::absent(),
                    readonly: false,
                })
            }
            Err(e) => return Err(PreferencesError::io(e)),
            Ok(m) => m,
        };
        regular(&before)?;
        if before.len() > MAX_BYTES {
            return Err(PreferencesError::new(
                "size",
                "표시 설정 파일은 64KiB까지만 읽어요",
            ));
        }
        let mut options = OpenOptions::new();
        options.read(true);
        nofollow(&mut options);
        let mut file = options.open(&path).map_err(PreferencesError::io)?;
        if stamp(&file.metadata().map_err(PreferencesError::io)?) != stamp(&before) {
            return Err(PreferencesError::new(
                "conflict",
                "설정을 읽는 중 파일이 바뀌었어요",
            ));
        }
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take(MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(PreferencesError::io)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(PreferencesError::new(
                "size",
                "표시 설정 파일은 64KiB까지만 읽어요",
            ));
        }
        let after = fs::symlink_metadata(&path).map_err(PreferencesError::io)?;
        regular(&after)?;
        if stamp(&file.metadata().map_err(PreferencesError::io)?) != stamp(&before)
            || stamp(&after) != stamp(&before)
        {
            return Err(PreferencesError::new(
                "conflict",
                "읽는 동안 설정 파일이 바뀌었어요",
            ));
        }
        self.check_lock(locked)?;
        let preferences: DisplayPreferences = serde_json::from_slice(&bytes).map_err(|_| {
            PreferencesError::new(
                "format",
                "표시 설정 JSON/필드/enum 형식이 잘못됐어요; 원본을 유지했어요",
            )
        })?;
        preferences.validate()?;
        Ok(Stored {
            snapshot: PreferencesSnapshot {
                revision: format!("sha256:{:x}", Sha256::digest(&bytes)),
                preferences,
            },
            readonly: after.permissions().readonly(),
        })
    }
    fn absent() -> PreferencesSnapshot {
        PreferencesSnapshot {
            revision: "absent".into(),
            preferences: DisplayPreferences::default(),
        }
    }
    pub fn load(&self) -> Result<PreferencesSnapshot, PreferencesError> {
        let _serial = self
            .core
            .serial
            .lock()
            .map_err(|_| PreferencesError::new("io", "설정 잠금이 손상됐어요"))?;
        let Some(directory) = self.directory(false)? else {
            return Ok(Self::absent());
        };
        let locked = self.lock_directory(directory)?;
        Ok(self.read(&locked)?.snapshot)
    }
    /// 읽을 수 없는 설정 파일을 다른 이름으로 남겨 두고 기본값으로 돌려. 읽을 수 있는 파일은 건드리지 않아.
    pub fn reset(&self) -> Result<PreferencesReset, PreferencesError> {
        let _serial = self
            .core
            .serial
            .lock()
            .map_err(|_| PreferencesError::new("io", "설정 잠금이 손상됐어요"))?;
        let locked = self.lock_directory(
            self.directory(true)?
                .ok_or_else(|| PreferencesError::new("io", "설정 디렉터리가 없어요"))?,
        )?;
        match self.read(&locked) {
            Ok(stored) => {
                return Ok(PreferencesReset {
                    loaded: stored.snapshot,
                    preserved_path: None,
                })
            }
            Err(e) if matches!(e.kind.as_str(), "format" | "schema" | "validation" | "size") => {}
            Err(e) => return Err(e),
        }
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(PreferencesError::io)?
            .as_nanos();
        let kept = locked
            .directory
            .path
            .join(format!("preferences-{nonce}.preserved.json"));
        if fs::symlink_metadata(&kept).is_ok() {
            return Err(PreferencesError::new("io", "보존할 이름이 이미 있어요. 다시 시도해 주세요"));
        }
        fs::rename(locked.directory.path.join(DATA), &kept).map_err(PreferencesError::io)?;
        File::open(&locked.directory.path)
            .and_then(|f| f.sync_all())
            .map_err(PreferencesError::io)?;
        Ok(PreferencesReset {
            loaded: self.read(&locked)?.snapshot,
            preserved_path: Some(kept.to_string_lossy().into()),
        })
    }
    pub fn save(
        &self,
        expected_revision: &str,
        preferences: DisplayPreferences,
    ) -> Result<PreferencesSnapshot, PreferencesError> {
        preferences.validate()?;
        let mut display = serde_json::to_value(&preferences).map_err(PreferencesError::io)?;
        if let Some(fields) = display.as_object_mut() {
            fields.remove("memoAutoSave");
            fields.remove("aids");
        }
        let bytes = serde_json::to_vec_pretty(&display).map_err(PreferencesError::io)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(PreferencesError::new("size", "표시 설정이 64KiB를 초과해요"));
        }
        let _serial = self
            .core
            .serial
            .lock()
            .map_err(|_| PreferencesError::new("io", "설정 잠금이 손상됐어요"))?;
        let locked = self.lock_directory(
            self.directory(true)?
                .ok_or_else(|| PreferencesError::new("io", "설정 디렉터리가 없어요"))?,
        )?;
        let current = self.read(&locked)?;
        if current.snapshot.revision != expected_revision {
            return Err(PreferencesError::new(
                "stale",
                "다른 앱이 표시 설정을 바꿨어요; 다시 불러온 뒤 적용해 주세요",
            ));
        }
        if current.readonly {
            return Err(PreferencesError::new(
                "io",
                "표시 설정 파일이 읽기 전용이에요; 원본을 유지했어요",
            ));
        }
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(PreferencesError::io)?
            .as_nanos();
        let temp = locked.directory.path.join(format!(
            ".preferences-{}-{nonce}-{}.tmp",
            std::process::id(),
            TEMP_NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true).mode(0o600);
        nofollow(&mut options);
        let mut file = options.open(&temp).map_err(PreferencesError::io)?;
        let temp_identity = identity(&file.metadata().map_err(PreferencesError::io)?);
        let mut renamed = false;
        let result = (|| {
            file.write_all(&bytes)
                .and_then(|_| file.sync_all())
                .map_err(PreferencesError::io)?;
            self.check_lock(&locked)?;
            let latest = self.read(&locked)?;
            if latest.snapshot.revision != expected_revision {
                return Err(PreferencesError::new(
                    "stale",
                    "저장 직전에 설정이 바뀌었어요",
                ));
            }
            if latest.readonly {
                return Err(PreferencesError::new("io", "설정이 읽기 전용으로 바뀌었어요"));
            }
            let m = fs::symlink_metadata(&temp).map_err(PreferencesError::io)?;
            regular(&m)?;
            if identity(&m) != temp_identity || m.len() != bytes.len() as u64 {
                return Err(PreferencesError::new("scope", "설정 임시 파일이 교체됐어요"));
            }
            let mut verify = Vec::new();
            file.rewind().map_err(PreferencesError::io)?;
            Read::by_ref(&mut file)
                .take(MAX_BYTES + 1)
                .read_to_end(&mut verify)
                .map_err(PreferencesError::io)?;
            if verify != bytes {
                return Err(PreferencesError::new(
                    "conflict",
                    "임시로 저장한 설정이 달라요",
                ));
            }
            #[cfg(test)]
            if let Some(hook) = self.core.before_rename.lock().unwrap().take() {
                hook();
            }
            if latest.snapshot.preferences.memo_auto_save != preferences.memo_auto_save {
                self.write_extra(&locked, AUTO_SAVE, preferences.memo_auto_save.then_some(AUTO_SAVE_ON))?;
            }
            if latest.snapshot.preferences.aids != preferences.aids {
                let bytes = serde_json::to_vec_pretty(&preferences.aids).map_err(PreferencesError::io)?;
                self.write_extra(&locked, AIDS, (preferences.aids != EditorAids::default()).then_some(bytes.as_slice()))?;
            }
            fs::rename(&temp, locked.directory.path.join(DATA)).map_err(PreferencesError::io)?;
            renamed = true;
            File::open(&locked.directory.path).and_then(|f| f.sync_all()).map_err(|e| PreferencesError::new("io", format!("설정을 저장한 뒤 확인하지 못했어요. 다시 불러와 주세요: {e}")))?;
            self.check_lock(&locked)?;
            let final_state = self.read(&locked)?.snapshot;
            if final_state.preferences != preferences
                || final_state.revision.split('+').next() != Some(&format!("sha256:{:x}", Sha256::digest(&bytes)))
            {
                return Err(PreferencesError::new(
                    "conflict",
                    "교체 뒤 설정이 달라졌어요; 다시 불러와 주세요",
                ));
            }
            Ok(final_state)
        })();
        if result.is_err() && !renamed {
            if fs::symlink_metadata(&temp)
                .ok()
                .is_some_and(|m| identity(&m) == temp_identity && !m.file_type().is_symlink())
            {
                if let Err(e) = fs::remove_file(&temp) {
                    return Err(PreferencesError::new("io",format!("설정 저장/임시 파일 정리에 실패했어요; 원본은 유지하고 임시 설정을 남겼어요: {e}")));
                }
            }
        }
        result
    }
}
// 파일 lock의 수명은 함수 전체야. File drop이 오류 경로에서도 OS 잠금을 해제해.
#[tauri::command(rename_all = "camelCase")]
pub async fn preferences_load(
    state: tauri::State<'_, PreferencesState>,
) -> Result<PreferencesSnapshot, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.load())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
#[tauri::command(rename_all = "camelCase")]
pub async fn preferences_save(
    state: tauri::State<'_, PreferencesState>,
    expected_revision: String,
    preferences: DisplayPreferences,
) -> Result<PreferencesSnapshot, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.save(&expected_revision, preferences))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
#[tauri::command(rename_all = "camelCase")]
pub async fn preferences_reset(
    state: tauri::State<'_, PreferencesState>,
) -> Result<PreferencesReset, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.reset())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
#[cfg(test)]
#[path = "preferences_tests.rs"]
mod tests;
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FontFamily {
    pub family: String,
    pub label: String,
}
const MAX_FONT_FAMILIES: usize = 2000;
/// 설치된 글꼴 family 목록. 읽기 서체 선택지로만 써.
#[tauri::command]
pub async fn display_font_families() -> Result<Vec<FontFamily>, String> {
    tauri::async_runtime::spawn_blocking(font_families)
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
fn font_families() -> Result<Vec<FontFamily>, String> {
    unsafe extern "C" {
        fn nw_macos_font_families_json() -> *mut std::ffi::c_char;
        fn free(p: *mut std::ffi::c_void);
    }
    let raw = unsafe { nw_macos_font_families_json() };
    if raw.is_null() {
        return Err("글꼴 목록을 읽지 못했어요".into());
    }
    let text = unsafe { std::ffi::CStr::from_ptr(raw) }.to_string_lossy().into_owned();
    unsafe { free(raw.cast()) };
    let pairs: Vec<(String, String)> = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut out: Vec<FontFamily> = pairs
        .into_iter()
        .filter(|(family, _)| font_family_valid(family))
        .map(|(family, label)| {
            let label = if label.trim().is_empty() { family.clone() } else { label };
            FontFamily { family, label }
        })
        .collect();
    out.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    out.dedup_by(|a, b| a.family == b.family);
    out.truncate(MAX_FONT_FAMILIES);
    Ok(out)
}
#[cfg(not(target_os = "macos"))]
fn font_families() -> Result<Vec<FontFamily>, String> {
    Ok(vec![])
}
