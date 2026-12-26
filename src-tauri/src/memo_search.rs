//! 모든 메모의 제목과 본문 찾기. 파일을 조각으로 읽으면서 찾아서 큰 파일이나 긴 줄도 통째로 들고 있지 않아.
use crate::{
    files::AppError,
    memo_folder::{not_downloaded, open_plain, MemoFolderState},
};
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    io::Read,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
};
const CHUNK: usize = 64 * 1024;
const MAX_QUERY_UTF16: usize = 256;
const MAX_HITS: usize = 500;
const MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_ACTIVE: usize = 8;
const CONTEXT_BEFORE: u64 = 40;
const CONTEXT_AFTER: u64 = 120;
/// 일치 앞뒤 문맥을 담는 글자 수야. 가장 긴 검색어를 조합형으로 적은 길이보다 커.
const RECENT: usize = 2048;
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoHit {
    pub name: String,
    pub title_matched: bool,
    /// 첫 일치가 있는 줄 번호(1부터)야. 0이면 본문에는 없고 제목만 맞아.
    pub line: u64,
    /// 그 줄에서 일치가 시작하는 UTF-16 위치(0부터)야.
    pub column: u64,
    pub excerpt: String,
    /// excerpt 안의 UTF-16 위치야.
    pub match_from: u64,
    pub match_to: u64,
    /// 본문에서 일치한 횟수야.
    pub count: u64,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoSearchResult {
    pub hits: Vec<MemoHit>,
    /// 목록이나 결과 수 상한에 걸리지 않고 끝까지 봤어. 못 읽은 파일은 skippedFiles로 따로 알려.
    pub complete: bool,
    pub scanned_files: u64,
    pub skipped_files: u64,
}
fn err(kind: &str, text: &str) -> AppError {
    AppError::new(kind, text)
}

type Span = (u64, u64);
/// 글자를 소문자와 한글 완성형으로 바꿔 넘겨. 바꾼 글자마다 원문의 위치를 함께 알려.
#[derive(Default)]
pub(crate) struct Folder {
    pending: Option<(char, Span)>,
}
impl Folder {
    pub(crate) fn push(&mut self, c: char, span: Span, out: &mut impl FnMut(char, Span)) {
        if let Some((before, at)) = self.pending {
            if let Some(joined) = compose(before, c) {
                self.pending = Some((joined, (at.0, span.1)));
                return;
            }
            self.flush(out);
        }
        let code = c as u32;
        // 뒤에 중성이나 종성이 이어질 수 있는 글자만 잠깐 들고 있어.
        if (0x1100..0x1113).contains(&code) || ((0xAC00..0xD7A4).contains(&code) && (code - 0xAC00) % 28 == 0) {
            self.pending = Some((c, span));
        } else {
            lower(c, span, out);
        }
    }
    pub(crate) fn flush(&mut self, out: &mut impl FnMut(char, Span)) {
        if let Some((c, span)) = self.pending.take() {
            lower(c, span, out);
        }
    }
}
fn compose(a: char, b: char) -> Option<char> {
    let (a, b) = (a as u32, b as u32);
    if (0x1100..0x1113).contains(&a) && (0x1161..0x1176).contains(&b) {
        return char::from_u32(0xAC00 + ((a - 0x1100) * 21 + b - 0x1161) * 28);
    }
    if (0xAC00..0xD7A4).contains(&a) && (a - 0xAC00) % 28 == 0 && (0x11A8..0x11C3).contains(&b) {
        return char::from_u32(a + b - 0x11A7);
    }
    None
}
fn lower(c: char, span: Span, out: &mut impl FnMut(char, Span)) {
    if c.is_ascii() {
        out(c.to_ascii_lowercase(), span);
    } else if ('\u{2e80}'..'\u{a640}').contains(&c) || ('\u{ac00}'..'\u{d7a4}').contains(&c) {
        // 한글 음절과 한자는 대소문자가 없어.
        out(c, span);
    } else {
        c.to_lowercase().for_each(|c| out(c, span));
    }
}
pub(crate) fn fold(text: &str) -> Vec<char> {
    let (mut folder, mut out) = (Folder::default(), Vec::new());
    for c in text.chars() {
        folder.push(c, (0, 0), &mut |c, _| out.push(c));
    }
    folder.flush(&mut |c, _| out.push(c));
    out
}
/// 글자를 하나씩 받아 일치를 찾아. 지나간 글자를 다시 읽지 않아(KMP).
pub(crate) struct Matcher {
    needle: Vec<char>,
    back: Vec<usize>,
    at: usize,
}
impl Matcher {
    pub(crate) fn new(needle: Vec<char>) -> Self {
        let mut back = vec![0; needle.len()];
        let mut k = 0;
        for i in 1..needle.len() {
            while k > 0 && needle[i] != needle[k] {
                k = back[k - 1];
            }
            if needle[i] == needle[k] {
                k += 1;
            }
            back[i] = k;
        }
        Self { needle, back, at: 0 }
    }
    /// 이 글자로 일치가 끝나면 true야. 겹치는 일치는 한 번만 세.
    pub(crate) fn step(&mut self, c: char) -> bool {
        while self.at > 0 && self.needle[self.at] != c {
            self.at = self.back[self.at - 1];
        }
        if self.needle[self.at] == c {
            self.at += 1;
        }
        if self.at == self.needle.len() {
            self.at = 0;
            return true;
        }
        false
    }
}
/// UTF-8 조각을 글자 경계에 맞춰 넘겨. UTF-8이 아니면 거부해.
pub(crate) fn read_text(
    mut reader: impl Read,
    cancel: &AtomicBool,
    mut each: impl FnMut(&str),
) -> Result<(), AppError> {
    let mut buffer = vec![0; CHUNK];
    let mut kept = 0;
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(err("cancelled", "메모 찾기를 취소했어요"));
        }
        let n = match reader.read(&mut buffer[kept..]) {
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            n => n.map_err(AppError::io)?,
        };
        let end = kept + n;
        let valid = match std::str::from_utf8(&buffer[..end]) {
            Ok(text) => {
                each(text);
                end
            }
            Err(e) if e.error_len().is_none() && n > 0 => {
                each(std::str::from_utf8(&buffer[..e.valid_up_to()]).map_err(AppError::io)?);
                e.valid_up_to()
            }
            Err(_) => return Err(err("encoding", "UTF-8 문서가 아니에요")),
        };
        if n == 0 {
            return Ok(());
        }
        buffer.copy_within(valid..end, 0);
        kept = end - valid;
    }
}
#[derive(Default)]
struct Found {
    line: u64,
    column: u64,
    excerpt: String,
    match_from: u64,
    match_to: u64,
    count: u64,
}
struct Scan {
    matcher: Matcher,
    folder: Folder,
    // 최근 바꾼 글자들의 시작 위치야. 일치가 끝났을 때 시작한 자리를 알아내.
    starts: VecDeque<u64>,
    recent: VecDeque<(char, u64)>,
    line: u64,
    column: u64,
    after_cr: bool,
    first: Option<Span>,
    found: Found,
}
impl Scan {
    fn new(needle: Vec<char>) -> Self {
        Self {
            starts: VecDeque::with_capacity(needle.len()),
            matcher: Matcher::new(needle),
            folder: Folder::default(),
            recent: VecDeque::new(),
            line: 1,
            column: 0,
            after_cr: false,
            first: None,
            found: Found::default(),
        }
    }
    fn feed(&mut self, c: Option<char>) {
        let span = (self.column, self.column + c.map_or(0, |c| c.len_utf16() as u64));
        let Self { matcher, starts, folder, found, first, .. } = self;
        let mut out = |c: char, span: Span| {
            if starts.len() == matcher.needle.len() {
                starts.pop_front();
            }
            starts.push_back(span.0);
            if matcher.step(c) {
                found.count += 1;
                if found.count == 1 {
                    *first = Some((starts[0], span.1));
                }
            }
        };
        match c {
            Some(c) => folder.push(c, span, &mut out),
            None => folder.flush(&mut out),
        }
        // 들고 있던 조합형 글자와 새 글자가 한 번에 나오면 두 번 일치할 수도 있어.
        if self.found.line == 0 && self.first.is_some() {
            self.found.line = self.line;
        }
        self.column = span.1;
    }
    fn push(&mut self, c: char) {
        let newline = matches!(c, '\r' | '\n');
        if newline {
            if !(c == '\n' && self.after_cr) {
                self.end_line();
                self.line += 1;
            }
            self.after_cr = c == '\r';
            return;
        }
        self.after_cr = false;
        if self.line == 1 && self.column == 0 && c == '\u{feff}' {
            return;
        }
        // 문맥은 첫 일치까지만 필요해.
        if self.found.excerpt.is_empty() {
            if self.recent.len() == RECENT && self.first.is_none() {
                self.recent.pop_front();
            }
            self.recent.push_back((c, self.column));
        }
        self.feed(Some(c));
        if self.first.is_some_and(|m| self.column >= m.1 + CONTEXT_AFTER) {
            self.cut();
        }
    }
    fn end_line(&mut self) {
        self.feed(None);
        self.cut();
        self.matcher.at = 0;
        self.starts.clear();
        self.recent.clear();
        self.column = 0;
    }
    fn cut(&mut self) {
        let Some((from, to)) = self.first.take() else { return };
        let begin = from.saturating_sub(CONTEXT_BEFORE);
        let mut shown = self.recent.drain(..).filter(|(_, at)| *at >= begin && *at < to + CONTEXT_AFTER).peekable();
        let base = shown.peek().map_or(from, |(_, at)| *at);
        self.found.excerpt = shown.map(|(c, _)| if c.is_control() { ' ' } else { c }).collect();
        self.found.column = from;
        self.found.match_from = from - base;
        self.found.match_to = to - base;
    }
}
fn scan(reader: impl Read, needle: &[char], cancel: &AtomicBool) -> Result<Option<Found>, AppError> {
    let mut scan = Scan::new(needle.to_vec());
    read_text(reader, cancel, |text| text.chars().for_each(|c| scan.push(c)))?;
    scan.end_line();
    Ok((scan.found.count > 0).then_some(scan.found))
}
fn contains(text: &str, needle: &[char]) -> bool {
    let mut matcher = Matcher::new(needle.to_vec());
    fold(text).into_iter().any(|c| matcher.step(c))
}

