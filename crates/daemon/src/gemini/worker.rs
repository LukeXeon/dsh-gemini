//! The driver thread & Time-Sliced Round-Robin AX Scheduler:
//! multiplexes concurrent DSH sessions, observation slices, virtual-screen quota reads,
//! model operations, and per-chat cleanup slices over Gemini.app's shared AX UI resource.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tokio::sync::{mpsc as tmpsc, oneshot};

use super::app;
use super::ax;
use super::driver::{wait_for, Driver};
use super::setup::{self, DEFAULT_SERVER_NAME};
use super::ui::{AssistantRow, Badge, ChatPane, Row, SidebarEntry};
use super::virtual_display::VirtualDisplayHandle;
use crate::types::{
    load_runtime_cache, now_ms, quota_exhausted_message, save_runtime_cache,
    upgrade_required_message, ActiveCardSnapshot, AxSchedulerStatus, ChatSummary,
    ConfirmButtonEvent, DriverPhase, GeminiStatus, QuotaDetails, QuotaPoolKind, QuotaState,
    RuntimeCache, SelfTestItem, SendTurnOutcome, RUNTIME_CACHE_SCHEMA_VERSION,
};

/// Fair viewport time slice per active session when 2+ sessions run concurrently.
const OBSERVE_SLICE_QUANTUM: Duration = Duration::from_millis(950);
const PASSIVE_SYNC_INTERVAL: Duration = Duration::from_secs(5);
/// How long Gemini may run without a main window before the daemon reopens one.
const MISSING_WINDOW_GRACE: Duration = Duration::from_secs(2);
/// Minimum spacing between reopen attempts.
const WINDOW_REOPEN_BACKOFF: Duration = Duration::from_secs(10);
const QUOTA_IDLE_GRACE: Duration = Duration::from_secs(4);
const QUOTA_IDLE_REFRESH_INTERVAL: Duration = Duration::from_secs(300);
const QUOTA_BUSY_REFRESH_INTERVAL: Duration = Duration::from_secs(240);
const QUOTA_INITIAL_BUSY_DELAY: Duration = Duration::from_secs(25);
const QUOTA_RETRY_BACKOFF: Duration = Duration::from_secs(25);
/// A send is refused on exhausted pools only if they were read this recently; older reads are
/// refreshed first.
const QUOTA_REFUSAL_MAX_AGE: Duration = Duration::from_secs(60);
/// A usage-limit row after the user's message counts only this long after the send, so a banner
/// left over from before a reset can't fail the turn before Gemini starts running.
const USAGE_LIMIT_NOTICE_GRACE: Duration = Duration::from_secs(2);
const MODELS_IDLE_GRACE: Duration = Duration::from_secs(10);
const MODELS_REFRESH_INTERVAL: Duration = Duration::from_secs(30 * 60);
const MODELS_RETRY_BACKOFF: Duration = Duration::from_secs(60);
/// Grace period during cold launch/restart while Gemini's SwiftUI window has mounted its frame
/// (`AXStandardWindow`) without a Sign-In button, before treating a missing composer `AXTextArea`
/// as `DriverPhase::NeedsLogin` (preventing false foreground popups of the DSH Gemini panel).
const COMPOSER_HYDRATION_GRACE: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ComposerReadiness {
    Ready,
    Hydrating,
    NeedsLogin,
}

fn classify_composer_readiness(
    login_needed: bool,
    has_input: bool,
    missing_elapsed: Duration,
    hydration_grace: Duration,
) -> ComposerReadiness {
    if login_needed {
        ComposerReadiness::NeedsLogin
    } else if has_input {
        ComposerReadiness::Ready
    } else if missing_elapsed < hydration_grace {
        ComposerReadiness::Hydrating
    } else {
        ComposerReadiness::NeedsLogin
    }
}

pub struct SendTurnParams {
    pub turn_id: i64,
    pub chat_id: Option<String>,
    pub text: String,
    pub images: Vec<PathBuf>,
    pub model: Option<String>,
    pub cancel: Arc<AtomicBool>,
    pub submitted_tx: Option<oneshot::Sender<Option<String>>>,
}

