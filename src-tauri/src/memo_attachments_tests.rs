use super::*;
use std::{
    os::unix::fs::symlink,
    sync::atomic::{AtomicU64, Ordering},
};
static NEXT: AtomicU64 = AtomicU64::new(1);
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n-";
struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "nw-memo-files-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(p.join("memos")).unwrap();
        Self(fs::canonicalize(p).unwrap())
    }
    fn state(&self) -> MemoFolderState {
        MemoFolderState::new(self.0.join("memos"), self.0.join("state/memo-pins.json"))
    }
    fn write(&self, name: &str, bytes: impl AsRef<[u8]>) -> PathBuf {
        let p = self.0.join(name);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, bytes).unwrap();
        p
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
#[test]
fn references_are_found_in_any_encoding_across_chunks() {
    let nfd = "\u{110e}\u{1165}\u{11b7}\u{1107}\u{116e}"; // 첨부의 조합형
    let encoded = encode_component("회의 (1) 첨부 3f9a2c");
    assert_eq!(encoded, "회의%20%281%29%20첨부%203f9a2c");
    assert_eq!(decode_reference(&encoded).unwrap(), "회의 (1) 첨부 3f9a2c");
    // 전에는 한글까지 퍼센트로 적었어.
    let before = "![](%ED%9A%8C%EC%9D%98%20%281%29%20%EC%B2%A8%EB%B6%80%203f9a2c/1.png)";
    for body in [format!("![]({encoded}/1.png)"), before.into(), format!("![]({}/1.png)", encode_component(&format!("a {nfd} 3f9a2c"))), format!("a {nfd} 3F9A2C/1"), "계약 첨부 첨부 3f9a2c/1".into()] {
        for pad in [0, 64 * 1024 - 30, 64 * 1024 - 9, 64 * 1024 - 8, 64 * 1024 - 7] {
            let text = format!("{}{body}", "x".repeat(pad));
            assert!(referenced_tails(text.as_bytes()).unwrap().contains("3f9a2c"), "{body} {pad}");
        }
    }
    for body in ["회의 첨부 3f9a2c", "회의첨부 3f9a2c/1", "회의 첨부 3f9a2/1", "회의 첨부 3f9a2cd/1", "%", "%e", "%zz\u{0}"] {
        assert!(referenced_tails(body.as_bytes()).unwrap().is_empty(), "{body}");
    }
    // 퍼센트로 적은 깨진 글자는 본문 자체의 문제가 아니야.
    assert!(referenced_tails("%B0%A1 %ff 첨부 3f9a2c/1".as_bytes()).unwrap().contains("3f9a2c"));
    assert_eq!(referenced_tails(&b"\xb0\xa1 3f9a2c/1"[..]).unwrap_err().kind, "encoding");
}
#[test]
fn only_letters_and_digits_stay_readable_in_an_address() {
    for (name, encoded) in [
        ("여행 준비 첨부 f63850", "여행%20준비%20첨부%20f63850"),
        ("a-b_c~1.png", "a-b_c~1.png"),
        ("a#b?c%20(d)[e]<f>\\\"'`&*!:", "a%23b%3Fc%2520%28d%29%5Be%5D%3Cf%3E%5C%22%27%60%26%2A%21%3A"),
        ("é漢字かな١😀", "é漢字かな١%F0%9F%98%80"),
        // 줄 안 바뀌는 공백, 전각 공백, 폭 없는 공백, 방향 바꿈, 줄 구분, C1 제어, 가운뎃점이야.
        ("\u{a0}\u{3000}\u{200b}\u{202e}\u{2028}\u{85}·", "%C2%A0%E3%80%80%E2%80%8B%E2%80%AE%E2%80%A8%C2%85%C2%B7"),
    ] {
        assert_eq!(encode_component(name), encoded);
        assert_eq!(decode_reference(encoded).unwrap(), name);
    }
    let b = Sandbox::new();
    let memo = b.write("memos/회의.md", "");
    let every = |text: &str| text.bytes().map(|b| format!("%{b:02X}")).collect::<String>();
    // 조합형으로 적힌 이름도 주소에서 같은 글자로 풀려.
    for name in ["회의 #1 첨부 3f9a2c/그림 (1)#2.png", "100% 첨부 aaaaaa/뭐? %20.png", "\u{1112}\u{116c} 첨부 bbbbbb/\u{1100}\u{1161}e\u{301}.png"] {
        b.write(&format!("memos/{name}"), PNG);
        let (dir, file) = name.split_once('/').unwrap();
        for reference in [format!("{}/{}", encode_component(dir), encode_component(file)), format!("{}/{}", every(dir), every(file))] {
            assert_eq!(b.state().image(&memo, &reference).unwrap(), PNG, "{reference}");
            assert!(referenced_tails(format!("![]({reference})").as_bytes()).unwrap().contains(&attachment_tail(dir).unwrap()), "{reference}");
        }
    }
}
#[test]
fn image_is_limited_to_the_attachment_folder_beside_the_memo() {
    let b = Sandbox::new();
    let s = b.state();
    let memo = b.write("memos/업무/회의.md", "");
    b.write("memos/업무/회의 첨부 3f9a2c/그림 (1).png", PNG);
    b.write("memos/업무/회의 첨부 3f9a2c/가짜.png", "<svg xmlns='x'/>");
    b.write("memos/업무/옆.png", PNG);
    b.write("memos/딴 첨부 aaaaaa/1.png", PNG);
    b.write("밖/1.png", PNG);
    let dir = b.0.join("memos/업무/회의 첨부 3f9a2c");
    symlink(b.0.join("밖/1.png"), dir.join("링크.png")).unwrap();
    symlink(b.0.join("밖"), b.0.join("memos/업무/링크 첨부 bbbbbb")).unwrap();
    let good = format!("{}/{}", encode_component("회의 첨부 3f9a2c"), encode_component("그림 (1).png"));
    assert_eq!(s.image(&memo, &good).unwrap(), PNG);
    assert_eq!(s.image(&memo, "./회의 첨부 3f9a2c/그림 (1).png").unwrap(), PNG);
    assert_eq!(s.image(&memo, "회의 첨부 3f9a2c/가짜.png").unwrap_err().kind, "format");
    assert_eq!(s.image(&memo, "회의 첨부 3f9a2c/없음.png").unwrap_err().kind, "missing");
    // 폴더로 된 첨부는 위치만 보여 주고 이미지로는 읽지 않아.
    b.write("memos/업무/회의 첨부 3f9a2c/문서.pages/본문", "");
    let package = format!("{}/{}", encode_component("회의 첨부 3f9a2c"), encode_component("문서.pages"));
    assert_eq!(s.attachment(&memo, &package).unwrap(), dir.join("문서.pages"));
    assert_eq!(s.image(&memo, &package).unwrap_err().kind, "format");
    let absolute = format!("{}/1.png", dir.display());
    for bad in [
        "옆.png", "../딴 첨부 aaaaaa/1.png", "회의 첨부 3f9a2c/../옆.png", "회의%20첨부%203f9a2c%2F..%2F옆.png",
        "회의 첨부 3f9a2c/링크.png", "링크 첨부 bbbbbb/1.png", "회의 첨부 3f9a2c", "회의 첨부 3f9a2c/", "",
        "https://example.com/a 첨부 3f9a2c/1.png", "file:///etc/hosts", absolute.as_str(), "회의 첨부 3f9a2c/1.png%00",
    ] {
        assert_eq!(s.image(&memo, bad).unwrap_err().kind, "scope", "{bad}");
    }
    let outside = b.write("밖/메모.md", "");
    b.write("밖/메모 첨부 cccccc/1.png", PNG);
    assert_eq!(s.image(&outside, "메모 첨부 cccccc/1.png").unwrap_err().kind, "scope");
    assert_eq!(s.attach_image(&outside, PNG).unwrap_err().kind, "scope");
}
#[test]
fn pasted_images_share_one_folder_and_never_replace() {
    let b = Sandbox::new();
    let s = b.state();
    let memo = b.write("memos/회의 (주간).md", "");
    let first = s.attach_image(&memo, PNG).unwrap();
    let second = s.attach_image(&memo, b"\xff\xd8\xff\xe0").unwrap();
    assert!(first.starts_with("회의%20%28주간%29%20첨부%20"));
    assert!(first.ends_with("/1.png") && second.ends_with("/2.jpg") && !first.contains([' ', '(']));
    assert_eq!(first.split('/').next(), second.split('/').next());
    assert_eq!(s.image(&memo, &first).unwrap(), PNG);
    // 저장한 뒤 앱을 다시 켜도 본문이 가리키는 폴더를 이어 써.
    fs::write(&memo, format!("![]({first})")).unwrap();
    let third = b.state().attach_image(&memo, PNG).unwrap();
    assert!(third.ends_with("/3.png") && third.split('/').next() == first.split('/').next());
    // 다른 메모도 쓰는 폴더에는 더하지 않아.
    b.write("memos/사본.md", format!("![]({first})"));
    let other = b.state().attach_image(&memo, PNG).unwrap();
    assert!(other.ends_with("/1.png") && other.split('/').next() != first.split('/').next());
    assert_eq!(s.attach_image(&memo, b"<svg/>").unwrap_err().kind, "format");
    let long = b.write(&format!("memos/{}.md", "가".repeat(83)), "");
    assert!(s.attach_image(&long, PNG).is_ok());
}
#[test]
fn base64_matches_known_values() {
    for (text, bytes) in [("", ""), ("Zg==", "f"), ("Zm8=", "fo"), ("Zm9v", "foo"), ("Zm9vYmFy", "foobar")] {
        assert_eq!(decode_base64(text).unwrap(), bytes.as_bytes());
    }
    assert_eq!(decode_base64("+/+/").unwrap(), [0xfb, 0xff, 0xbf]);
    for bad in ["Zg", "Zg=", "====", "Z===", "Zm9v\n", "Zm-v", "Z=9v"] {
        assert!(decode_base64(bad).is_none(), "{bad}");
    }
}
