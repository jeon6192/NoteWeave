//! 메모 옆 첨부 폴더(`<이름> 첨부 <16진수 6자리>`)의 이미지 읽기·붙여넣기와, 메모를 옮길 때 함께 갈 폴더 판정.
use crate::{
    desktop::DesktopState,
    files::AppError,
    memo_folder::{
        attachment_suffix, attachment_tail, component_valid, is_attachment_dir, kind_of, not_downloaded, open_plain, MemoFolderState,
    },
    memo_search::{read_text, Folder},
};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Mutex, MutexGuard},
};
const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_STEM_BYTES: usize = 200;
/// 첨부를 함께 옮길지 정하려고 읽는 메모 본문을 모두 합친 크기야. 읽는 동안 목록이 기다려서 상한을 둬.
const MAX_PLAN_BYTES: u64 = 32 * 1024 * 1024;
/// 이번 실행에서 메모마다 만든 첨부 폴더야. 붙여 넣고 아직 저장하지 않으면 본문에서 찾을 수 없어.
#[derive(Default)]
pub(crate) struct Remembered(Mutex<HashMap<PathBuf, String>>);
impl Remembered {
    /// 메모가 이 자리를 떠났어. 같은 이름의 새 메모가 옛 첨부 폴더를 쓰지 않게 해.
    pub(crate) fn forget(&self, memo: &Path) {
        if let Ok(mut dirs) = self.0.lock() {
            dirs.remove(memo);
        }
    }
    fn lock(&self) -> Result<MutexGuard<'_, HashMap<PathBuf, String>>, AppError> {
        self.0.lock().map_err(|_| err("io", "첨부 폴더 잠금이 손상됐어요"))
    }
}
fn err(kind: &str, text: &str) -> AppError {
    AppError::new(kind, text)
}

/// 퍼센트 인코딩을 풀면서 본문이 가리키는 첨부 폴더의 16진수 꼬리를 모아. 본문을 통째로 들고 있지 않아.
/// UTF-8이 아니면 주소를 놓칠 수 있어서 오류로 알려.
fn referenced_tails(reader: impl Read) -> Result<HashSet<String>, AppError> {
    let mut tails = HashSet::new();
    let mut recent = VecDeque::with_capacity(11);
    let mut see = |c: char| {
        if c == '/' && recent.len() == 10 {
            let marked = recent.iter().take(4).eq([' ', '첨', '부', ' '].iter());
            if marked && recent.iter().skip(4).all(char::is_ascii_hexdigit) {
                tails.insert(recent.iter().skip(4).collect::<String>());
            }
        }
        if recent.len() == 10 {
            recent.pop_front();
        }
        recent.push_back(c);
    };
    let mut folder = Folder::default();
    let (mut escape, mut text) = (Vec::with_capacity(3), Vec::new());
    read_text(reader, &AtomicBool::new(false), |part| {
        part.bytes().for_each(|b| unescape(b, &mut escape, &mut text));
        let mut rest = 0;
        for part in text.utf8_chunks() {
            for c in part.valid().chars() {
                folder.push(c, (0, 0), &mut |c, _| see(c));
            }
            let bad = part.invalid();
            // 조각 끝에서 잘린 글자는 다음 조각과 이어 읽어.
            if !bad.is_empty() && std::str::from_utf8(bad).is_err_and(|e| e.error_len().is_none()) {
                rest = bad.len();
            } else if !bad.is_empty() {
                folder.push('\u{fffd}', (0, 0), &mut |c, _| see(c));
            }
        }
        text.drain(..text.len() - rest);
    })?;
    Ok(tails)
}
fn unescape(b: u8, escape: &mut Vec<u8>, out: &mut Vec<u8>) {
    if !escape.is_empty() && !b.is_ascii_hexdigit() {
        out.append(escape);
    }
    if escape.is_empty() && b != b'%' {
        out.push(b);
        return;
    }
    escape.push(b);
    if escape.len() == 3 {
        let digit = |b: u8| (b as char).to_digit(16).unwrap_or(0) as u8;
        out.push(digit(escape[1]) * 16 + digit(escape[2]));
        escape.clear();
    }
}
fn decode_reference(reference: &str) -> Option<String> {
    let (mut escape, mut out) = (Vec::new(), Vec::new());
    for b in reference.bytes() {
        unescape(b, &mut escape, &mut out);
    }
    out.append(&mut escape);
    String::from_utf8(out).ok()
}
/// Markdown 주소 자리에 그대로 들어가게 공백·괄호·기호를 인코딩해. 한글 같은 글자는 원문에서 읽히게 그대로 둬.
pub(crate) fn encode_component(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_alphanumeric() || matches!(c, '-' | '.' | '_' | '~') {
            out.push(c);
        } else {
            c.encode_utf8(&mut [0; 4]).bytes().for_each(|b| out.push_str(&format!("%{b:02X}")));
        }
    }
    out
}

