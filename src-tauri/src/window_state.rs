//! 창별 권한과 종료 round의 비GUI 상태. 실제 창/포커스는 window_host에서 처리해.
use crate::{desktop::DesktopPendingOpen, files::AppError};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};
/// 화면 프로세스가 이 시간 안에 이만큼 종료되면 다시 불러오기를 멈춰.
const RENDERER_LOSS_WINDOW: Duration = Duration::from_secs(60);
const RENDERER_LOSS_LIMIT: usize = 3;
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExitIntent {
    Window,
    App,
}
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExitPrepare {
    pub round_id: String,
    pub intent: ExitIntent,
}
#[derive(Clone, Debug)]
pub struct ExitStart {
    pub preparation: ExitPrepare,
    pub targets: Vec<String>,
    pub newly_started: bool,
}
#[derive(Clone, Debug)]
pub enum ExitApproval {
    Waiting,
    Commit {
        preparation: ExitPrepare,
        targets: Vec<String>,
    },
}
pub enum CancelResolution {
    Cancelled(Vec<String>),
    Stale(Option<ExitPrepare>),
}
#[derive(Clone, Debug)]
pub struct RemovedWindow {
    pub documents: Vec<String>,
    pub pending: Vec<DesktopPendingOpen>,
    pub last: bool,
    pub cancelled: Option<ExitPrepare>,
}
#[derive(Clone, Debug)]
pub struct LostRenderer {
    pub documents: Vec<String>,
    pub cancelled: Option<ExitPrepare>,
    pub reload: bool,
}
struct OwnedDocument {
    label: String,
    path: String,
}
struct ExitRound {
    preparation: ExitPrepare,
    targets: BTreeSet<String>,
    ready: BTreeSet<String>,
    committed: bool,
}
struct Inner {
    targets: HashMap<String, (String, String, String)>,
    windows: BTreeMap<String, bool>,
    renderer_losses: HashMap<String, Vec<Instant>>,
    // 화면 프로세스가 종료될 때마다 늘어나. 이전 화면이 시작한 열기를 구분해.
    generations: HashMap<String, u64>,
    // 다시 불러오기를 멈춘 창이야. 종료 확인에 답할 수 없어서 대상에서 빼.
    abandoned: BTreeSet<String>,
    documents: HashMap<String, OwnedDocument>,
    pending: HashMap<String, VecDeque<DesktopPendingOpen>>,
    exit: Option<ExitRound>,
    next_window: u64,
    next_exit: u64,
}
#[derive(Clone)]
pub struct WindowState(Arc<Mutex<Inner>>);
fn err(kind: &str, text: &str) -> AppError {
    AppError::new(kind, text)
}
fn known(i: &Inner, label: &str) -> Result<(), AppError> {
    if !i.windows.contains_key(label) {
        return Err(err("scope", "현재 등록된 창에서만 요청할 수 있어요"));
    }
    Ok(())
}
impl Default for WindowState {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(Inner {
            targets: HashMap::new(),
            windows: BTreeMap::from([("main".into(), false)]),
            renderer_losses: HashMap::new(),
            generations: HashMap::new(),
            abandoned: BTreeSet::new(),
            documents: HashMap::new(),
            pending: HashMap::new(),
            exit: None,
            next_window: 0,
            next_exit: 0,
        })))
    }
}
impl WindowState {
    fn lock(&self) -> Result<MutexGuard<'_, Inner>, AppError> {
        self.0
            .lock()
            .map_err(|_| err("io", "창 권한 잠금이 손상됐어요"))
    }
    pub fn known(&self, label: &str) -> Result<(), AppError> {
        let inner = self.lock()?;
        known(&inner, label)
    }
    pub fn reserve(&self) -> Result<String, AppError> {
        let mut i = self.lock()?;
        if i.windows.len() >= 4 {
            return Err(err("budget", "창은 4개까지 열 수 있어요"));
        }
        if i.exit.is_some() {
            return Err(err("busy", "종료 확인 중에는 새 창을 만들지 않아요"));
        }
        i.next_window += 1;
        let label = format!("document-{}", i.next_window);
        i.windows.insert(label.clone(), false);
        Ok(label)
    }
    pub fn ready(&self, label: &str) -> Result<Option<ExitPrepare>, AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        i.windows.insert(label.into(), true);
        Ok(i.exit
            .as_ref()
            .filter(|r| !r.committed && r.targets.contains(label) && !r.ready.contains(label))
            .map(|r| r.preparation.clone()))
    }
    pub fn initialized(&self, label: &str) -> Result<bool, AppError> {
        let i = self.lock()?;
        known(&i, label)?;
        Ok(i.windows[label])
    }
    pub fn check_open_allowed(&self, label: &str) -> Result<(), AppError> {
        let i = self.lock()?;
        known(&i, label)?;
        if i.exit.as_ref().is_some_and(|r| r.targets.contains(label)) {
            return Err(err("busy", "이 창의 종료 확인 중에는 새 문서를 열지 않아요"));
        }
        Ok(())
    }
    pub fn owner_for_path(&self, path: &str) -> Result<Option<String>, AppError> {
        Ok(self
            .lock()?
            .documents
            .values()
            .find(|d| d.path == path)
            .map(|d| d.label.clone()))
    }
    /// 파일을 열기 전에 받아 두고 claim_opened에 넘겨.
    pub fn generation(&self, label: &str) -> Result<u64, AppError> {
        let i = self.lock()?;
        known(&i, label)?;
        if !i.windows[label] && i.renderer_losses.contains_key(label) {
            return Err(err("cancelled", "창을 다시 불러오는 중이라 파일을 열지 않았어요"));
        }
        Ok(i.generations.get(label).copied().unwrap_or(0))
    }
    /// 여는 사이 화면 프로세스가 종료됐으면 받을 화면이 없어서 소유권을 주지 않아.
    pub fn claim_opened(&self, label: &str, generation: u64, doc: &str, path: &str) -> Result<(), AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        if i.generations.get(label).copied().unwrap_or(0) != generation {
            return Err(err("cancelled", "파일을 여는 사이 창이 멈춰서 열지 않았어요. 다시 열어 주세요"));
        }
        Self::claim_locked(&mut i, label, doc, path)
    }
    pub fn claim(&self, label: &str, doc: &str, path: &str) -> Result<(), AppError> {
        Self::claim_locked(&mut *self.lock()?, label, doc, path)
    }
    fn claim_locked(i: &mut Inner, label: &str, doc: &str, path: &str) -> Result<(), AppError> {
        known(i, label)?;
        if i.exit.as_ref().is_some_and(|r| r.targets.contains(label)) {
            return Err(err("busy", "종료 확인 중인 창에 새 문서를 등록하지 않아요"));
        }
        if i.targets.values().any(|(_, _, target)| target == path) { return Err(err("busy", "저장 대상으로 예약된 파일이에요")); }
        if doc.is_empty() || path.is_empty() {
            return Err(err("scope", "문서 등록 정보가 없어요"));
        }
        if i.documents
            .values()
            .any(|d| d.path == path && d.label != label)
        {
            return Err(err(
                "already_open",
                "다른 창에서 편집 중인 파일이에요. 기존 창에서 계속해 주세요",
            ));
        }
        if let Some(d) = i.documents.get(doc) {
            if d.label != label || d.path != path {
                return Err(err("scope", "다른 창/파일의 문서 ID예요"));
            }
            return Ok(());
        }
        if i.documents.len() >= 128 {
            return Err(err("budget", "열린 문서가 너무 많아요. 다른 탭을 닫고 다시 시도해 주세요"));
        }
        i.documents.insert(
            doc.into(),
            OwnedDocument {
                label: label.into(),
                path: path.into(),
            },
        );
        Ok(())
    }
    pub(crate) fn reserve_target(
        &self,
        label: &str,
        doc: &str,
        id: &str,
        path: &str,
    ) -> Result<(), AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        if !i.documents.get(doc).is_some_and(|d| d.label == label) {
            return Err(err("scope", "대상 원본 소유권이 없어요"));
        }
        if i.documents.values().any(|d| d.path == path)
            || i.targets.values().any(|(_, _, p)| p == path)
        {
            return Err(err("already_open", "이미 열렸거나 예약된 대상이에요"));
        }
        i.targets
            .insert(id.into(), (label.into(), doc.into(), path.into()));
        Ok(())
    }
    pub(crate) fn claim_target(
        &self,
        label: &str,
        source: &str,
        id: &str,
        doc: &str,
        path: &str,
    ) -> Result<(), AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        let reserved = i
            .targets
            .get(id)
            .filter(|(l, d, _)| l == label && d == source)
            .map(|(_, _, p)| p.clone())
            .ok_or_else(|| err("scope", "대상 예약/원본 소유권이 달라요"))?;
        if !i.documents.get(source).is_some_and(|d| d.label == label)
            || !crate::desktop::same_target_candidate(
                std::path::Path::new(&reserved),
                std::path::Path::new(path),
            )?
        {
            return Err(err("scope", "대상 예약/원본 소유권이 달라요"));
        }
        if i.documents.len() >= 128 || i.documents.values().any(|d| d.path == path) {
            return Err(err("already_open", "이 창에서 연 문서가 아니거나 열린 문서가 너무 많아요"));
        }
        i.documents.insert(
            doc.into(),
            OwnedDocument {
                label: label.into(),
                path: path.into(),
            },
        );
        Ok(())
    }
    pub(crate) fn cancel_target(&self, label: &str, id: &str) -> Result<(), AppError> {
        let mut i = self.lock()?;
        if i.targets.get(id).is_some_and(|(l, _, _)| l != label) {
            return Err(err("scope", "다른 창의 대상 예약이에요"));
        }
        i.targets.remove(id);
        Ok(())
    }
    pub fn authorize(&self, label: &str, doc: &str) -> Result<(), AppError> {
        let i = self.lock()?;
        known(&i, label)?;
        if !i.documents.get(doc).is_some_and(|d| d.label == label) {
            return Err(err("scope", "이 창에 등록된 문서만 작업할 수 있어요"));
        }
        Ok(())
    }
    pub fn document_path(&self, label: &str, doc: &str) -> Result<String, AppError> {
        let i = self.lock()?;
        known(&i, label)?;
        i.documents
            .get(doc)
            .filter(|d| d.label == label)
            .map(|d| d.path.clone())
            .ok_or_else(|| err("scope", "이 창의 등록된 문서가 아니에요"))
    }
    pub fn release(&self, label: &str, doc: &str) -> Result<(), AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        if !i.documents.get(doc).is_some_and(|d| d.label == label) {
            return Err(err("scope", "다른 창/해제된 문서예요"));
        }
        i.documents.remove(doc);
        Ok(())
    }
    pub fn begin_exit(&self, label: &str, intent: ExitIntent) -> Result<ExitStart, AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        if let Some(r) = &i.exit {
            if !r.committed
                && r.preparation.intent == intent
                && (intent == ExitIntent::App || r.targets.contains(label))
            {
                return Ok(ExitStart {
                    preparation: r.preparation.clone(),
                    targets: r.targets.iter().cloned().collect(),
                    newly_started: false,
                });
            }
            return Err(err("busy", "다른 종료 확인이 진행 중이에요"));
        }
        i.next_exit += 1;
        let preparation = ExitPrepare {
            round_id: format!("exit-{}", i.next_exit),
            intent,
        };
        let targets = if intent == ExitIntent::App {
            i.windows
                .keys()
                .filter(|label| !i.abandoned.contains(*label))
                .cloned()
                .collect::<BTreeSet<_>>()
        } else {
            BTreeSet::from([label.into()])
        };
        i.exit = Some(ExitRound {
            preparation: preparation.clone(),
            targets: targets.clone(),
            ready: BTreeSet::new(),
            committed: false,
        });
        Ok(ExitStart {
            preparation,
            targets: targets.into_iter().collect(),
            newly_started: true,
        })
    }
    pub fn approve_exit(&self, label: &str, round: &str) -> Result<ExitApproval, AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        if !i.windows[label] {
            return Err(err(
                "protocol",
                "초기화된 창만 종료 준비 완료를 알릴 수 있어요",
            ));
        }
        let r = i
            .exit
            .as_mut()
            .ok_or_else(|| err("scope", "종료 확인이 이미 취소됐어요"))?;
        if r.preparation.round_id != round || !r.targets.contains(label) {
            return Err(err("scope", "이 창의 종료 확인 ID가 아니에요"));
        }
        if r.committed {
            return Ok(ExitApproval::Waiting);
        }
        r.ready.insert(label.into());
        if r.ready == r.targets {
            r.committed = true;
            Ok(ExitApproval::Commit {
                preparation: r.preparation.clone(),
                targets: r.targets.iter().cloned().collect(),
            })
        } else {
            Ok(ExitApproval::Waiting)
        }
    }
    pub fn cancel_exit(&self, label: &str, round: &str) -> Result<Vec<String>, AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        let r = i
            .exit
            .as_ref()
            .ok_or_else(|| err("scope", "종료 확인이 없어요"))?;
        if r.preparation.round_id != round || !r.targets.contains(label) || r.committed {
            return Err(err("scope", "취소할 수 있는 이 창의 종료 확인이 아니에요"));
        }
        let targets = r.targets.iter().cloned().collect();
        i.exit = None;
        Ok(targets)
    }
    pub fn cancel_or_recover(
        &self,
        label: &str,
        round: &str,
    ) -> Result<CancelResolution, AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        let Some(r) = i.exit.as_ref() else {
            return Ok(CancelResolution::Stale(None));
        };
        if r.preparation.round_id != round || !r.targets.contains(label) {
            let current =
                (!r.committed && r.targets.contains(label)).then(|| r.preparation.clone());
            return Ok(CancelResolution::Stale(current));
        }
        if r.committed {
            return Err(err("busy", "종료가 이미 확정됐어요"));
        }
        let targets = r.targets.iter().cloned().collect();
        i.exit = None;
        Ok(CancelResolution::Cancelled(targets))
    }
    pub fn abort_committed(&self, round: &str) -> Result<Vec<String>, AppError> {
        let mut i = self.lock()?;
        let r = i
            .exit
            .as_ref()
            .ok_or_else(|| err("scope", "종료 확인이 없어요"))?;
        if r.preparation.round_id != round {
            return Err(err("scope", "종료 ID가 달라요"));
        }
        let targets = r.targets.iter().cloned().collect();
        i.exit = None;
        Ok(targets)
    }
    pub fn queue(&self, label: &str, pending: DesktopPendingOpen) -> Result<(), AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        if i.pending
            .values()
            .any(|rows| rows.iter().any(|p| p.request_id == pending.request_id))
        {
            return Err(err("protocol", "이미 배정한 파일 열기 요청이에요"));
        }
        if i.pending.values().map(|rows| rows.len()).sum::<usize>() >= 32 {
            return Err(err("budget", "한 번에 열 수 있는 파일 수(32개)를 넘었어요"));
        }
        i.pending
            .entry(label.into())
            .or_default()
            .push_back(pending);
        Ok(())
    }
    pub fn pending(&self, label: &str) -> Result<Option<DesktopPendingOpen>, AppError> {
        let i = self.lock()?;
        known(&i, label)?;
        Ok(i.pending.get(label).and_then(|q| q.front()).cloned())
    }
    pub fn authorize_pending(&self, label: &str, id: &str) -> Result<(), AppError> {
        let i = self.lock()?;
        known(&i, label)?;
        if !i
            .pending
            .get(label)
            .is_some_and(|rows| rows.iter().any(|p| p.request_id == id))
        {
            return Err(err("scope", "이 창에 배정된 파일 열기 요청이 아니에요"));
        }
        Ok(())
    }
    pub fn dismiss(&self, label: &str, id: &str) -> Result<(), AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        let rows = i
            .pending
            .get_mut(label)
            .ok_or_else(|| err("scope", "파일 열기 대기가 없어요"))?;
        if !rows.iter().any(|p| p.request_id == id) {
            return Err(err("scope", "이 창의 파일 열기 요청이 아니에요"));
        }
        rows.retain(|p| p.request_id != id);
        Ok(())
    }
    fn take_owned(i: &mut Inner, label: &str) -> Vec<String> {
        let mut documents = i
            .documents
            .iter()
            .filter(|(_, d)| d.label == label)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        documents.sort();
        i.documents.retain(|_, d| d.label != label);
        i.targets.retain(|_,(l,_,_)|l!=label);
        documents
    }
    /// 화면 프로세스만 종료된 창이야. 창과 열기 대기는 유지하고 화면이 갖고 있던 문서 권한을 회수해.
    pub fn renderer_lost(&self, label: &str, now: Instant) -> Result<LostRenderer, AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        i.windows.insert(label.into(), false);
        *i.generations.entry(label.into()).or_default() += 1;
        let documents = Self::take_owned(&mut i, label);
        let losses = i.renderer_losses.entry(label.into()).or_default();
        losses.retain(|at| now.duration_since(*at) < RENDERER_LOSS_WINDOW);
        losses.push(now);
        let reload = losses.len() < RENDERER_LOSS_LIMIT;
        if !reload {
            i.abandoned.insert(label.into());
        }
        // 이미 확정된 종료는 그대로 진행해.
        let cancelled = i
            .exit
            .take_if(|r| !r.committed && r.targets.contains(label))
            .map(|r| r.preparation);
        Ok(LostRenderer {
            documents,
            cancelled,
            reload,
        })
    }
    /// 화면이 답하지 못하는 창인지 확인해. 이런 창은 화면의 확인 없이 닫아.
    pub fn renderer_missing(&self, label: &str) -> Result<bool, AppError> {
        let i = self.lock()?;
        Ok(i.windows.get(label) == Some(&false) && i.renderer_losses.contains_key(label))
    }
    /// 다시 불러오기를 멈춘 창을 뺀 목록이야.
    pub fn live_labels(&self) -> Result<Vec<String>, AppError> {
        let i = self.lock()?;
        Ok(i.windows
            .keys()
            .filter(|label| !i.abandoned.contains(*label))
            .cloned()
            .collect())
    }
    pub fn remove(&self, label: &str) -> Result<RemovedWindow, AppError> {
        let mut i = self.lock()?;
        known(&i, label)?;
        i.windows.remove(label);
        i.renderer_losses.remove(label);
        i.generations.remove(label);
        i.abandoned.remove(label);
        let documents = Self::take_owned(&mut i, label);
        let pending = i
            .pending
            .remove(label)
            .unwrap_or_default()
            .into_iter()
            .collect();
        let mut cancelled = None;
        if i.exit.as_ref().is_some_and(|r| r.targets.contains(label)) {
            let r = i.exit.take().unwrap();
            if !r.committed {
                cancelled = Some(r.preparation);
            }
        }
        Ok(RemovedWindow {
            documents,
            pending,
            last: i.windows.is_empty(),
            cancelled,
        })
    }
    pub fn labels(&self) -> Result<Vec<String>, AppError> {
        Ok(self.lock()?.windows.keys().cloned().collect())
    }
}
#[cfg(test)]
#[path = "window_state_tests.rs"]
mod tests;
