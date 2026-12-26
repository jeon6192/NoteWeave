use super::*;
use serde_json::json;
#[test]
fn message_guard_checks_nested_document_and_pending_owner() {
    let s = WindowState::default();
    s.ready("main").unwrap();
    let b = s.reserve().unwrap();
    s.ready(&b).unwrap();
    s.claim("main", "doc-a", "/synthetic/a").unwrap();
    s.claim(&b, "doc-b", "/synthetic/b").unwrap();
    assert!(authorize_message(
        &s,
        "main",
        "desktop_save_begin",
        &json!({"request":{"documentId":"doc-b"}})
    )
    .is_err());
    assert!(authorize_message(
        &s,
        "main",
        "desktop_save_begin",
        &json!({"request":{"documentId":"doc-a"}})
    )
    .is_ok());
    assert!(authorize_message(
        &s,
        "main",
        "future_connection",
        &json!({"target":{"source":{"documentId":"doc-b"}}})
    )
    .is_err());
    s.queue(
        &b,
        DesktopPendingOpen {
            request_id: "p".into(),
            name: "b".into(),
            path: "/b".into(),
        },
    )
    .unwrap();
    assert!(authorize_message(
        &s,
        "main",
        "desktop_open_pending",
        &json!({"requestId":"p"})
    )
    .is_err());
}
#[test]
fn new_open_is_blocked_during_prepare_but_own_save_remains_allowed() {
    let s = WindowState::default();
    s.ready("main").unwrap();
    s.claim("main", "doc", "/a").unwrap();
    s.begin_exit("main", ExitIntent::App).unwrap();
    assert!(authorize_message(&s, "main", "draft_open", &json!({})).is_err());
    assert!(authorize_message(
        &s,
        "main",
        "desktop_save_begin",
        &json!({"request":{"documentId":"doc"}})
    )
    .is_ok());
    assert!(authorize_message(&s, "unknown", "app_mode", &json!({})).is_err());
}