#[derive(Default)]
pub(crate) struct Plan {
    /// 이 메모만 써서 함께 옮길 폴더야.
    pub owned: Vec<String>,
    /// 이 메모가 쓰지만 남겨 둘 폴더야. unknown을 포함해.
    pub kept: Vec<String>,
    /// 다른 메모가 쓰는지 확인하지 못한 폴더야.
    pub unknown: Vec<String>,
}
impl MemoFolderState {
    /// 이 메모와 함께 옮길 첨부 폴더를 정해. 이 메모의 본문을 확인하지 못하면 `encoding`이나 `size` 오류야.
    pub(crate) fn attachment_plan(&self, memo: &Path) -> Result<Plan, AppError> {
        plan(memo, &*self.attachment_dirs().lock()?)
    }
}
/// 메모가 가리키는 첨부 폴더를 같은 폴더의 다른 메모와 견줘. 확인하지 못하면 남기는 쪽으로 정해.
fn plan(memo: &Path, remembered: &HashMap<PathBuf, String>) -> Result<Plan, AppError> {
    let parent = memo.parent().ok_or_else(|| err("scope", "메모의 폴더가 없어요"))?;
    let own = fs::symlink_metadata(memo).map_err(AppError::io)?;
    let mut dirs: HashMap<String, Vec<String>> = HashMap::new();
    let mut others = Vec::new();
    for item in fs::read_dir(parent).map_err(AppError::io)? {
        let item = item.map_err(AppError::io)?;
        let Some(name) = item.file_name().to_str().map(str::to_owned) else { continue };
        if !component_valid(&name) {
            continue;
        }
        let kind = item.file_type().map_err(AppError::io)?;
        if kind.is_dir() {
            if let Some(tail) = attachment_tail(&name) {
                dirs.entry(tail).or_default().push(name);
            }
        } else if kind.is_file() && kind_of(&name).is_some() {
            others.push(item.path());
        }
    }
    let mut out = Plan::default();
    if dirs.is_empty() {
        return Ok(out);
    }
    let mut left = MAX_PLAN_BYTES;
    let mut read = |path: &Path, m: &fs::Metadata| {
        left = left.checked_sub(m.len()).ok_or_else(|| err("size", "메모가 커서 첨부를 확인하지 않았어요"))?;
        referenced_tails(open_plain(path)?.take(m.len()))
    };
    let mine = read(memo, &own)?;
    dirs.retain(|tail, _| mine.contains(tail));
    // 다른 메모에 붙여 넣고 아직 저장하지 않은 첨부는 그 메모의 파일에서 찾을 수 없어.
    let pasted = remembered
        .iter()
        .filter(|(path, _)| path.as_path() != memo && path.parent() == Some(parent) && path.exists())
        .filter_map(|(_, dir)| attachment_tail(dir))
        .collect::<HashSet<_>>();
    // 꼬리가 같은 폴더가 둘이면 어느 쪽인지 가리지 못해.
    dirs.retain(|_, names| {
        let single = names.len() == 1;
        if !single {
            out.unknown.append(names);
        }
        single
    });
    let mut keep_shared = |dirs: &mut HashMap<String, Vec<String>>, used: &HashSet<String>| {
        dirs.retain(|tail, names| {
            let shared = used.contains(tail);
            if shared {
                out.kept.append(names);
            }
            !shared
        })
    };
    keep_shared(&mut dirs, &pasted);
    for other in others {
        if dirs.is_empty() {
            break;
        }
        let m = fs::symlink_metadata(&other).map_err(AppError::io);
        // 볼륨에 따라 같은 파일의 한글 이름이 다르게 적혀 나와서 이름으로 자기를 가리지 않아.
        if m.as_ref().is_ok_and(|m| (m.dev(), m.ino()) == (own.dev(), own.ino())) {
            continue;
        }
        // 옆 메모까지 내려받으며 기다리지는 않아.
        let used = m.and_then(|m| if not_downloaded(&m) { Err(err("io", "내려받지 않은 메모예요")) } else { read(&other, &m) });
        match used {
            Ok(used) => keep_shared(&mut dirs, &used),
            Err(_) => dirs.drain().for_each(|(_, mut names)| out.unknown.append(&mut names)),
        }
    }
    out.owned = dirs.into_values().flatten().collect();
    out.kept.extend(out.unknown.iter().cloned());
    out.owned.sort();
    out.kept.sort();
    Ok(out)
}