pub enum Cmd {
    SendTurn {
        turn_id: i64,
        chat_id: Option<String>,
        text: String,
        images: Vec<PathBuf>,
        model: Option<String>,
        cancel: Arc<AtomicBool>,
        submitted_tx: Option<oneshot::Sender<Option<String>>>,
        reply: oneshot::Sender<Result<SendTurnOutcome, String>>,
    },
    Unwatch {
        chat_id: String,
        turn_id: Option<i64>,
    },
    Stop {
        chat_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    PressCard {
        chat_id: String,
        card_key: String,
        button_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    ShowWindow(bool),
    Restart,
    RefreshModels(oneshot::Sender<Result<Vec<String>, String>>),
    SelectModel {
        model: String,
        reply: oneshot::Sender<Result<String, String>>,
    },
    ListChats(oneshot::Sender<Result<Vec<SidebarEntry>, String>>),
    DeleteChat {
        chat_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    CleanupInactiveChats(oneshot::Sender<Result<usize, String>>),
    SelfTest(oneshot::Sender<Vec<SelfTestItem>>),
    Shutdown {
        quit_gemini: bool,
        done: mpsc::Sender<()>,
    },
}

#[derive(Debug, Clone)]
pub enum Event {
    Status(Box<GeminiStatus>),
    Observation {
        chat_id: String,
        turn_id: i64,
        chat_title: Option<String>,
        running: bool,
        user_seen: bool,
        /// Gemini shows its usage-limit-reached banner in the chat pane.
        quota_exhausted: bool,
        row: Option<Box<AssistantRow>>,
    },
    TurnSuperseded {
        chat_id: String,
        turn_id: i64,
    },
    DriverReset {
        reason: String,
    },
}

struct Watch {
    turn_id: i64,
    expect: String,
    since: Instant,
    last_hash: u64,
    last_emit: Instant,
    /// Key of the confirmation card already reported for this chat, if any.
    card_seen: Option<String>,
    /// True once a background `Ready` transition has been visited and observed.
    ready_harvested: bool,
}

impl Watch {
    fn new(turn_id: i64, expect: String) -> Watch {
        Watch {
            turn_id,
            expect,
            since: Instant::now(),
            last_hash: 0,
            last_emit: Instant::now(),
            card_seen: None,
            ready_harvested: false,
        }
    }
}

struct CleanupJob {
    queue: VecDeque<String>,
    deleted: usize,
    reply: oneshot::Sender<Result<usize, String>>,
}

/// True when `error` came from Gemini's composer rejecting input or refusing submission,
/// as opposed to navigation / missing-chat / model-lookup failures.
fn is_composer_send_blocked_error(error: &str) -> bool {
    [
        "找不到 Gemini 的输入框",
        "写入输入框失败",
        "输入框内容没有更新",
        "发送按钮不可用",
        "点击发送失败",
        "消息似乎没有发出去",
    ]
    .iter()
    .any(|pat| error.contains(pat))
}

/// Error text for a failed send. With the limit reached Gemini can refuse composer input
/// without showing its banner, so a composer/submission failure while the banner is shown or
/// the last quota sync reported an exhausted pool is reported as the quota failure without
/// masking missing-chat (`open_chat`) or model-selection errors.
fn send_failure_message(
    error: &str,
    banner: bool,
    upgrade_banner: bool,
    quota: QuotaState,
    details: Option<&QuotaDetails>,
) -> String {
    if !is_composer_send_blocked_error(error) {
        return error.to_string();
    }
    if banner || quota == QuotaState::Exhausted {
        quota_exhausted_message(details)
    } else if upgrade_banner {
        upgrade_required_message(details, quota)
    } else {
        error.to_string()
    }
}

/// Highest usage among the 5-hour and weekly pools, or among all pools when neither is listed.
fn max_pool_percent_used(qd: &QuotaDetails) -> Option<u8> {
    qd.pools
        .iter()
        .filter(|p| matches!(p.kind, QuotaPoolKind::FiveHour | QuotaPoolKind::Weekly))
        .map(|p| p.percent_used)
        .max()
        .or_else(|| qd.pools.iter().map(|p| p.percent_used).max())
}

/// Error for refusing a send up front: only when the limit is reached according to a Usage
/// Limits read from the last `QUOTA_REFUSAL_MAX_AGE`, so a limit that has reset never blocks.
fn send_refusal_message(
    quota: QuotaState,
    synced_recently: bool,
    details: Option<&QuotaDetails>,
) -> Option<String> {
    let details = details.filter(|d| d.error.is_none())?;
    (quota == QuotaState::Exhausted
        && synced_recently
        && max_pool_percent_used(details).is_some_and(|p| p >= 100))
    .then(|| quota_exhausted_message(Some(details)))
}

/// Pure round-robin selector with urgent preemption for `NeedsAttention` / unharvested `Ready` chats.
/// Returns `(selected_chat_id, rotated)`.
fn pick_round_robin_chat(
    watch_order: &mut VecDeque<String>,
    watches: &HashMap<String, Watch>,
    entries: &[SidebarEntry],
    slice_elapsed: Duration,
    quantum: Duration,
) -> Option<(String, bool)> {
    watch_order.retain(|cid| watches.contains_key(cid));
    for cid in watches.keys() {
        if !watch_order.iter().any(|x| x == cid) {
            watch_order.push_back(cid.clone());
        }
    }
    if watch_order.is_empty() {
        return None;
    }
    if watch_order.len() == 1 {
        return Some((watch_order[0].clone(), false));
    }

    // Check if any non-front watched chat urgently needs a card decision or final Ready harvest.
    let urgent_idx = watch_order
        .iter()
        .enumerate()
        .skip(1)
        .find_map(|(idx, cid)| {
            let w = watches.get(cid)?;
            let badge = entries
                .iter()
                .find(|e| e.chat_id == *cid)
                .and_then(|e| e.badge.as_ref());
            let is_urgent = match badge {
                Some(Badge::NeedsAttention) => w.card_seen.is_none(),
                Some(Badge::Ready) => {
                    !w.ready_harvested && w.since.elapsed() >= Duration::from_secs(2)
                }
                _ => false,
            };
            is_urgent.then_some(idx)
        });

    if let Some(idx) = urgent_idx {
        if let Some(urgent_cid) = watch_order.remove(idx) {
            watch_order.push_front(urgent_cid.clone());
            return Some((urgent_cid, true));
        }
    }

    if slice_elapsed >= quantum {
        if let Some(prev_front) = watch_order.pop_front() {
            watch_order.push_back(prev_front);
        }
        return Some((watch_order[0].clone(), true));
    }

    Some((watch_order[0].clone(), false))
}

pub struct Worker {
    d: Driver,
    rx: mpsc::Receiver<Cmd>,
    tx: tmpsc::UnboundedSender<Event>,
    status: GeminiStatus,
    cache: RuntimeCache,
    ready: bool,
    restart_needed: bool,
    keep_hidden: bool,
    vdisp: VirtualDisplayHandle,
    hide_guard: Arc<AtomicBool>,
    saved_window_pos: Arc<Mutex<Option<(f64, f64)>>>,
    observer: Option<ax::AppObserver>,
    prompted_trust: bool,
    models_loaded: bool,
    watches: HashMap<String, Watch>,
    watch_order: VecDeque<String>,
    slice_started_at: Instant,
    completed_slices: u64,
    current_slice_label: String,
    cleanup_job: Option<CleanupJob>,
    ready_since: Option<Instant>,
    idle_since: Option<Instant>,
    quota_dirty: bool,
    models_dirty: bool,
    last_status_refresh: Instant,
    last_obs_tick: Instant,
    last_quota_sync: Option<Instant>,
    last_quota_attempt: Option<Instant>,
    last_models_sync: Option<Instant>,
    last_models_attempt: Option<Instant>,
    last_launch_attempt: Option<Instant>,
    last_error_at: Option<Instant>,
    missing_input_since: Option<Instant>,
    missing_window_since: Option<Instant>,
    last_window_reopen: Option<Instant>,
}

fn norm(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn hash_obs(
    running: bool,
    user_seen: bool,
    quota_exhausted: bool,
    chat_title: Option<&str>,
    row: &Option<AssistantRow>,
) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    running.hash(&mut h);
    user_seen.hash(&mut h);
    quota_exhausted.hash(&mut h);
    chat_title.hash(&mut h);
    if let Some(r) = row {
        r.summary.hash(&mut h);
        r.heading.hash(&mut h);
        r.steps.hash(&mut h);
        r.markdown.hash(&mut h);
        r.finished.hash(&mut h);
        r.waiting_input.hash(&mut h);
        r.stopped.hash(&mut h);
        r.card.as_ref().map(|c| c.key()).hash(&mut h);
    }
    h.finish()
}

fn card_to_snapshot(
    chat_id: &str,
    chat_title: Option<String>,
    c: &super::ui::Card,
) -> ActiveCardSnapshot {
    ActiveCardSnapshot {
        chat_id: chat_id.to_string(),
        chat_title,
        key: c.key(),
        title: c.title.clone(),
        tool_display: c.tool_display.clone(),
        details: c.details.clone(),
        buttons: c
            .buttons
            .iter()
            .map(|b| ConfirmButtonEvent {
                id: b.id.clone(),
                title: b.label.clone(),
            })
            .collect(),
    }
}

#[derive(Clone)]
pub struct GeminiHandle {
    tx: mpsc::Sender<Cmd>,
}

fn closed<T>() -> Result<T, String> {
    Err("Gemini 驱动线程已退出".into())
}

impl GeminiHandle {
    #[cfg(test)]
    pub fn detached_for_test() -> GeminiHandle {
        let (tx, _rx) = mpsc::channel();
        GeminiHandle { tx }
    }

    #[cfg(test)]
    pub fn with_receiver_for_test() -> (GeminiHandle, mpsc::Receiver<Cmd>) {
        let (tx, rx) = mpsc::channel();
        (GeminiHandle { tx }, rx)
    }

    pub fn spawn(
        restart_needed: bool,
        keep_hidden: bool,
        vdisp: VirtualDisplayHandle,
    ) -> (GeminiHandle, tmpsc::UnboundedReceiver<Event>) {
        let (tx, rx) = mpsc::channel();
        let (etx, erx) = tmpsc::unbounded_channel();
        std::thread::Builder::new()
            .name("gemini-driver".into())
            .spawn(move || {
                let cache = load_runtime_cache();
                let status = GeminiStatus {
                    keep_hidden,
                    virtual_display: vdisp.is_active(),
                    models: cache.models.clone(),
                    current_model: cache.current_model.clone(),
                    models_synced_at_ms: cache.models_synced_at_ms,
                    account_tier: cache.account_tier.clone(),
                    quota_details: cache.quota_details.clone(),
                    mcp_config: Some(setup::inspect_registration(DEFAULT_SERVER_NAME)),
                    scheduler: AxSchedulerStatus::default(),
                    ..Default::default()
                };
                let saved_window_pos = Arc::new(Mutex::new(None));
                app::set_background_park_context(vdisp.clone(), saved_window_pos.clone());
                app::set_background_guard_active(keep_hidden);
                let now = Instant::now();
                let w = Worker {
                    d: Driver::new(),
                    rx,
                    tx: etx,
                    status,
                    cache,
                    ready: false,
                    restart_needed,
                    keep_hidden,
                    vdisp,
                    hide_guard: Arc::new(AtomicBool::new(keep_hidden)),
                    saved_window_pos,
                    observer: None,
                    prompted_trust: false,
                    models_loaded: false,
                    watches: HashMap::new(),
                    watch_order: VecDeque::new(),
                    slice_started_at: now,
                    completed_slices: 0,
                    current_slice_label: "idle".into(),
                    cleanup_job: None,
                    ready_since: None,
                    idle_since: Some(now),
                    quota_dirty: true,
                    models_dirty: false,
                    last_status_refresh: now - Duration::from_secs(60),
                    last_obs_tick: now,
                    last_quota_sync: None,
                    last_quota_attempt: None,
                    last_models_sync: None,
                    last_models_attempt: None,
                    last_launch_attempt: None,
                    last_error_at: None,
                    missing_input_since: None,
                    missing_window_since: None,
                    last_window_reopen: None,
                };
                w.run();
            })
            .expect("spawn driver thread");
        (GeminiHandle { tx }, erx)
    }

    fn send(&self, c: Cmd) -> bool {
        self.tx.send(c).is_ok()
    }

    pub async fn send_turn(&self, params: SendTurnParams) -> Result<SendTurnOutcome, String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::SendTurn {
            turn_id: params.turn_id,
            chat_id: params.chat_id,
            text: params.text,
            images: params.images,
            model: params.model,
            cancel: params.cancel,
            submitted_tx: params.submitted_tx,
            reply,
        }) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub fn unwatch(&self, chat_id: &str, turn_id: Option<i64>) {
        self.send(Cmd::Unwatch {
            chat_id: chat_id.into(),
            turn_id,
        });
    }

    pub async fn stop(&self, chat_id: &str) -> Result<(), String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::Stop {
            chat_id: chat_id.into(),
            reply,
        }) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn press_card(
        &self,
        chat_id: &str,
        card_key: &str,
        button_id: &str,
    ) -> Result<(), String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::PressCard {
            chat_id: chat_id.into(),
            card_key: card_key.into(),
            button_id: button_id.into(),
            reply,
        }) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub fn show_window(&self, show: bool) {
        self.send(Cmd::ShowWindow(show));
    }

    pub fn restart(&self) {
        self.send(Cmd::Restart);
    }

    pub async fn refresh_models(&self) -> Result<Vec<String>, String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::RefreshModels(reply)) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn select_model(&self, model: &str) -> Result<String, String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::SelectModel {
            model: model.into(),
            reply,
        }) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn list_chats(&self) -> Result<Vec<SidebarEntry>, String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::ListChats(reply)) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn delete_chat(&self, chat_id: &str) -> Result<(), String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::DeleteChat {
            chat_id: chat_id.into(),
            reply,
        }) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn cleanup_inactive_chats(&self) -> Result<usize, String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::CleanupInactiveChats(reply)) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn selftest(&self) -> Vec<SelfTestItem> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::SelfTest(reply)) {
            return vec![];
        }
        rx.await.unwrap_or_default()
    }

    /// Blocking: used from the app's exit handler.
    pub fn shutdown(&self, quit_gemini: bool) {
        let (done, wait) = mpsc::channel();
        if self.send(Cmd::Shutdown { quit_gemini, done }) {
            let _ = wait.recv_timeout(Duration::from_secs(10));
        }
    }
}

impl Worker {
    fn should_hide(&self) -> bool {
        self.keep_hidden && !self.status.show_window
    }

    fn finish_slice(&mut self, label: impl Into<String>) {
        self.completed_slices = self.completed_slices.saturating_add(1);
        self.current_slice_label = label.into();
    }

    fn sync_scheduler_status(&mut self) {
        self.watch_order
            .retain(|cid| self.watches.contains_key(cid));
        let pending_cleanup = self
            .cleanup_job
            .as_ref()
            .map(|j| j.queue.len())
            .unwrap_or(0);
        if self.watches.is_empty()
            && pending_cleanup == 0
            && self.ready
            && self.current_slice_label.starts_with("observe:")
        {
            self.current_slice_label = "idle".into();
        }
        self.status.scheduler = AxSchedulerStatus {
            mode: "timeSlicedRoundRobin".into(),
            slice_quantum_ms: OBSERVE_SLICE_QUANTUM.as_millis() as u64,
            active_sessions: self.watch_order.len(),
            active_chat_ids: self.watch_order.iter().cloned().collect(),
            current_slice: self.current_slice_label.clone(),
            pending_cleanup,
            completed_slices: self.completed_slices,
        };
    }

