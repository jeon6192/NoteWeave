use super::*;
#[test]
fn window_documents_are_owned_and_same_file_other_writer_is_denied() {
    let s = WindowState::default();
    s.ready("main").unwrap();
    let second = s.reserve().unwrap();
    s.ready(&second).unwrap();
    s.claim("main", "doc-1", "/synthetic/a.md").unwrap();
    assert!(s.authorize(&second, "doc-1").is_err());
    assert!(s.claim(&second, "doc-2", "/synthetic/a.md").is_err());
    s.claim("main", "doc-3", "/synthetic/a.md").unwrap();
    s.release("main", "doc-3").unwrap();
    assert!(s.claim(&second, "doc-2", "/synthetic/a.md").is_err());
    s.release("main", "doc-1").unwrap();
    s.claim(&second, "doc-2", "/synthetic/a.md").unwrap();
    assert!(s.authorize("main", "doc-2").is_err());
}
#[test]
fn app_exit_waits_for_all_ready_and_one_cancel_revokes_round() {
    let s = WindowState::default();
    s.ready("main").unwrap();
    let b = s.reserve().unwrap();
    s.ready(&b).unwrap();
    let round = s.begin_exit("main", ExitIntent::App).unwrap();
    assert_eq!(round.targets.len(), 2);
    assert!(matches!(
        s.approve_exit("main", &round.preparation.round_id).unwrap(),
        ExitApproval::Waiting
    ));
    let target = s.cancel_exit(&b, &round.preparation.round_id).unwrap();
    assert_eq!(target.len(), 2);
    assert!(s.approve_exit(&b, &round.preparation.round_id).is_err());
    let next = s.begin_exit(&b, ExitIntent::App).unwrap();
    assert_ne!(next.preparation.round_id, round.preparation.round_id);
    assert!(matches!(
        s.approve_exit(&b, &next.preparation.round_id).unwrap(),
        ExitApproval::Waiting
    ));
    assert!(
        matches!(s.approve_exit("main",&next.preparation.round_id).unwrap(),ExitApproval::Commit{targets,..} if targets.len()==2)
    );
}
#[test]
fn window_close_is_scoped_and_unready_window_keeps_pending_prepare() {
    let s = WindowState::default();
    s.ready("main").unwrap();
    let b = s.reserve().unwrap();
    let start = s.begin_exit("main", ExitIntent::App).unwrap();
    assert_eq!(s.ready(&b).unwrap(), Some(start.preparation.clone()));
    s.cancel_exit("main", &start.preparation.round_id).unwrap();
    let close = s.begin_exit(&b, ExitIntent::Window).unwrap();
    assert_eq!(close.targets, vec![b.clone()]);
    assert!(s.approve_exit("main", &close.preparation.round_id).is_err());
    assert!(
        matches!(s.approve_exit(&b,&close.preparation.round_id).unwrap(),ExitApproval::Commit{targets,..} if targets==vec![b.clone()])
    );
    let removed = s.remove(&b).unwrap();
    assert!(!removed.last);
    assert_eq!(s.labels().unwrap(), vec!["main"]);
}
#[test]
fn pending_open_is_routed_only_to_owner_and_removed_window_revokes_doc() {
    let s = WindowState::default();
    s.ready("main").unwrap();
    let b = s.reserve().unwrap();
    s.ready(&b).unwrap();
    s.claim(&b, "doc-b", "/synthetic/b.sql").unwrap();
    s.queue(
        &b,
        DesktopPendingOpen {
            request_id: "p1".into(),
            name: "b.sql".into(),
            path: "/synthetic/b.sql".into(),
        },
    )
    .unwrap();
    assert!(s.pending("main").unwrap().is_none());
    assert!(s.authorize_pending("main", "p1").is_err());
    assert_eq!(s.pending(&b).unwrap().unwrap().request_id, "p1");
    let removed = s.remove(&b).unwrap();
    assert_eq!(removed.documents, vec!["doc-b"]);
    assert_eq!(
        removed
            .pending
            .iter()
            .map(|p| p.request_id.as_str())
            .collect::<Vec<_>>(),
        vec!["p1"]
    );
    assert!(s.authorize(&b, "doc-b").is_err());
    assert!(s.pending(&b).is_err());
}
#[test]
fn window_budget_and_exit_races_do_not_create_duplicate_commit() {
    let s = WindowState::default();
    s.ready("main").unwrap();
    for _ in 0..3 {
        let b = s.reserve().unwrap();
        s.ready(&b).unwrap();
    }
    assert!(s.reserve().is_err());
    let first = s.begin_exit("main", ExitIntent::App).unwrap();
    let duplicate = s.begin_exit("main", ExitIntent::App).unwrap();
    assert!(!duplicate.newly_started);
    assert_eq!(first.preparation, duplicate.preparation);
    assert!(s.reserve().is_err());
    let mut commits = 0;
    for label in &first.targets {
        if matches!(
            s.approve_exit(label, &first.preparation.round_id).unwrap(),
            ExitApproval::Commit { .. }
        ) {
            commits += 1;
        }
    }
    assert_eq!(commits, 1);
    assert!(matches!(
        s.approve_exit("main", &first.preparation.round_id).unwrap(),
        ExitApproval::Waiting
    ));
}

#[test]
fn stale_cancel_recovers_only_caller_without_cancelling_new_round() {
    let s = WindowState::default();
    s.ready("main").unwrap();
    assert!(matches!(
        s.cancel_or_recover("main", "old").unwrap(),
        CancelResolution::Stale(None)
    ));
    let next = s.begin_exit("main", ExitIntent::App).unwrap();
    assert!(
        matches!(s.cancel_or_recover("main","old").unwrap(),CancelResolution::Stale(Some(p)) if p==next.preparation)
    );
    assert!(matches!(
        s.approve_exit("main", &next.preparation.round_id).unwrap(),
        ExitApproval::Commit { .. }
    ));
    assert!(s
        .cancel_or_recover("main", &next.preparation.round_id)
        .is_err());
}

#[test]
fn failed_reserved_window_returns_exit_cancel_and_pending_for_reroute() {
    let s = WindowState::default();
    s.ready("main").unwrap();
    let reserved = s.reserve().unwrap();
    s.queue(&reserved, DesktopPendingOpen {
        request_id: "reserved-pending".into(), name: "a.md".into(), path: "/synthetic/a.md".into(),
    }).unwrap();
    let round = s.begin_exit("main", ExitIntent::App).unwrap();
    assert!(matches!(s.approve_exit("main", &round.preparation.round_id).unwrap(), ExitApproval::Waiting));
    let removed = s.remove(&reserved).unwrap();
    assert!(!removed.last);
    assert_eq!(removed.cancelled, Some(round.preparation));
    assert_eq!(removed.pending.len(), 1);
    for pending in removed.pending { s.queue("main", pending).unwrap(); }
    assert_eq!(s.pending("main").unwrap().unwrap().request_id, "reserved-pending");
    assert!(s.check_open_allowed("main").is_ok());
    assert!(s.begin_exit("main", ExitIntent::App).unwrap().newly_started);
}