/// 확장자가 아니라 앞부분 bytes로 형식을 정해. SVG처럼 다른 자원을 부를 수 있는 형식은 받지 않아.
fn image_extension(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("png");
    }
    if b.starts_with(b"\xff\xd8\xff") {
        return Some("jpg");
    }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        return Some("gif");
    }
    if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        return Some("webp");
    }
    if b.starts_with(b"II*\0") || b.starts_with(b"MM\0*") {
        return Some("tiff");
    }
    if b.get(4..8) == Some(b"ftyp") {
        return match b.get(8..12)? {
            b"heic" | b"heix" | b"heim" | b"heis" | b"hevc" | b"hevx" | b"mif1" | b"msf1" => Some("heic"),
            b"avif" | b"avis" => Some("avif"),
            _ => None,
        };
    }
    None
}
fn decode_base64(text: &str) -> Option<Vec<u8>> {
    let body = text.trim_end_matches('=');
    if text.len() % 4 != 0 || text.len() - body.len() > 2 {
        return None;
    }
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    for group in body.as_bytes().chunks(4) {
        let mut bits = 0u32;
        for &b in group {
            let value = match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return None,
            };
            bits = bits << 6 | value as u32;
        }
        bits <<= 6 * (4 - group.len());
        out.extend_from_slice(&bits.to_be_bytes()[1..group.len()]);
    }
    Some(out)
}
fn real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}
/// 겹치지 않는 첨부 폴더를 새로 만들어.
fn create_attachment_dir(memo: &Path) -> Result<String, AppError> {
    let stem = memo.file_stem().and_then(|s| s.to_str()).ok_or_else(|| err("scope", "메모 이름이 없어요"))?;
    let mut end = stem.len().min(MAX_STEM_BYTES);
    while !stem.is_char_boundary(end) {
        end -= 1;
    }
    for _ in 0..16 {
        let name = format!("{}{}", stem[..end].trim_end(), attachment_suffix());
        match fs::DirBuilder::new().mode(0o755).create(memo.with_file_name(&name)) {
            Ok(()) => return Ok(name),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(AppError::write_io(e)),
        }
    }
    Err(err("io", "첨부 폴더 이름을 정하지 못했어요. 다시 시도해 주세요"))
}
/// `1.png`, `2.png`처럼 번호를 이어 붙여. 기존 파일은 덮지 않아.
fn write_numbered(dir: &Path, extension: &str, bytes: &[u8]) -> Result<String, AppError> {
    let mut number = 0u64;
    for item in fs::read_dir(dir).map_err(AppError::io)? {
        let name = item.map_err(AppError::io)?.file_name();
        let used = Path::new(&name).file_stem().and_then(|s| s.to_str()).and_then(|s| s.parse::<u32>().ok());
        number = number.max(used.unwrap_or(0) as u64);
    }
    for _ in 0..100 {
        number += 1;
        let name = format!("{number}.{extension}");
        let path = dir.join(&name);
        let mut file = match fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(AppError::write_io(e)),
        };
        if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
            let _ = fs::remove_file(&path);
            return Err(AppError::write_io(e));
        }
        return Ok(name);
    }
    Err(err("io", "첨부 파일 이름을 정하지 못했어요. 다시 시도해 주세요"))
}