    fn persist_cache(&mut self) {
        self.cache.schema_version = RUNTIME_CACHE_SCHEMA_VERSION;
        self.cache.version = self.status.version.clone();
        self.cache.ui_language = self.status.ui_language.clone();
        self.cache.models = self.status.models.clone();
        self.cache.current_model = self.status.current_model.clone();
        self.cache.models_synced_at_ms = self.status.models_synced_at_ms;
        self.cache.account_tier = self.status.account_tier.clone();
        self.cache.quota_details = self.status.quota_details.clone();
        save_runtime_cache(&self.cache);
    }

    fn normalize_observed_task_model(&self, raw_model: &str) -> Option<String> {
        let trimmed = raw_model.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Some(sel) = self.d.sel.as_ref() {
            if sel.is_auto_model(trimmed) {
                return None;
            }
            if self.status.models.iter().any(|m| m == trimmed) {
                return Some(trimmed.to_string());
            }
            if let Some(base) = sel.thinking_variant_base(trimmed, &self.status.models) {
                return Some(base.to_string());
            }
        }
        Some(trimmed.to_string())
    }

    fn resolve_requested_task_model(&self, requested: &str) -> Option<String> {
        let trimmed = requested.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Some(sel) = self.d.sel.as_ref() {
            if sel.is_auto_model(trimmed) {
                log::warn!(
                    "ignoring non-Task-Mode Auto model request '{trimmed}'; using current Task Mode model"
                );
                return None;
            }
            if self.status.models.iter().any(|m| m == trimmed) {
                return Some(trimmed.to_string());
            }
            if let Some(base) = sel.thinking_variant_base(trimmed, &self.status.models) {
                log::warn!(
                    "normalizing thinking-level model request '{trimmed}' to Task Mode base model '{base}'"
                );
                return Some(base.to_string());
            }
        }
        Some(trimmed.to_string())
    }

    fn sync_hide_guard(&mut self) {
        let hide = self.should_hide();
        self.hide_guard.store(hide, Ordering::Release);
        app::set_background_guard_active(hide);
        if !hide {
            self.observer = None;
            return;
        }
        let Some(pid) = app::pid() else {
            self.observer = None;
            return;
        };
        if self.observer.as_ref().map(|o| o.pid()) == Some(pid) {
            return;
        }
        let guard = self.hide_guard.clone();
        let saved = self.saved_window_pos.clone();
        let vd = self.vdisp.clone();
        self.observer = ax::AppObserver::start(pid, move |notif| {
            if !guard.load(Ordering::Acquire) || app::is_menu_interaction_in_flight() {
                return;
            }
            let park_if_escaped = || {
                if vd.is_active() {
                    if !app::is_on_virtual_display(&vd) {
                        app::park_on_virtual_display(&vd, &saved);
                    }
                } else if !app::is_hidden() {
                    app::park_and_hide(&saved);
                }
            };

            if matches!(notif, "AXWindowMoved" | "AXWindowResized") {
                // `OmnichatWindow.makeKeyAndOrderFront` relocates the window onto the mouse's
                // physical display via `setFrame:display:`. Snap it back onto the virtual display
                // immediately; if already inside `vd`, do nothing (avoiding self-trigger loops).
                park_if_escaped();
                let _ = app::restore_focus_if_gemini_active(None);
                return;
            }

            // `AXApplicationActivated` arrives via Mach IPC faster than AppKit updates
            // `NSWorkspace.frontmostApplication()`, so restore focus unconditionally instead of
            // letting a stale frontmost check drop the event.
            let activated = notif == "AXApplicationActivated";
            if activated {
                let _ = app::force_restore_focus(None);
            } else {
                let _ = app::restore_focus_if_gemini_active(None);
            }
            if vd.is_active() {
                app::park_on_virtual_display(&vd, &saved);
            } else {
                app::park_and_hide(&saved);
            }
            // `OmnichatWindow.makeKeyAndOrderFront` often executes its `NSAnimationContext`
            // `setFrame:display:` jump onto the user's cursor screen a few milliseconds AFTER
            // `AXApplicationActivated` / `AXWindowCreated` fires. Poll briefly so both focus and
            // virtual-display placement are re-enforced right after AppKit settles.
            for _ in 0..3 {
                std::thread::sleep(Duration::from_millis(18));
                if !guard.load(Ordering::Acquire) || app::is_menu_interaction_in_flight() {
                    return;
                }
                park_if_escaped();
                let _ = app::restore_focus_if_gemini_active(None);
            }
        });
    }

    fn park_and_hide_if_needed(&mut self) {
        self.sync_hide_guard();
        if !self.should_hide() {
            return;
        }
        if self.vdisp.is_active() {
            app::park_on_virtual_display(&self.vdisp, &self.saved_window_pos);
        } else {
            app::park_and_hide(&self.saved_window_pos);
        }
    }

    fn is_currently_hidden(&self) -> bool {
        if self.vdisp.is_active() {
            app::is_on_virtual_display(&self.vdisp)
        } else {
            app::is_hidden()
        }
    }

    fn delete_chat_guarded(&mut self, chat_id: &str) -> Result<(), String> {
        let restore_cid = self
            .watch_order
            .iter()
            .find(|c| c.as_str() != chat_id)
            .cloned();
        let res = if self.vdisp.is_active() {
            if self.should_hide() {
                app::park_on_virtual_display(&self.vdisp, &self.saved_window_pos);
            }
            self.d
                .delete_chat(chat_id, Some(&self.vdisp))
                .map_err(|e| e.to_string())
        } else {
            let was_guarded = self.should_hide();
            self.hide_guard.store(false, Ordering::Release);
            app::set_background_guard_active(false);
            let mut res = self.d.delete_chat(chat_id, None).map_err(|e| e.to_string());
            if let Err(ref e) = res {
                if was_guarded && !e.contains("侧栏里找不到这个对话") {
                    log::warn!("delete_chat({chat_id}) failed while parked ({e}); retrying with restored window position");
                    app::restore_to_primary_display(None, &self.saved_window_pos);
                    std::thread::sleep(Duration::from_millis(80));
                    res = self.d.delete_chat(chat_id, None).map_err(|e| e.to_string());
                }
            }
            self.park_and_hide_if_needed();
            res
        };
        if let Some(rcid) = restore_cid {
            let _ = self.d.open_chat(&rcid);
        }
        res
    }

    fn compute_quota_state(&self, pane_exhausted: bool, pane_low: bool) -> QuotaState {
        if pane_exhausted {
            return QuotaState::Exhausted;
        }
        if let Some(ref qd) = self.status.quota_details {
            if let Some(pct) = max_pool_percent_used(qd) {
                if pct >= 100 {
                    return QuotaState::Exhausted;
                }
                if pct >= 85 {
                    return QuotaState::Low;
                }
            }
        }
        if pane_low {
            QuotaState::Low
        } else {
            QuotaState::Ok
        }
    }

    fn emit_status(&mut self) {
        self.status.running = app::is_running();
        self.status.virtual_display = self.vdisp.is_active();
        self.status.hidden = self.status.running && self.is_currently_hidden();
        self.sync_scheduler_status();
        let _ = self.tx.send(Event::Status(Box::new(self.status.clone())));
    }

    fn set_phase(&mut self, phase: DriverPhase, message: Option<String>) {
        let changed = self.status.phase != phase || self.status.message != message;
        self.status.phase = phase;
        self.status.message = message;
        if changed {
            self.emit_status();
        }
    }