type Key = (String, String);
#[derive(Default)]
struct Registry {
    active: HashMap<Key, Arc<AtomicBool>>,
    // 취소가 찾기보다 먼저 도착할 수 있어.
    early: VecDeque<Key>,
}
#[derive(Default)]
pub(crate) struct Searches(Mutex<Registry>);
struct Running<'a> {
    searches: &'a Searches,
    key: Key,
    cancel: Arc<AtomicBool>,
}
impl Drop for Running<'_> {
    fn drop(&mut self) {
        if let Ok(mut r) = self.searches.lock() {
            r.active.remove(&self.key);
        }
    }
}
impl Searches {
    fn lock(&self) -> Result<MutexGuard<'_, Registry>, AppError> {
        self.0.lock().map_err(|_| err("io", "메모 찾기 잠금이 손상됐어요"))
    }
    fn start(&self, key: Key) -> Result<Running<'_>, AppError> {
        if key.1.is_empty() || key.1.len() > 128 {
            return Err(err("protocol", "메모 찾기 요청 ID가 잘못됐어요"));
        }
        let mut r = self.lock()?;
        if let Some(n) = r.early.iter().position(|k| k == &key) {
            r.early.remove(n);
            return Err(err("cancelled", "메모 찾기를 취소했어요"));
        }
        if r.active.contains_key(&key) {
            return Err(err("protocol", "이미 찾고 있는 요청이에요"));
        }
        if r.active.len() >= MAX_ACTIVE {
            return Err(err("busy", "앞선 메모 찾기가 아직 끝나지 않았어요. 잠시 뒤 다시 찾아 주세요"));
        }
        let cancel = Arc::new(AtomicBool::new(false));
        r.active.insert(key.clone(), cancel.clone());
        Ok(Running { searches: self, key, cancel })
    }
    pub(crate) fn cancel(&self, window: &str, id: &str) -> Result<(), AppError> {
        let key = (window.to_owned(), id.to_owned());
        let mut r = self.lock()?;
        if let Some(flag) = r.active.get(&key) {
            flag.store(true, Ordering::Release);
        } else if id.len() <= 128 {
            if r.early.len() == 64 {
                r.early.pop_front();
            }
            r.early.push_back(key);
        }
        Ok(())
    }
    /// 창이 닫히거나 멈췄을 때야. 그 창의 찾기를 모두 멈춰서 다른 창이 자리를 기다리지 않게 해.
    pub(crate) fn cancel_window(&self, window: &str) -> Result<(), AppError> {
        let mut r = self.lock()?;
        r.active.iter().filter(|(key, _)| key.0 == window).for_each(|(_, flag)| flag.store(true, Ordering::Release));
        r.early.retain(|key| key.0 != window);
        Ok(())
    }
}
impl MemoFolderState {
    /// 최근에 고친 메모부터 찾아. 메모마다 첫 일치 하나와 일치 횟수를 돌려줘.
    pub fn search(&self, window: &str, id: &str, query: &str) -> Result<MemoSearchResult, AppError> {
        let running = self.searches().start((window.into(), id.into()))?;
        if query.trim().is_empty()
            || query.encode_utf16().count() > MAX_QUERY_UTF16
            || query.contains(['\r', '\n'])
        {
            return Err(err("format", "찾을 말은 한 줄로 256자까지 적어 주세요"));
        }
        let needle = fold(query);
        let listing = self.list()?;
        let mut out = MemoSearchResult {
            hits: vec![],
            complete: !listing.truncated,
            scanned_files: 0,
            skipped_files: 0,
        };
        for entry in listing.entries {
            if running.cancel.load(Ordering::Acquire) {
                return Err(err("cancelled", "메모 찾기를 취소했어요"));
            }
            if out.hits.len() >= MAX_HITS {
                out.complete = false;
                break;
            }
            let title = Path::new(&entry.name).file_stem().and_then(|s| s.to_str()).unwrap_or_default();
            let title_matched = contains(title, &needle);
            let found = match self.search_file(&entry.name, &needle, &running.cancel) {
                Ok(found) => {
                    out.scanned_files += 1;
                    found
                }
                Err(e) if e.kind == "cancelled" => return Err(e),
                Err(_) => {
                    out.skipped_files += 1;
                    None
                }
            };
            if found.is_some() || title_matched {
                let f = found.unwrap_or_default();
                out.hits.push(MemoHit {
                    name: entry.name,
                    title_matched,
                    line: f.line,
                    column: f.column,
                    excerpt: f.excerpt,
                    match_from: f.match_from,
                    match_to: f.match_to,
                    count: f.count,
                });
            }
        }
        Ok(out)
    }
    fn search_file(&self, name: &str, needle: &[char], cancel: &AtomicBool) -> Result<Option<Found>, AppError> {
        let path = self.resolve(name)?;
        let m = std::fs::symlink_metadata(&path).map_err(AppError::io)?;
        if not_downloaded(&m) || m.len() > MAX_FILE_BYTES {
            return Err(err("size", "내려받지 않았거나 너무 큰 파일이에요"));
        }
        scan(open_plain(&path)?.take(MAX_FILE_BYTES), needle, cancel)
    }
}
#[tauri::command(rename_all = "camelCase")]
pub async fn memo_search(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, MemoFolderState>,
    request_id: String,
    query: String,
) -> Result<MemoSearchResult, AppError> {
    let (s, label) = (state.inner().clone(), window.label().to_owned());
    tauri::async_runtime::spawn_blocking(move || s.search(&label, &request_id, &query))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub fn memo_search_cancel(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, MemoFolderState>,
    request_id: String,
) -> Result<(), AppError> {
    state.searches().cancel(window.label(), &request_id)
}
#[cfg(test)]
#[path = "memo_search_tests.rs"]
mod tests;