impl MemoFolderState {
    /// 열린 문서가 메모 폴더 안의 메모인지 확인하고 그 폴더를 돌려줘.
    fn memo_parent<'a>(&self, document: &'a Path) -> Result<&'a Path, AppError> {
        let outside = || err("scope", "메모 폴더에 저장한 문서에서만 첨부를 쓸 수 있어요");
        let root = self.existing_root()?.ok_or_else(outside)?;
        let name = document.strip_prefix(&root).ok().and_then(Path::to_str).ok_or_else(outside)?;
        if self.resolve(name)? != document {
            return Err(outside());
        }
        document.parent().ok_or_else(outside)
    }
    /// 본문의 주소를 그 메모 옆 첨부 폴더 안의 실제 항목으로 바꿔. 다른 자리와 symlink는 모두 거부해.
    /// 가져온 페이지 문서처럼 폴더로 된 첨부도 있어서, 읽을 때는 `image`가 일반 파일인지 따로 봐.
    fn attachment(&self, document: &Path, reference: &str) -> Result<PathBuf, AppError> {
        let parent = self.memo_parent(document)?;
        let denied = || err("scope", "이 메모 옆 첨부 폴더 안의 파일만 볼 수 있어요");
        if reference.len() > 4096 {
            return Err(denied());
        }
        let decoded = decode_reference(reference).ok_or_else(denied)?;
        let (dir, file) = decoded
            .strip_prefix("./")
            .unwrap_or(&decoded)
            .split_once('/')
            .filter(|(dir, file)| component_valid(dir) && is_attachment_dir(dir) && component_valid(file))
            .ok_or_else(denied)?;
        let missing = |e: std::io::Error| {
            if e.kind() == std::io::ErrorKind::NotFound {
                err("missing", "첨부 파일이 없어요. 다른 프로그램이 옮기거나 지웠을 수 있어요")
            } else {
                AppError::io(e)
            }
        };
        let dir = parent.join(dir);
        if !fs::symlink_metadata(&dir).map_err(missing)?.is_dir() {
            return Err(denied());
        }
        let dir = fs::canonicalize(&dir).map_err(missing)?;
        let file = dir.join(file);
        let kind = fs::symlink_metadata(&file).map_err(missing)?.file_type();
        if !kind.is_file() && !kind.is_dir() {
            return Err(denied());
        }
        let file = fs::canonicalize(&file).map_err(missing)?;
        if dir.parent() != Some(parent) || file.parent() != Some(&dir) {
            return Err(denied());
        }
        Ok(file)
    }
    pub(crate) fn image(&self, document: &Path, reference: &str) -> Result<Vec<u8>, AppError> {
        let path = self.attachment(document, reference)?;
        let known = fs::symlink_metadata(&path).map_err(AppError::io)?;
        if !known.is_file() {
            return Err(err("format", "보여 줄 수 있는 이미지 형식이 아니에요"));
        }
        let file = open_plain(&path)?;
        let m = file.metadata().map_err(AppError::io)?;
        if (m.dev(), m.ino()) != (known.dev(), known.ino()) {
            return Err(err("conflict", "첨부 파일을 여는 사이 다른 파일로 바뀌었어요"));
        }
        let mut bytes = Vec::new();
        if m.len() <= MAX_IMAGE_BYTES {
            file.take(MAX_IMAGE_BYTES + 1).read_to_end(&mut bytes).map_err(AppError::io)?;
        }
        if m.len() > MAX_IMAGE_BYTES || bytes.len() as u64 > MAX_IMAGE_BYTES {
            return Err(err("size", "이미지는 32MiB까지 보여 줘요. Finder에서 열어 주세요"));
        }
        if image_extension(&bytes).is_none() {
            return Err(err("format", "보여 줄 수 있는 이미지 형식이 아니에요"));
        }
        Ok(bytes)
    }
    pub(crate) fn attach_image(&self, document: &Path, bytes: &[u8]) -> Result<String, AppError> {
        if bytes.len() as u64 > MAX_IMAGE_BYTES {
            return Err(err("size", "이미지는 32MiB까지 붙여 넣을 수 있어요"));
        }
        let extension = image_extension(bytes).ok_or_else(|| err("format", "붙여 넣을 수 있는 이미지 형식이 아니에요"))?;
        let _guard = self.guard()?;
        self.memo_parent(document)?;
        let mut remembered = self.attachment_dirs().lock()?;
        let known = remembered
            .get(document)
            .cloned()
            .or_else(|| plan(document, &remembered).ok().and_then(|p| p.owned.into_iter().next()))
            .filter(|dir| real_dir(&document.with_file_name(dir)));
        let created = known.is_none();
        let dir = match known {
            Some(dir) => dir,
            None => create_attachment_dir(document)?,
        };
        let path = document.with_file_name(&dir);
        let file = write_numbered(&path, extension, bytes).inspect_err(|_| {
            if created {
                let _ = fs::remove_dir(&path);
            }
        })?;
        let reference = format!("{}/{}", encode_component(&dir), encode_component(&file));
        remembered.insert(document.to_owned(), dir);
        Ok(reference)
    }
}
#[cfg(target_os = "macos")]
fn reveal(path: &Path) -> Result<(), AppError> {
    // 파일을 열지 않고 Finder에서 고른 채로 보여 줘. 경로는 절대 경로라 옵션으로 읽히지 않아.
    let status = std::process::Command::new("/usr/bin/open").arg("-R").arg(path).status().map_err(AppError::io)?;
    if !status.success() {
        return Err(err("io", "Finder에서 첨부 파일을 보여 주지 못했어요"));
    }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
fn reveal(_: &Path) -> Result<(), AppError> {
    Err(err("unsupported", "첨부 파일 위치 보기는 아직 macOS에서만 지원해요"))
}
#[derive(serde::Serialize)]
pub struct MemoAttached {
    reference: String,
}
/// 이미지 bytes를 그대로 돌려줘. 화면에서는 ArrayBuffer로 받아.
#[tauri::command(rename_all = "camelCase")]
pub async fn memo_image(
    state: tauri::State<'_, MemoFolderState>,
    desktop: tauri::State<'_, DesktopState>,
    document_id: String,
    reference: String,
) -> Result<tauri::ipc::Response, AppError> {
    let (s, d) = (state.inner().clone(), desktop.inner().clone());
    tauri::async_runtime::spawn_blocking(move || s.image(&d.selected_path(&document_id)?, &reference))
        .await
        .map_err(AppError::io)?
        .map(tauri::ipc::Response::new)
}
/// `data`는 이미지 bytes의 base64야. 명령 인자는 JSON만 받아서 숫자 배열보다 작은 형태로 보내.
#[tauri::command(rename_all = "camelCase")]
pub async fn memo_attach_image(
    state: tauri::State<'_, MemoFolderState>,
    desktop: tauri::State<'_, DesktopState>,
    document_id: String,
    data: String,
) -> Result<MemoAttached, AppError> {
    let (s, d) = (state.inner().clone(), desktop.inner().clone());
    tauri::async_runtime::spawn_blocking(move || {
        if data.len() as u64 > MAX_IMAGE_BYTES / 3 * 4 + 8 {
            return Err(err("size", "이미지는 32MiB까지 붙여 넣을 수 있어요"));
        }
        let bytes = decode_base64(&data).ok_or_else(|| err("protocol", "이미지 자료가 base64가 아니에요"))?;
        drop(data);
        let reference = s.attach_image(&d.selected_path(&document_id)?, &bytes)?;
        Ok(MemoAttached { reference })
    })
    .await
    .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn memo_reveal_attachment(
    state: tauri::State<'_, MemoFolderState>,
    desktop: tauri::State<'_, DesktopState>,
    document_id: String,
    reference: String,
) -> Result<(), AppError> {
    let (s, d) = (state.inner().clone(), desktop.inner().clone());
    tauri::async_runtime::spawn_blocking(move || reveal(&s.attachment(&d.selected_path(&document_id)?, &reference)?))
        .await
        .map_err(AppError::io)?
}
#[cfg(test)]
#[path = "memo_attachments_tests.rs"]
mod tests;