    fn run(mut self) {
        self.status.installed = self.d.app_path.is_some();
        self.status.version = self.d.app_path.as_deref().and_then(app::version);
        self.emit_status();
        loop {
            if !self.ready {
                self.bootstrap();
                // Keep the health checks current while Gemini is not ready, so the panel shows
                // which check is failing instead of waiting for the first ready snapshot.
                if !self.ready
                    && self.last_status_refresh.elapsed() >= PASSIVE_SYNC_INTERVAL
                    && self.refresh_passive_snapshot()
                {
                    self.emit_status();
                }
            }
            let has_cleanup = self.cleanup_job.is_some();
            let timeout = if !self.ready {
                Duration::from_millis(1000)
            } else if has_cleanup {
                Duration::from_millis(40)
            } else if self.watches.len() >= 2 {
                Duration::from_millis(220)
            } else if self.watches.len() == 1 {
                Duration::from_millis(300)
            } else {
                Duration::from_millis(1200)
            };

            let mut cmds = VecDeque::new();
            match self.rx.recv_timeout(timeout) {
                Ok(cmd) => {
                    cmds.push_back(cmd);
                    while let Ok(c) = self.rx.try_recv() {
                        cmds.push_back(c);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }

            while let Some(cmd) = cmds.pop_front() {
                if self.handle(cmd) {
                    return;
                }
                while let Ok(c) = self.rx.try_recv() {
                    cmds.push_back(c);
                }
                if self.ready
                    && !self.watches.is_empty()
                    && self.last_obs_tick.elapsed() >= Duration::from_millis(450)
                {
                    self.tick();
                }
            }

            if self.ready {
                self.tick();
            }
        }
    }

    fn bootstrap(&mut self) {
        if let Some(t) = self.last_error_at {
            if t.elapsed() < Duration::from_secs(8) {
                return;
            }
        }
        self.bootstrap_step();
        self.last_error_at = (self.status.phase == DriverPhase::Error).then(Instant::now);
    }

    fn cache_matches_current_app(&self) -> bool {
        if self.cache.schema_version != RUNTIME_CACHE_SCHEMA_VERSION
            || self.cache.models.is_empty()
            || self.cache.version.is_none()
            || self.cache.version != self.status.version
            || self.cache.ui_language != self.status.ui_language
        {
            return false;
        }
        if let Some(sel) = self.d.sel.as_ref() {
            let normalized = sel.normalize_task_models(&self.cache.models);
            if normalized.is_empty() || normalized != self.cache.models {
                return false;
            }
        }
        true
    }

    fn bootstrap_step(&mut self) {
        if self.d.app_path.is_none() {
            self.d.app_path = app::app_path();
            self.status.installed = self.d.app_path.is_some();
            if self.d.app_path.is_none() {
                self.set_phase(
                    DriverPhase::GeminiMissing,
                    Some("没有找到 Gemini.app。请先安装 Gemini 桌面版。".into()),
                );
                return;
            }
            self.status.version = self.d.app_path.as_deref().and_then(app::version);
        }
        self.status.ax_trusted = ax::is_trusted();
        if !self.status.ax_trusted {
            if !self.prompted_trust {
                self.prompted_trust = true;
                ax::prompt_trust();
            }
            self.set_phase(
                DriverPhase::NeedsAccessibility,
                Some("dsh-gemini 需要“辅助功能”权限来操作 Gemini。请在“系统设置 › 隐私与安全性 › 辅助功能”中授权。".into()),
            );
            return;
        }
        if self.restart_needed && app::is_running() {
            self.set_phase(
                DriverPhase::Launching,
                Some("正在重启 Gemini 以加载 DSH MCP 工具…".into()),
            );
            app::quit(Duration::from_secs(8));
            std::thread::sleep(Duration::from_millis(800));
        }
        self.restart_needed = false;
        if !app::is_running() {
            if let Some(t) = self.last_launch_attempt {
                if t.elapsed() < Duration::from_secs(5) {
                    return;
                }
            }
            self.last_launch_attempt = Some(Instant::now());
            self.missing_input_since = None;
            self.set_phase(DriverPhase::Launching, Some("正在后台启动 Gemini…".into()));
            if let Err(e) = app::launch_hidden() {
                self.set_phase(DriverPhase::Error, Some(e));
                return;
            }
            let ok = wait_for(Duration::from_secs(40), Duration::from_millis(120), || {
                if !self.d.attach() {
                    return None;
                }
                // Attach AXObserver as soon as Gemini spawns a PID so startup window creation
                // or self-activation is intercepted immediately rather than seconds later.
                self.sync_hide_guard();
                if self.d.main_window().is_some() {
                    self.park_and_hide_if_needed();
                    Some(())
                } else {
                    None
                }
            });
            if ok.is_none() {
                self.set_phase(
                    DriverPhase::Error,
                    Some("Gemini 启动后没有出现主窗口".into()),
                );
                return;
            }
            std::thread::sleep(Duration::from_millis(600));
        }
        if !self.d.attach() {
            return;
        }
        self.park_and_hide_if_needed();
        if self.d.sel.is_none() {
            if let Err(e) = self.d.load_selectors() {
                self.set_phase(DriverPhase::Error, Some(e.to_string()));
                return;
            }
            self.status.ui_language = self.d.sel.as_ref().map(|s| s.lang().to_string());
        }
        let mut pane = match self.d.pane() {
            Ok(p) => p,
            Err(_) => {
                match app::screen_session_state() {
                    app::ScreenSessionState::Locked => {
                        self.set_phase(
                            DriverPhase::Launching,
                            Some("macOS 已锁屏，辅助功能暂时不可用，解锁后自动恢复".into()),
                        );
                        return;
                    }
                    app::ScreenSessionState::DetachedFromConsole => {
                        self.set_phase(
                            DriverPhase::Launching,
                            Some("当前桌面会话未附着控制台，辅助功能暂时不可用".into()),
                        );
                        return;
                    }
                    app::ScreenSessionState::Active => {}
                }
                if ax::was_api_disabled() && !ax::is_trusted() {
                    self.status.ax_trusted = false;
                    self.set_phase(
                        DriverPhase::NeedsAccessibility,
                        Some("辅助功能权限已失效，请在系统设置中重新授权".into()),
                    );
                    return;
                }
                let message = if self.d.main_window().is_none() {
                    "Gemini 没有打开的主窗口，正在后台重新打开…"
                } else {
                    "等待 Gemini 主窗口…"
                };
                self.set_phase(DriverPhase::Launching, Some(message.into()));
                self.reopen_missing_main_window();
                return;
            }
        };
        if !pane.login_needed && pane.input.is_none() {
            if let Some(hydrated) = wait_for(
                Duration::from_millis(2500),
                Duration::from_millis(180),
                || {
                    let p = self.d.pane().ok()?;
                    (p.login_needed || p.input.is_some()).then_some(p)
                },
            ) {
                pane = hydrated;
            }
        }
        let missing_elapsed = if !pane.login_needed && pane.input.is_none() {
            self.missing_input_since
                .get_or_insert_with(Instant::now)
                .elapsed()
        } else {
            self.missing_input_since = None;
            Duration::ZERO
        };
        match classify_composer_readiness(
            pane.login_needed,
            pane.input.is_some(),
            missing_elapsed,
            COMPOSER_HYDRATION_GRACE,
        ) {
            ComposerReadiness::Ready => {}
            ComposerReadiness::Hydrating => {
                self.set_phase(
                    DriverPhase::Launching,
                    Some("正在等待 Gemini 界面加载完成…".into()),
                );
                return;
            }
            ComposerReadiness::NeedsLogin => {
                self.set_phase(
                    DriverPhase::NeedsLogin,
                    Some("Gemini 尚未登录。请显示 Gemini 窗口完成登录。".into()),
                );
                return;
            }
        }
        if let Some(tier) = pane.account_tier {
            self.status.account_tier = Some(tier);
        }
        self.park_and_hide_if_needed();
        if !self.models_loaded {
            if self.cache_matches_current_app() && pane.model.is_some() {
                self.status.models = self.cache.models.clone();
                let pane_task_model = matches!(pane.mode_task, Some((_, true)))
                    .then_some(pane.model.as_ref())
                    .flatten()
                    .and_then(|(_, m)| self.normalize_observed_task_model(m))
                    .filter(|m| self.status.models.contains(m));
                self.status.current_model = pane_task_model
                    .or_else(|| {
                        self.cache
                            .current_model
                            .as_deref()
                            .and_then(|m| self.normalize_observed_task_model(m))
                            .filter(|m| self.status.models.contains(m))
                    })
                    .or_else(|| self.status.models.first().cloned());
                self.status.task_mode_available = Some(true);
                self.models_loaded = true;
                self.last_models_sync = Some(Instant::now());
            } else {
                self.set_phase(
                    DriverPhase::Starting,
                    Some("正在等待 Gemini 加载账号并自动同步模型列表…".into()),
                );
                match self.load_models() {
                    Ok(()) => {}
                    Err(e) => {
                        self.status.task_mode_available = Some(false);
                        self.set_phase(DriverPhase::Error, Some(e));
                        return;
                    }
                }
            }
        }
        let now = Instant::now();
        self.ready = true;
        self.ready_since = Some(now);
        self.idle_since = Some(now);
        self.quota_dirty = true;
        self.status.phase = DriverPhase::Ready;
        self.status.message = None;
        self.finish_slice("idle");
        self.refresh_passive_snapshot();
        self.emit_status();
    }

    fn load_models(&mut self) -> Result<(), String> {
        let already_empty_zero_state = self
            .d
            .pane()
            .ok()
            .map(|p| {
                p.stop.is_none()
                    && p.input.is_some()
                    && p.mode_task.is_some()
                    && (matches!(p.mode_task, Some((_, true))) || p.input_value.trim().is_empty())
            })
            .unwrap_or(false);
        if !already_empty_zero_state {
            self.d.press_new_chat().map_err(|e| e.to_string())?;
        }
        if self.d.ensure_task_mode().is_err() {
            return Err("当前 Gemini 账号无法使用任务模式（新对话里没有“任务”选项）。dsh-gemini 依赖任务模式工作。".into());
        }
        self.status.task_mode_available = Some(true);
        let models = self.d.list_models().map_err(|e| e.to_string())?;
        self.status.models = models;
        self.status.current_model = self
            .d
            .current_model()
            .and_then(|m| self.normalize_observed_task_model(&m))
            .filter(|m| self.status.models.contains(m))
            .or_else(|| self.status.models.first().cloned());
        self.status.models_synced_at_ms = Some(now_ms());
        self.models_loaded = true;
        self.models_dirty = false;
        self.last_models_sync = Some(Instant::now());
        self.finish_slice("modelSync");
        self.persist_cache();
        Ok(())
    }

    /// With the limit reached Gemini still accepts the typed message, then refuses the turn and
    /// leaves a chat that only shows its usage-limit error. Refuse before typing instead, re-reading
    /// Usage Limits first when the last read is stale.
    fn quota_refusal(&mut self) -> Option<String> {
        if self.status.quota != QuotaState::Exhausted {
            return None;
        }
        let synced_recently = |w: &Self| {
            w.last_quota_sync
                .is_some_and(|t| t.elapsed() < QUOTA_REFUSAL_MAX_AGE)
        };
        if !synced_recently(self) {
            self.set_phase(DriverPhase::Busy, Some("正在确认 Gemini 额度…".into()));
            self.run_quota_slice();
            self.set_phase(DriverPhase::Ready, None);
        }
        send_refusal_message(
            self.status.quota,
            synced_recently(self),
            self.status.quota_details.as_ref(),
        )
    }

    fn sync_models_slice(&mut self) -> Result<Vec<String>, String> {
        self.load_models().map(|_| self.status.models.clone())
    }

    fn run_quota_slice(&mut self) {
        self.last_quota_attempt = Some(Instant::now());
        let park = self.should_hide();
        let vd = park.then_some(&self.vdisp);
        match self.d.read_usage_limits(vd, park) {
            Ok(details) => {
                let valid = details.error.is_none()
                    && (!details.pools.is_empty() || details.credits_remaining.is_some());
                if valid {
                    self.quota_dirty = false;
                    self.last_quota_sync = Some(Instant::now());
                }
                self.status.quota_details = Some(details);
                let (pe, pl) = self
                    .d
                    .pane()
                    .map(|p| (p.quota_exhausted, p.quota_low))
                    .unwrap_or((false, false));
                self.status.quota = self.compute_quota_state(pe, pl);
                self.finish_slice("quotaSync");
                self.park_and_hide_if_needed();
                self.persist_cache();
                self.emit_status();
            }
            Err(e) => {
                log::debug!("quota slice deferred: {e}");
                self.finish_slice("quotaSync");
                if self.status.quota_details.is_none() {
                    self.status.quota_details = Some(crate::types::QuotaDetails {
                        synced_at_ms: now_ms(),
                        error: Some(e.to_string()),
                        ..Default::default()
                    });
                    self.emit_status();
                }
                self.park_and_hide_if_needed();
            }
        }
    }

    /// Execute at most ONE chat deletion per scheduler slice so batch cleanup never stalls active sessions.
    fn step_cleanup_slice(&mut self) -> bool {
        let Some(mut job) = self.cleanup_job.take() else {
            return false;
        };
        while let Some(cid) = job.queue.pop_front() {
            if self.watches.contains_key(&cid) {
                continue;
            }
            if self.delete_chat_guarded(&cid).is_ok() {
                job.deleted += 1;
            }
            self.finish_slice(format!("cleanupChat:{cid}"));
            break;
        }
        if job.queue.is_empty() {
            self.refresh_passive_snapshot();
            self.emit_status();
            let _ = job.reply.send(Ok(job.deleted));
        } else {
            self.cleanup_job = Some(job);
            self.emit_status();
        }
        true
    }

    fn not_ready_err(&self) -> String {
        format!(
            "Gemini 尚未就绪：{}",
            self.status
                .message
                .clone()
                .unwrap_or_else(|| format!("{:?}", self.status.phase))
        )
    }

    /// Read-only snapshot (~40ms) updating sidebar chats, active confirmation card, account tier,
    /// MCP config health, and all 12 end-to-end health checks without clicking anything.
    fn refresh_passive_snapshot(&mut self) -> bool {
        let now = now_ms();
        let running = self.d.attach();
        let entries = if running && self.d.sel.is_some() {
            self.d.sidebar()
        } else {
            vec![]
        };

        let chats: Vec<ChatSummary> = entries
            .iter()
            .map(|e| ChatSummary {
                chat_id: e.chat_id.clone(),
                title: e.title.clone(),
                badge: e.badge.as_ref().map(Badge::key_str).map(str::to_string),
                badge_text: e.badge_text.clone(),
                selected: e.selected,
                watched: self.watches.contains_key(&e.chat_id),
            })
            .collect();

        let mut pane_res = self.d.pane();
        if running && pane_res.is_err() && self.reopen_missing_main_window() {
            pane_res = self.d.pane();
        }
        if pane_res.is_ok() {
            self.missing_window_since = None;
        }
        let mut login_lost = false;
        let selected_entry = entries.iter().find(|e| e.selected);
        let selected_is_watched = selected_entry
            .map(|e| self.watches.contains_key(&e.chat_id))
            .unwrap_or(false);
        if let Ok(ref p) = pane_res {
            if p.login_needed {
                login_lost = true;
            }
            if let Some(ref tier) = p.account_tier {
                self.status.account_tier = Some(tier.clone());
            }
            let is_zero_state_task = matches!(p.mode_task, Some((_, true)));
            let is_zero_state_ask =
                matches!(p.mode_ask, Some((_, true))) || matches!(p.mode_task, Some((_, false)));
            if !is_zero_state_ask {
                if let Some((_, ref m)) = p.model {
                    if let Some(norm) = self.normalize_observed_task_model(m) {
                        if is_zero_state_task {
                            if !self.status.models.is_empty() && !self.status.models.contains(&norm)
                            {
                                self.models_dirty = true;
                            }
                            self.status.current_model = Some(norm);
                        } else if selected_is_watched && self.status.models.contains(&norm) {
                            self.status.current_model = Some(norm);
                        }
                    }
                }
            }
            self.status.quota = self.compute_quota_state(p.quota_exhausted, p.quota_low);

            if self.watches.is_empty() {
                self.status.active_card = self.d.active_card_from(p).and_then(|c| {
                    let entry = selected_entry?;
                    Some(card_to_snapshot(
                        &entry.chat_id,
                        Some(entry.title.clone()),
                        &c,
                    ))
                });
            }
        }

        let health = self.build_health_items(running, pane_res.as_ref().ok(), &entries);
        let mcp_cfg = Some(setup::inspect_registration(DEFAULT_SERVER_NAME));

        let changed = self.status.chats != chats
            || self.status.selftest != health
            || self.status.mcp_config != mcp_cfg;

        self.status.chats = chats;
        self.status.chats_synced_at_ms = Some(now);
        self.status.selftest = health;
        self.status.health_synced_at_ms = Some(now);
        self.status.mcp_config = mcp_cfg;
        self.last_status_refresh = Instant::now();

        if login_lost {
            self.ready = false;
            self.set_phase(
                DriverPhase::NeedsLogin,
                Some("Gemini 已退出登录。请显示 Gemini 窗口重新登录。".into()),
            );
            return false;
        }
        changed
    }

    /// Gemini keeps running after its last window closes (the user closed it, or it went away
    /// with a display change), and without a main window nothing can be sent or read. After a
    /// short grace, ask Gemini to reopen one and park it like any other new window.
    /// Returns true once a main window is back.
    fn reopen_missing_main_window(&mut self) -> bool {
        if self.d.main_window().is_some() {
            self.missing_window_since = None;
            return false;
        }
        let since = *self.missing_window_since.get_or_insert_with(Instant::now);
        if since.elapsed() < MISSING_WINDOW_GRACE
            || self
                .last_window_reopen
                .is_some_and(|t| t.elapsed() < WINDOW_REOPEN_BACKOFF)
        {
            return false;
        }
        self.last_window_reopen = Some(Instant::now());
        log::warn!("Gemini is running without a main window; asking it to reopen one");
        if let Err(e) = app::reopen_main_window() {
            log::warn!("{e}");
            return false;
        }
        let reopened = wait_for(Duration::from_secs(3), Duration::from_millis(120), || {
            self.d.main_window().map(|_| ())
        })
        .is_some();
        if reopened {
            self.missing_window_since = None;
            self.park_and_hide_if_needed();
        }
        reopened
    }

    fn build_health_items(
        &self,
        running: bool,
        pane_opt: Option<&ChatPane>,
        entries: &[SidebarEntry],
    ) -> Vec<SelfTestItem> {
        let mut v = Vec::with_capacity(12);
        let mut push = |name: &str, ok: bool, detail: String| {
            v.push(SelfTestItem {
                name: name.into(),
                ok,
                detail,
            })
        };
        let trusted = ax::is_trusted();
        push(
            "辅助功能权限",
            trusted && !ax::was_api_disabled(),
            if !trusted {
                "未授权".into()
            } else if ax::was_api_disabled() {
                "AX 服务暂时不可用（kAXErrorAPIDisabled）".into()
            } else {
                "已授权".into()
            },
        );
        let session_state = app::screen_session_state();
        push(
            "桌面会话 / 锁屏状态",
            session_state == app::ScreenSessionState::Active,
            match session_state {
                app::ScreenSessionState::Active => "已解锁（控制台会话活跃）".into(),
                app::ScreenSessionState::Locked => "已锁屏（锁屏期间 AX 不可用）".into(),
                app::ScreenSessionState::DetachedFromConsole => {
                    "桌面会话未附着控制台（WindowServer 降级）".into()
                }
            },
        );
        push(
            "Gemini 已安装",
            self.d.app_path.is_some(),
            self.d
                .app_path
                .as_ref()
                .map(|p| {
                    format!(
                        "{}（{}）",
                        p.display(),
                        self.status.version.clone().unwrap_or_default()
                    )
                })
                .unwrap_or_else(|| "未找到".into()),
        );
        let vd_detail = match self.vdisp.bounds() {
            Some(b) => format!("已启用（{:.0}×{:.0} @ {:.0},{:.0}）", b.w, b.h, b.x, b.y),
            None => "未启用（回退模式）".into(),
        };
        push("虚拟显示器", self.vdisp.is_active(), vd_detail);
        push(
            "Gemini 正在运行",
            running,
            if running {
                if self.vdisp.is_active() {
                    if app::is_on_virtual_display(&self.vdisp) {
                        "已隔离在虚拟显示器".into()
                    } else {
                        "主屏临时可见".into()
                    }
                } else if app::is_hidden() {
                    "后台已隐藏".into()
                } else {
                    "主屏可见".into()
                }
            } else {
                "未运行".into()
            },
        );
        let lang = self.d.sel.as_ref().map(|s| s.lang().to_string());
        push(
            "识别界面语言",
            lang.is_some(),
            lang.unwrap_or_else(|| "未识别".into()),
        );
        match pane_opt {
            Some(p) => {
                push(
                    "输入框",
                    p.input.is_some(),
                    if p.input.is_some() {
                        "就绪".into()
                    } else {
                        "未找到".into()
                    },
                );
                push(
                    "模型选择器",
                    p.model.is_some(),
                    p.model
                        .as_ref()
                        .map(|m| m.1.clone())
                        .or_else(|| self.status.current_model.clone())
                        .unwrap_or_default(),
                );
                let (send_stop_ok, send_stop_detail) = if p.stop.is_some() {
                    (true, "停止按钮可见（运行中）".into())
                } else if p.send.is_some() {
                    (true, "发送按钮可见".into())
                } else if p.input.is_some() && p.input_value.trim().is_empty() {
                    (true, "空闲（输入内容后显示发送按钮）".into())
                } else {
                    (false, "未找到发送或停止按钮".into())
                };
                push("发送/停止按钮", send_stop_ok, send_stop_detail);
                push(
                    "登录状态",
                    !p.login_needed,
                    if p.login_needed {
                        "需要登录".into()
                    } else {
                        "已登录".into()
                    },
                );
            }
            None => push(
                "Gemini 主窗口",
                false,
                if !running {
                    "Gemini 未运行".into()
                } else if self.d.main_window().is_none() {
                    "没有打开的主窗口，正在后台重新打开".into()
                } else {
                    "未读取到主窗口面板".into()
                },
            ),
        }
        push("侧栏对话列表", running, format!("{} 个对话", entries.len()));
        push(
            "任务模式",
            self.status.task_mode_available == Some(true),
            match self.status.task_mode_available {
                Some(true) => "可用".into(),
                Some(false) => "不可用".into(),
                None => "未检测".into(),
            },
        );
        push(
            "模型列表",
            !self.status.models.is_empty(),
            self.status.models.join("、"),
        );
        v
    }

    fn is_quota_slice_due(&self, busy_with_sessions: bool) -> bool {
        if self.status.show_window {
            return false;
        }
        let backoff_ok = self
            .last_quota_attempt
            .map(|t| t.elapsed() >= QUOTA_RETRY_BACKOFF)
            .unwrap_or(true);
        if !backoff_ok {
            return false;
        }
        if busy_with_sessions {
            // Even when multiple long-running sessions are active, allocate a periodic ~0.8s
            // SettingsWindow quota slice between chat rotations (SettingsWindow does not disturb OmnichatWindow).
            if self.status.quota_details.is_none() {
                return self
                    .ready_since
                    .map(|t| t.elapsed() >= QUOTA_INITIAL_BUSY_DELAY)
                    .unwrap_or(false);
            }
            return self
                .last_quota_sync
                .map(|t| t.elapsed() >= QUOTA_BUSY_REFRESH_INTERVAL)
                .unwrap_or(true);
        }

        let idle_elapsed = self
            .idle_since
            .map(|t| t.elapsed())
            .unwrap_or(Duration::ZERO);
        if idle_elapsed < QUOTA_IDLE_GRACE {
            return false;
        }
        if self.quota_dirty {
            return true;
        }
        self.last_quota_sync
            .map(|t| t.elapsed() >= QUOTA_IDLE_REFRESH_INTERVAL)
            .unwrap_or(true)
    }

    fn maybe_run_idle_background_slices(&mut self) {
        if self.step_cleanup_slice() {
            return;
        }
        if self.status.show_window || !self.watches.is_empty() {
            return;
        }
        if let Ok(p) = self.d.pane() {
            if p.stop.is_some() || p.login_needed {
                return;
            }
        } else {
            return;
        }

        if self.is_quota_slice_due(false) {
            self.run_quota_slice();
            return;
        }

        let idle_elapsed = self
            .idle_since
            .map(|t| t.elapsed())
            .unwrap_or(Duration::ZERO);
        let models_due = if self.models_dirty {
            self.last_models_attempt
                .map(|t| t.elapsed() >= MODELS_RETRY_BACKOFF)
                .unwrap_or(true)
        } else {
            self.last_models_sync
                .map(|t| t.elapsed() >= MODELS_REFRESH_INTERVAL)
                .unwrap_or(false)
        };

        if idle_elapsed >= MODELS_IDLE_GRACE && models_due && self.status.active_card.is_none() {
            self.last_models_attempt = Some(Instant::now());
            if let Ok(models) = self.sync_models_slice() {
                log::info!("time-sliced model sync completed ({} models)", models.len());
                self.park_and_hide_if_needed();
                self.emit_status();
            }
        }
    }

    /// Returns true on shutdown.
    fn handle(&mut self, cmd: Cmd) -> bool {
        match cmd {
            Cmd::SendTurn {
                turn_id,
                chat_id,
                text,
                images,
                model,
                cancel,
                mut submitted_tx,
                reply,
            } => {
                if cancel.load(Ordering::Acquire) {
                    let _ = reply.send(Ok(SendTurnOutcome {
                        submitted: false,
                        chat_id,
                        stopped: true,
                    }));
                    return false;
                }
                if !self.ready {
                    let _ = reply.send(Err(self.not_ready_err()));
                    return false;
                }
                if let Some(message) = self.quota_refusal() {
                    log::warn!("refusing send: Gemini usage limit reached");
                    let _ = reply.send(Err(message));
                    return false;
                }
                self.idle_since = None;
                self.quota_dirty = true;
                self.set_phase(DriverPhase::Busy, Some("正在分时调度发送消息…".into()));
                let requested_model = model
                    .as_deref()
                    .and_then(|m| self.resolve_requested_task_model(m));
                let fallback_current = self
                    .status
                    .current_model
                    .as_deref()
                    .and_then(|m| self.resolve_requested_task_model(m))
                    .filter(|m| self.status.models.is_empty() || self.status.models.contains(m));
                let effective_new_task_model =
                    requested_model.as_deref().or(fallback_current.as_deref());
                let known_chat_for_submit = chat_id.clone();
                let mut notify_submitted = || {
                    if let Some(stx) = submitted_tx.take() {
                        let _ = stx.send(known_chat_for_submit.clone());
                    }
                };
                let res = match &chat_id {
                    None => self.d.new_task_cancellable(
                        &text,
                        &images,
                        effective_new_task_model,
                        &cancel,
                        &mut notify_submitted,
                    ),
                    Some(c) => self.d.send_in_chat_cancellable(
                        c,
                        &text,
                        &images,
                        requested_model.as_deref(),
                        &cancel,
                        &mut notify_submitted,
                    ),
                };
                if let Some(m) = requested_model.or_else(|| {
                    self.d
                        .current_model()
                        .and_then(|cur| self.normalize_observed_task_model(&cur))
                        .filter(|cur| {
                            self.status.models.is_empty() || self.status.models.contains(cur)
                        })
                }) {
                    self.status.current_model = Some(m);
                }
                self.park_and_hide_if_needed();
                self.set_phase(DriverPhase::Ready, None);
                match res {
                    Ok(outcome) => {
                        if outcome.submitted && !outcome.stopped {
                            if let Some(ref cid) = outcome.chat_id {
                                if let Some(prev) =
                                    self.watches.insert(cid.clone(), Watch::new(turn_id, text))
                                {
                                    if prev.turn_id != turn_id {
                                        let _ = self.tx.send(Event::TurnSuperseded {
                                            chat_id: cid.clone(),
                                            turn_id: prev.turn_id,
                                        });
                                    }
                                }
                                // Give the newly submitted session the immediate front observation slice.
                                self.watch_order.retain(|x| x != cid);
                                self.watch_order.push_front(cid.clone());
                                self.slice_started_at = Instant::now();
                                self.finish_slice(format!("sendTurn:{cid}"));
                            }
                        } else if self.watches.is_empty() {
                            self.idle_since = Some(Instant::now());
                        }
                        self.refresh_passive_snapshot();
                        self.emit_status();
                        let _ = reply.send(Ok(outcome));
                    }
                    Err(e) => {
                        if self.watches.is_empty() {
                            self.idle_since = Some(Instant::now());
                        }
                        let (banner, upgrade_banner) = self
                            .d
                            .pane()
                            .map(|p| (self.d.usage_limit_shown(&p), p.upgrade_banner))
                            .unwrap_or((false, false));
                        let raw_err = e.to_string();
                        let message = send_failure_message(
                            &raw_err,
                            banner,
                            upgrade_banner,
                            self.status.quota,
                            self.status.quota_details.as_ref(),
                        );
                        if message != raw_err {
                            log::warn!("send failed while quota is exhausted: {e}");
                            self.quota_dirty = true;
                            if banner && self.status.quota != QuotaState::Exhausted {
                                self.status.quota = QuotaState::Exhausted;
                                self.emit_status();
                            }
                        }
                        let _ = reply.send(Err(message));
                    }
                }
            }
            Cmd::Unwatch { chat_id, turn_id } => {
                let should_remove = match (turn_id, self.watches.get(&chat_id)) {
                    (None, Some(_)) => true,
                    (Some(tid), Some(w)) => w.turn_id == tid,
                    _ => false,
                };
                if should_remove {
                    let was_front = self
                        .watch_order
                        .front()
                        .map(|c| c == &chat_id)
                        .unwrap_or(false);
                    self.watches.remove(&chat_id);
                    self.watch_order.retain(|c| c != &chat_id);
                    if was_front {
                        self.slice_started_at = Instant::now();
                    }
                    if self
                        .status
                        .active_card
                        .as_ref()
                        .map(|c| c.chat_id == chat_id)
                        .unwrap_or(false)
                    {
                        self.status.active_card = None;
                    }
                    self.quota_dirty = true;
                    if self.watches.is_empty() {
                        self.idle_since = Some(Instant::now());
                        self.current_slice_label = "idle".into();
                    }
                    self.refresh_passive_snapshot();
                    self.emit_status();
                }
            }
            Cmd::Stop { chat_id, reply } => {
                let r = if self.ready {
                    let res = self.d.stop(&chat_id).map_err(|e| e.to_string());
                    self.watches.remove(&chat_id);
                    self.watch_order.retain(|c| c != &chat_id);
                    self.quota_dirty = true;
                    self.finish_slice(format!("stop:{chat_id}"));
                    if self.watches.is_empty() {
                        self.idle_since = Some(Instant::now());
                    }
                    self.refresh_passive_snapshot();
                    self.emit_status();
                    res
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::PressCard {
                chat_id,
                card_key,
                button_id,
                reply,
            } => {
                let r = if self.ready {
                    let res = self
                        .d
                        .press_card(&chat_id, &card_key, &button_id)
                        .map_err(|e| e.to_string());
                    if res.is_ok() {
                        self.status.active_card = None;
                        self.quota_dirty = true;
                        self.finish_slice(format!("pressCard:{chat_id}"));
                        self.emit_status();
                    }
                    res
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::ShowWindow(show) => {
                self.status.show_window = show;
                self.sync_hide_guard();
                if show {
                    self.d.close_settings_window();
                    app::restore_to_primary_display(Some(&self.vdisp), &self.saved_window_pos);
                    app::unhide_and_activate();
                } else {
                    self.park_and_hide_if_needed();
                    if self.watches.is_empty() {
                        self.idle_since = Some(Instant::now());
                    }
                }
                self.emit_status();
            }
            Cmd::Restart => {
                self.last_error_at = None;
                self.missing_input_since = None;
                self.ready = false;
                self.models_loaded = false;
                self.restart_needed = true;
                self.quota_dirty = true;
                self.d.sel = None;
                self.watches.clear();
                self.watch_order.clear();
                if let Some(job) = self.cleanup_job.take() {
                    let _ = job.reply.send(Ok(job.deleted));
                }
                self.status.active_card = None;
                let _ = self.tx.send(Event::DriverReset {
                    reason: "Gemini 正在重启".into(),
                });
                self.set_phase(DriverPhase::Launching, Some("正在重启 Gemini…".into()));
            }
            Cmd::RefreshModels(reply) => {
                let r = if self.ready {
                    let r = self.sync_models_slice();
                    self.emit_status();
                    r
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::SelectModel { model, reply } => {
                let r = if !self.ready {
                    Err(self.not_ready_err())
                } else if self
                    .d
                    .sel
                    .as_ref()
                    .map(|s| s.is_auto_model(&model))
                    .unwrap_or(false)
                {
                    Err(format!("任务模式不支持模型选项“{model}”"))
                } else {
                    // Time-sliced model selection: always switch on a clean zero-state Task Mode
                    // composer so `remy_` Task Mode defaults (not Ask Mode defaults) are updated.
                    let target_model = self
                        .resolve_requested_task_model(&model)
                        .unwrap_or_else(|| model.clone());
                    match self
                        .d
                        .ensure_zero_state_task_mode()
                        .map_err(|e| e.to_string())
                    {
                        Ok(()) => match self.d.select_model(&target_model) {
                            Ok(chosen) => {
                                let canonical = self
                                    .normalize_observed_task_model(&chosen)
                                    .unwrap_or_else(|| chosen.clone());
                                self.status.current_model = Some(canonical.clone());
                                let is_variant = self
                                    .d
                                    .sel
                                    .as_ref()
                                    .map(|s| {
                                        s.is_auto_model(&canonical)
                                            || s.thinking_variant_base(
                                                &canonical,
                                                &self.status.models,
                                            )
                                            .is_some()
                                    })
                                    .unwrap_or(false);
                                if !is_variant && !self.status.models.contains(&canonical) {
                                    self.status.models.push(canonical.clone());
                                }
                                self.finish_slice(format!("selectModel:{canonical}"));
                                self.persist_cache();
                                self.park_and_hide_if_needed();
                                self.emit_status();
                                Ok(canonical)
                            }
                            Err(e) => Err(e.to_string()),
                        },
                        Err(e) => Err(e),
                    }
                };
                let _ = reply.send(r);
            }
            Cmd::ListChats(reply) => {
                let r = if self.d.sel.is_some() && self.d.attach() {
                    let list = self.d.sidebar();
                    self.refresh_passive_snapshot();
                    self.emit_status();
                    Ok(list)
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::DeleteChat { chat_id, reply } => {
                let r = if self.ready {
                    self.watches.remove(&chat_id);
                    self.watch_order.retain(|c| c != &chat_id);
                    let res = self.delete_chat_guarded(&chat_id);
                    self.finish_slice(format!("deleteChat:{chat_id}"));
                    self.refresh_passive_snapshot();
                    self.emit_status();
                    res
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::CleanupInactiveChats(reply) => {
                if !self.ready {
                    let _ = reply.send(Err(self.not_ready_err()));
                } else if self.cleanup_job.is_some() {
                    let _ = reply.send(Err("已有批量清理任务正在进行中".into()));
                } else {
                    let queue: VecDeque<String> = self
                        .d
                        .sidebar()
                        .into_iter()
                        .filter(|e| {
                            !self.watches.contains_key(&e.chat_id)
                                && !matches!(
                                    e.badge,
                                    Some(Badge::InProgress) | Some(Badge::NeedsAttention)
                                )
                        })
                        .take(20)
                        .map(|e| e.chat_id)
                        .collect();
                    if queue.is_empty() {
                        let _ = reply.send(Ok(0));
                    } else {
                        self.cleanup_job = Some(CleanupJob {
                            queue,
                            deleted: 0,
                            reply,
                        });
                        // Execute the first 1-chat deletion slice right away; remaining slices
                        // interleave with active session observations in `tick()`.
                        self.step_cleanup_slice();
                    }
                }
            }
            Cmd::SelfTest(reply) => {
                self.refresh_passive_snapshot();
                let items = self.status.selftest.clone();
                self.emit_status();
                let _ = reply.send(items);
            }
            Cmd::Shutdown { quit_gemini, done } => {
                self.hide_guard.store(false, Ordering::Release);
                app::set_background_guard_active(false);
                self.observer = None;
                if let Some(job) = self.cleanup_job.take() {
                    let _ = job.reply.send(Ok(job.deleted));
                }
                if quit_gemini {
                    app::quit(Duration::from_secs(6));
                } else {
                    self.d.close_settings_window();
                    app::restore_to_primary_display(Some(&self.vdisp), &self.saved_window_pos);
                }
                let _ = done.send(());
                return true;
            }
        }
        false
    }

    fn tick(&mut self) {
        self.last_obs_tick = Instant::now();
        if self.should_hide() {
            let _ = app::restore_focus_if_gemini_active(None);
        }
        if !self.d.attach() {
            self.observer = None;
            self.ready = false;
            self.missing_input_since = None;
            self.models_loaded = false;
            self.d.sel = None;
            self.watches.clear();
            self.watch_order.clear();
            if let Some(job) = self.cleanup_job.take() {
                let _ = job.reply.send(Ok(job.deleted));
            }
            self.status.active_card = None;
            let _ = self.tx.send(Event::DriverReset {
                reason: "Gemini 已意外退出，正在重新启动".into(),
            });
            self.set_phase(
                DriverPhase::Launching,
                Some("Gemini 已退出，正在重新启动…".into()),
            );
            return;
        }
        self.sync_hide_guard();
        if self.should_hide() && !self.is_currently_hidden() {
            self.park_and_hide_if_needed();
        }

        // Periodic passive health & sidebar snapshot (~40ms, runs in both idle and active modes).
        if self.last_status_refresh.elapsed() >= PASSIVE_SYNC_INTERVAL {
            let prev_model = self.status.current_model.clone();
            let prev_quota = self.status.quota;
            let prev_card = self.status.active_card.clone();
            let changed = self.refresh_passive_snapshot();
            if !self.ready {
                return;
            }
            if changed
                || self.status.current_model != prev_model
                || self.status.quota != prev_quota
                || self.status.active_card != prev_card
            {
                self.emit_status();
            }
        }

        if self.watches.is_empty() {
            self.idle_since.get_or_insert_with(Instant::now);
            self.maybe_run_idle_background_slices();
            return;
        }

        // Active multi-session scheduling:
        self.idle_since = None;
        self.quota_dirty = true;

        let entries = self.d.sidebar();
        let slice_elapsed = self.slice_started_at.elapsed();
        let Some((target_cid, rotated)) = pick_round_robin_chat(
            &mut self.watch_order,
            &self.watches,
            &entries,
            slice_elapsed,
            OBSERVE_SLICE_QUANTUM,
        ) else {
            return;
        };

        let quantum_boundary = rotated || slice_elapsed >= OBSERVE_SLICE_QUANTUM;
        if quantum_boundary {
            self.slice_started_at = Instant::now();
            // Interleave 1 non-session slice (1 pending chat cleanup OR 1 due quota read) cleanly
            // at quantum boundaries (even when only 1 session is active) so neither starves.
            if !self.step_cleanup_slice() && self.is_quota_slice_due(true) {
                self.run_quota_slice();
            }
        }

        let displayed = entries
            .iter()
            .find(|e| e.selected)
            .map(|e| e.chat_id.as_str());
        let on_target = if displayed == Some(target_cid.as_str()) {
            true
        } else {
            self.d.open_chat(&target_cid).is_ok()
        };

        if on_target {
            self.finish_slice(format!("observe:{target_cid}"));
            self.observe(&target_cid, &entries);
            if rotated {
                self.emit_status();
            }
        }
    }

    fn observe(&mut self, chat_id: &str, entries: &[SidebarEntry]) {
        let Some(w) = self.watches.get(chat_id) else {
            return;
        };
        let expect = norm(&w.expect);
        let expect_head: String = expect.chars().take(120).collect();
        let watch_age = w.since.elapsed();
        let Ok(pane) = self.d.pane() else {
            if ax::was_api_disabled() && !ax::is_trusted() {
                self.status.ax_trusted = false;
                self.set_phase(
                    DriverPhase::NeedsAccessibility,
                    Some("辅助功能权限已失效，请在系统设置中重新授权".into()),
                );
            }
            return;
        };
        let sidebar_entry = entries.iter().find(|e| e.chat_id == chat_id);
        let sidebar_badge = sidebar_entry.and_then(|e| e.badge.as_ref());
        let running = pane.stop.is_some() || matches!(sidebar_badge, Some(Badge::InProgress));
        let rows = match self.d.transcript_from(&pane, 6) {
            Ok(r) => r,
            Err(_) => return,
        };
        let user_idx = rows.iter().rposition(|r| match r {
            Row::User(t) => {
                let n = norm(t);
                if n.is_empty() || expect_head.is_empty() {
                    return false;
                }
                let n_head: String = n.chars().take(120).collect();
                n.starts_with(&expect_head) || (n_head.len() >= 16 && expect.starts_with(&n_head))
            }
            _ => false,
        });
        let (user_seen, row) = match user_idx {
            Some(i) => (
                true,
                rows[i + 1..].iter().find_map(|r| match r {
                    Row::Assistant(a) => Some(a.clone()),
                    _ => None,
                }),
            ),
            None => (false, None),
        };
        // Gemini's refusal error and banner arrive as rows after the user's message.
        let limit_shown = pane.quota_exhausted
            || (watch_age >= USAGE_LIMIT_NOTICE_GRACE
                && user_idx
                    .is_some_and(|i| rows[i + 1..].iter().any(|r| matches!(r, Row::UsageLimit))));

        let chat_title = sidebar_entry.map(|e| e.title.clone());
        let next_card = row
            .as_ref()
            .and_then(|r| r.card.as_ref())
            .map(|c| card_to_snapshot(chat_id, chat_title.clone(), c));
        if self.status.active_card != next_card {
            let should_update = next_card.is_some()
                || self
                    .status
                    .active_card
                    .as_ref()
                    .map(|c| c.chat_id == chat_id)
                    .unwrap_or(false);
            if should_update {
                self.status.active_card = next_card;
                self.emit_status();
            }
        }

        if limit_shown {
            self.quota_dirty = true;
            if self.status.quota != QuotaState::Exhausted {
                self.status.quota = QuotaState::Exhausted;
                self.emit_status();
            }
        }
        let h = hash_obs(running, user_seen, limit_shown, chat_title.as_deref(), &row);
        let w = self.watches.get_mut(chat_id).unwrap();
        if matches!(sidebar_badge, Some(Badge::Ready)) {
            w.ready_harvested = true;
        }
        w.card_seen = row.as_ref().and_then(|r| r.card.as_ref()).map(|c| c.key());
        let finished_settling = !running && row.as_ref().is_some_and(|r| r.finished);
        let min_reemit = if finished_settling {
            Duration::from_millis(250)
        } else {
            Duration::from_secs(5)
        };
        if h == w.last_hash && w.last_emit.elapsed() < min_reemit {
            return;
        }
        w.last_hash = h;
        w.last_emit = Instant::now();
        let turn_id = w.turn_id;
        let _ = self.tx.send(Event::Observation {
            chat_id: chat_id.to_string(),
            turn_id,
            chat_title,
            running,
            user_seen,
            quota_exhausted: limit_shown,
            row: row.map(Box::new),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_send_under_exhausted_quota_reports_the_quota_failure() {
        let ui_error = "输入框内容没有更新";
        let msg =
            |err, banner, upgrade, quota| send_failure_message(err, banner, upgrade, quota, None);
        assert!(msg(ui_error, false, false, QuotaState::Exhausted).contains("额度已用完"));
        assert!(msg(ui_error, true, false, QuotaState::Ok).contains("额度已用完"));
        assert!(msg("发送按钮不可用", false, true, QuotaState::Ok).contains("升级套餐"));
        assert_eq!(msg(ui_error, false, false, QuotaState::Low), ui_error);
        assert_eq!(msg(ui_error, false, false, QuotaState::Ok), ui_error);
        // Missing-chat and model errors must NOT be masked so `isMissingChatError` recovery works.
        let missing_chat = "无法在 Gemini 中打开对话 chat_123";
        assert_eq!(
            msg(missing_chat, true, false, QuotaState::Exhausted),
            missing_chat
        );
        let bad_model = "Gemini 里没有名为“foo”的模型";
        assert_eq!(
            msg(bad_model, false, false, QuotaState::Exhausted),
            bad_model
        );
    }

    #[test]
    fn send_is_refused_up_front_only_on_a_recent_read_of_exhausted_pools() {
        use crate::types::QuotaPool;
        let details = |five_hour: u8| QuotaDetails {
            pools: vec![
                QuotaPool {
                    kind: QuotaPoolKind::FiveHour,
                    title: "当前用量".into(),
                    percent_used: five_hour,
                    percent_remaining: 100 - five_hour,
                    reset_text: Some("重置时间：20:02".into()),
                },
                QuotaPool {
                    kind: QuotaPoolKind::Weekly,
                    title: "每周限额".into(),
                    percent_used: 15,
                    percent_remaining: 85,
                    reset_text: None,
                },
            ],
            ..Default::default()
        };
        let exhausted = details(100);
        let refusal = send_refusal_message(QuotaState::Exhausted, true, Some(&exhausted)).unwrap();
        assert!(refusal.contains("额度已用完"));
        assert!(refusal.contains("20:02"));
        // A stale read, a failed read, or pools that have reset all let the send through.
        assert!(send_refusal_message(QuotaState::Exhausted, false, Some(&exhausted)).is_none());
        let failed = QuotaDetails {
            error: Some("Usage Limits 没有加载".into()),
            ..exhausted.clone()
        };
        assert!(send_refusal_message(QuotaState::Exhausted, true, Some(&failed)).is_none());
        assert!(send_refusal_message(QuotaState::Exhausted, true, Some(&details(40))).is_none());
        // A banner alone (state Exhausted, pools fine) or no read at all never blocks.
        assert!(send_refusal_message(QuotaState::Exhausted, true, None).is_none());
        assert!(send_refusal_message(QuotaState::Ok, true, Some(&exhausted)).is_none());
    }

    #[test]
    fn round_robin_scheduler_rotates_quantum_and_preempts_urgent_badges() {
        let mut watches = HashMap::new();
        watches.insert("chat_a".to_string(), Watch::new(1, "prompt a".into()));
        watches.insert("chat_b".to_string(), Watch::new(2, "prompt b".into()));
        watches.insert("chat_c".to_string(), Watch::new(3, "prompt c".into()));

        let mut order = VecDeque::from([
            "chat_a".to_string(),
            "chat_b".to_string(),
            "chat_c".to_string(),
        ]);

        let entries_in_progress = vec![
            SidebarEntry {
                chat_id: "chat_a".into(),
                title: "A".into(),
                badge: Some(Badge::InProgress),
                badge_text: None,
                selected: true,
            },
            SidebarEntry {
                chat_id: "chat_b".into(),
                title: "B".into(),
                badge: Some(Badge::InProgress),
                badge_text: None,
                selected: false,
            },
            SidebarEntry {
                chat_id: "chat_c".into(),
                title: "C".into(),
                badge: Some(Badge::InProgress),
                badge_text: None,
                selected: false,
            },
        ];

        // Within quantum (< 950ms): stays on chat_a without unnecessary tab switch.
        let (pick1, rot1) = pick_round_robin_chat(
            &mut order,
            &watches,
            &entries_in_progress,
            Duration::from_millis(300),
            OBSERVE_SLICE_QUANTUM,
        )
        .unwrap();
        assert_eq!(pick1, "chat_a");
        assert!(!rot1);

        // Quantum expired (>= 950ms): rotates fairly to chat_b, moving chat_a to tail.
        let (pick2, rot2) = pick_round_robin_chat(
            &mut order,
            &watches,
            &entries_in_progress,
            Duration::from_millis(1000),
            OBSERVE_SLICE_QUANTUM,
        )
        .unwrap();
        assert_eq!(pick2, "chat_b");
        assert!(rot2);
        assert_eq!(
            order.iter().cloned().collect::<Vec<_>>(),
            vec!["chat_b", "chat_c", "chat_a"]
        );

        // Urgent NeedsAttention on chat_a preempts even before chat_b's quantum expires.
        let mut entries_urgent = entries_in_progress.clone();
        entries_urgent[0].badge = Some(Badge::NeedsAttention);
        let (pick3, rot3) = pick_round_robin_chat(
            &mut order,
            &watches,
            &entries_urgent,
            Duration::from_millis(150),
            OBSERVE_SLICE_QUANTUM,
        )
        .unwrap();
        assert_eq!(pick3, "chat_a");
        assert!(rot3);
        assert_eq!(order.front().map(String::as_str), Some("chat_a"));
    }

    #[test]
    fn runtime_cache_schema_upgrade_clears_polluted_pre_v2_models_preserving_quota() {
        use crate::types::{sanitize_loaded_runtime_cache, QuotaDetails};

        let legacy = RuntimeCache {
            schema_version: 0,
            version: Some("1.153.4.1690".into()),
            ui_language: Some("zh_CN".into()),
            models: vec![
                "Carbon".into(),
                "Carbon 中".into(),
                "Carbon 高".into(),
                "自动".into(),
            ],
            current_model: Some("自动".into()),
            models_synced_at_ms: Some(1796780479986),
            account_tier: Some("Ultra".into()),
            quota_details: Some(QuotaDetails {
                pools: vec![],
                credits_remaining: Some(100),
                credits_text: Some("剩余点数：100".into()),
                source_updated_text: None,
                synced_at_ms: 1796781651555,
                error: None,
            }),
        };

        let sanitized = sanitize_loaded_runtime_cache(legacy);
        assert!(sanitized.models.is_empty());
        assert!(sanitized.current_model.is_none());
        assert!(sanitized.models_synced_at_ms.is_none());
        assert_eq!(sanitized.account_tier.as_deref(), Some("Ultra"));
        assert_eq!(
            sanitized.quota_details.and_then(|q| q.credits_remaining),
            Some(100)
        );
    }

    #[test]
    fn composer_readiness_defers_needs_login_while_window_hydrates() {
        // Explicit Sign-In button immediately enters NeedsLogin without waiting for grace.
        assert_eq!(
            classify_composer_readiness(true, false, Duration::ZERO, COMPOSER_HYDRATION_GRACE),
            ComposerReadiness::NeedsLogin
        );
        // Composer input mounted -> Ready.
        assert_eq!(
            classify_composer_readiness(false, true, Duration::ZERO, COMPOSER_HYDRATION_GRACE),
            ComposerReadiness::Ready
        );
        // Transient missing input during startup hydration stays in Hydrating (no panel focus steal).
        assert_eq!(
            classify_composer_readiness(
                false,
                false,
                Duration::from_secs(3),
                COMPOSER_HYDRATION_GRACE
            ),
            ComposerReadiness::Hydrating
        );
        // Persistent missing input past grace escalates to NeedsLogin.
        assert_eq!(
            classify_composer_readiness(
                false,
                false,
                COMPOSER_HYDRATION_GRACE,
                COMPOSER_HYDRATION_GRACE
            ),
            ComposerReadiness::NeedsLogin
        );
    }
}
