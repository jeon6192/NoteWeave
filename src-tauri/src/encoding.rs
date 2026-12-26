//! 파일의 글자 인코딩이야. UTF-8이 아니면 CP949(한국어 Windows)로 빠짐없이 읽히는지만 보고, 대체 문자로 바꾸지 않아.
use crate::files::AppError;
use encoding_rs::{Decoder, DecoderResult, EncoderResult, EUC_KR};
use std::io::{Read, Seek, SeekFrom};

const CHUNK: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Encoding {
    Utf8,
    Cp949,
}
impl Encoding {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Utf8 => "utf-8",
            Self::Cp949 => "cp949",
        }
    }
}
fn unreadable(message: &str) -> AppError {
    AppError::new("encoding", message)
}
/// UTF-8 검사만 해. 경계에서 잘린 글자는 다음 조각과 이어서 봐.
#[derive(Default)]
pub(crate) struct Utf8Check {
    carry: Vec<u8>,
    pub(crate) invalid: bool,
    pub(crate) wide: bool,
}
impl Utf8Check {
    pub(crate) fn push(&mut self, bytes: &[u8], eof: bool) {
        if self.invalid {
            return;
        }
        self.wide |= !bytes.is_ascii();
        let mut bytes = bytes;
        // 이어 붙일 글자는 길어야 4바이트라서 본문 전체를 복사하지 않아.
        while !self.carry.is_empty() && !bytes.is_empty() {
            self.carry.push(bytes[0]);
            bytes = &bytes[1..];
            match std::str::from_utf8(&self.carry) {
                Ok(_) => self.carry.clear(),
                Err(e) if e.error_len().is_some() => {
                    self.invalid = true;
                    return;
                }
                Err(_) => {}
            }
        }
        if let Err(e) = std::str::from_utf8(bytes) {
            if e.error_len().is_some() {
                self.invalid = true;
            } else {
                self.carry.extend_from_slice(&bytes[e.valid_up_to()..]);
            }
        }
        self.invalid |= eof && !self.carry.is_empty();
    }
}
pub(crate) struct Cp949Reader(Decoder);
impl Cp949Reader {
    pub(crate) fn new() -> Self {
        Self(EUC_KR.new_decoder_without_bom_handling())
    }
    pub(crate) fn push(&mut self, bytes: &[u8], eof: bool) -> Result<String, AppError> {
        let size = self
            .0
            .max_utf8_buffer_length_without_replacement(bytes.len())
            .ok_or_else(|| unreadable("파일이 너무 커서 읽을 수 없어요"))?;
        let mut text = String::with_capacity(size);
        match self.0.decode_to_string_without_replacement(bytes, &mut text, eof) {
            (DecoderResult::InputEmpty, _) if !text.contains('\0') => Ok(text),
            _ => Err(unreadable("UTF-8이나 CP949로 읽을 수 없는 파일이에요. 원본은 바꾸지 않았어요")),
        }
    }
}
/// UTF-8이 아닌 파일을 처음부터 다시 읽어서 CP949로 빠짐없이 읽히는지 확인해. 읽던 자리는 맨 앞으로 돌아가.
pub(crate) fn require_cp949(file: &mut (impl Read + Seek)) -> Result<(), AppError> {
    file.seek(SeekFrom::Start(0)).map_err(AppError::io)?;
    let (mut buffer, mut reader, mut first) = (vec![0; CHUNK], Cp949Reader::new(), true);
    loop {
        let n = file.read(&mut buffer).map_err(AppError::io)?;
        if first && (buffer[..n].starts_with(b"\xff\xfe") || buffer[..n].starts_with(b"\xfe\xff")) {
            return Err(unreadable("UTF-16 파일은 아직 열 수 없어요. 다른 프로그램에서 UTF-8로 저장한 뒤 열어 주세요"));
        }
        if first && buffer[..n].starts_with(b"\xef\xbb\xbf") {
            return Err(unreadable("UTF-8 표시가 있는데 중간에 깨진 글자가 있어서 열지 않았어요. 원본은 바꾸지 않았어요"));
        }
        first = false;
        reader.push(&buffer[..n], n == 0)?;
        if n == 0 {
            break;
        }
    }
    file.seek(SeekFrom::Start(0)).map_err(AppError::io)?;
    Ok(())
}
pub(crate) fn detect(file: &mut (impl Read + Seek)) -> Result<Encoding, AppError> {
    let (mut buffer, mut check) = (vec![0; CHUNK], Utf8Check::default());
    file.seek(SeekFrom::Start(0)).map_err(AppError::io)?;
    loop {
        let n = file.read(&mut buffer).map_err(AppError::io)?;
        check.push(&buffer[..n], n == 0);
        if n == 0 || check.invalid {
            break;
        }
    }
    if check.invalid {
        require_cp949(file)?;
        return Ok(Encoding::Cp949);
    }
    file.seek(SeekFrom::Start(0)).map_err(AppError::io)?;
    Ok(Encoding::Utf8)
}
/// 담을 수 없는 글자가 있으면 바꿔 적지 않고 그 글자를 알려.
pub(crate) fn to_cp949(text: &str) -> Result<Vec<u8>, AppError> {
    let mut encoder = EUC_KR.new_encoder();
    let size = encoder
        .max_buffer_length_from_utf8_without_replacement(text.len())
        .ok_or_else(|| unreadable("저장할 내용이 너무 커요"))?;
    let mut bytes = Vec::with_capacity(size);
    match encoder.encode_from_utf8_to_vec_without_replacement(text, &mut bytes, true) {
        (EncoderResult::InputEmpty, _) => Ok(bytes),
        (EncoderResult::Unmappable(c), _) => Err(unreadable(&format!(
            "이 파일은 CP949라서 ‘{c}’ 글자를 담을 수 없어요. ‘다른 이름으로 저장’을 쓰면 UTF-8로 저장돼요"
        ))),
        (EncoderResult::OutputFull, _) => Err(unreadable("저장할 내용을 CP949로 바꾸지 못했어요")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 읽힌 글자를 다시 쓰면 원래 바이트와 같아야 해. 두 바이트 조합을 모두 확인해.
    #[test]
    fn cp949_reads_and_writes_back_the_same_bytes() {
        let mut read = 0;
        for lead in 0u8..=255 {
            for trail in 0u8..=255 {
                let bytes = [lead, trail];
                if let Ok(text) = Cp949Reader::new().push(&bytes, true) {
                    assert_eq!(to_cp949(&text).unwrap(), bytes, "{lead:02x}{trail:02x}");
                    read += usize::from(lead > 0x7f);
                }
            }
        }
        assert!(read > 17_000, "{read}");
        assert_eq!(to_cp949("가뷁").unwrap(), b"\xb0\xa1\x94\xee");
        assert!(to_cp949("가😀").unwrap_err().message.contains('😀'));
    }
    #[test]
    fn split_characters_are_checked_across_chunks() {
        for text in ["가나다 abc 😀 끝", "plain"] {
            for size in 1..6 {
                let mut check = Utf8Check::default();
                for part in text.as_bytes().chunks(size) {
                    check.push(part, false);
                }
                check.push(&[], true);
                assert!(!check.invalid && check.wide == !text.is_ascii());
            }
        }
        for bad in [&b"a\xea\xb0"[..], b"\xb0\xa1", b"a\xffb"] {
            let mut check = Utf8Check::default();
            bad.chunks(1).for_each(|part| check.push(part, false));
            check.push(&[], true);
            assert!(check.invalid);
        }
    }
}
