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
    RuntimeCache, SelfTestItem, SendTurnOutcome,
};

/// Fair viewport time slice per active session when 2+ sessions run concurrently.
const OBSERVE_SLICE_QUANTUM: Duration = Duration::from_millis(1800);
/// Minimum cooldown before a `NeedsAttention` chat without a parsed card may preempt again,
/// preventing starvation of sibling watched chats when the badge lingers or `open_chat` fails.
const ATTENTION_PREEMPT_COOLDOWN: Duration = Duration::from_secs(5);
const PASSIVE_SYNC_INTERVAL: Duration = Duration::from_secs(5);
/// How long Gemini may run without a main window before the daemon reopens one.
const MISSING_WINDOW_GRACE: Duration = Duration::from_secs(2);
/// Minimum spacing between reopen attempts.
const WINDOW_REOPEN_BACKOFF: Duration = Duration::from_secs(10);
const QUOTA_IDLE_GRACE: Duration = Duration::from_secs(15);
const QUOTA_IDLE_REFRESH_INTERVAL: Duration = Duration::from_secs(300);
const QUOTA_RETRY_BACKOFF: Duration = Duration::from_secs(25);
/// A send is refused on exhausted pools only if they were read this recently; older reads are
/// refreshed first.
const QUOTA_REFUSAL_MAX_AGE: Duration = Duration::from_secs(60);
/// A usage-limit row after the user's message counts only this long after the send, so a banner
/// left over from before a reset can't fail the turn before Gemini starts running.
const USAGE_LIMIT_NOTICE_GRACE: Duration = Duration::from_secs(2);
const MODELS_IDLE_GRACE: Duration = Duration::from_secs(10);
const MODELS_RETRY_BACKOFF: Duration = Duration::from_secs(60);
/// Grace period during cold launch/restart while Gemini's SwiftUI window has mounted its frame
/// (`AXStandardWindow`) without a Sign-In button, before treating a missing composer `AXTextArea`
/// as `DriverPhase::NeedsLogin` (preventing false foreground popups of the DeepGemini panel).
const COMPOSER_HYDRATION_GRACE: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ComposerReadiness {
    Ready,
    Hydrating,
    NeedsLogin,
}

pub(super) fn classify_composer_readiness(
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
        expected_turn_id: Option<i64>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    PressCard {
        chat_id: String,
        card_key: String,
        button_id: String,
        expected_turn: Option<i64>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    ShowWindow {
        show: bool,
        reply: Option<oneshot::Sender<()>>,
    },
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
    CleanupInactiveChats {
        extra_dsh_chat_ids: Vec<String>,
        reply: oneshot::Sender<Result<usize, String>>,
    },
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
    WatchStalled {
        turn_id: i64,
        reason: String,
    },
    DriverReset {
        reason: String,
    },
}

pub(super) struct Watch {
    turn_id: i64,
    expect: String,
    /// Number of `Row::User` rows already present in the transcript before this turn was sent.
    prior_user_rows: usize,
    /// Total raw `AXRow` count in the transcript table before this turn was sent.
    prior_raw_rows: usize,
    since: Instant,
    last_hash: u64,
    last_emit: Instant,
    /// Key of the confirmation card already reported for this chat, if any.
    card_seen: Option<String>,
    /// True once a background `Ready` transition has been visited and observed.
    ready_harvested: bool,
    final_observed: bool,
    recheck_final: bool,
    /// Timestamp of the last urgent `NeedsAttention` preemption or unresolved visit,
    /// rate-limiting repeated preemptions so sibling chats are never starved.
    last_attention_preempt: Option<Instant>,
    /// Timestamp of the last stall diagnostic warning emitted for this watch.
    last_stall_warn: Option<Instant>,
    /// Start of the current continuous `!user_seen && !running` stall window with unchanged `raw_rows`.
    stall_unseen_since: Option<Instant>,
    /// Last `raw_row_count` observed during a `!user_seen && !running` stall window.
    stall_last_raw_rows: Option<usize>,
    /// True once a forced sidebar refresh + `open_chat` recovery has been attempted for this stall.
    stall_reopen_attempted: bool,
    /// Authoritative full Markdown harvested once via Gemini's response Copy button when a turn
    /// finished as plain rich text (without a `~~~~dsh-md` envelope).
    copied_markdown: Option<String>,
    /// Ensures the Copy-button harvest runs at most once per watched turn.
    copy_attempted: bool,
}

impl Watch {
    fn new(turn_id: i64, expect: String) -> Watch {
        Watch {
            turn_id,
            expect,
            prior_user_rows: 0,
            prior_raw_rows: 0,
            since: Instant::now(),
            last_hash: 0,
            last_emit: Instant::now(),
            card_seen: None,
            ready_harvested: false,
            final_observed: false,
            recheck_final: false,
            last_attention_preempt: None,
            last_stall_warn: None,
            stall_unseen_since: None,
            stall_last_raw_rows: None,
            stall_reopen_attempted: false,
            copied_markdown: None,
            copy_attempted: false,
        }
    }

    fn with_prior_transcript(mut self, prior_user_rows: usize, prior_raw_rows: usize) -> Self {
        self.prior_user_rows = prior_user_rows;
        self.prior_raw_rows = prior_raw_rows;
        self
    }
}

pub(super) struct CleanupJob {
    queue: VecDeque<String>,
    deleted: usize,
    reply: oneshot::Sender<Result<usize, String>>,
}

/// True when `error` came from Gemini's composer rejecting input or refusing submission,
/// as opposed to navigation / missing-chat / model-lookup failures.
pub(super) fn is_composer_send_blocked_error(error: &str) -> bool {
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
pub(super) fn send_failure_message(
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
pub(super) fn max_pool_percent_used(qd: &QuotaDetails) -> Option<u8> {
    qd.pools
        .iter()
        .filter(|p| matches!(p.kind, QuotaPoolKind::FiveHour | QuotaPoolKind::Weekly))
        .map(|p| p.percent_used)
        .max()
        .or_else(|| qd.pools.iter().map(|p| p.percent_used).max())
}

/// Error for refusing a send up front: only when the limit is reached according to a Usage
/// Limits read from the last `QUOTA_REFUSAL_MAX_AGE`, so a limit that has reset never blocks.
pub(super) fn send_refusal_message(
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
pub(super) fn pick_round_robin_chat(
    watch_order: &mut VecDeque<String>,
    watches: &mut HashMap<String, Watch>,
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
                Some(Badge::NeedsAttention) => {
                    w.card_seen.is_none()
                        && w.last_attention_preempt
                            .is_none_or(|t| t.elapsed() >= ATTENTION_PREEMPT_COOLDOWN)
                }
                Some(Badge::Ready) => {
                    !w.ready_harvested && w.since.elapsed() >= Duration::from_secs(2)
                }
                _ => false,
            };
            is_urgent.then_some((idx, matches!(badge, Some(Badge::NeedsAttention))))
        });

    if let Some((idx, is_attention)) = urgent_idx {
        if let Some(urgent_cid) = watch_order.remove(idx) {
            if is_attention {
                if let Some(w) = watches.get_mut(&urgent_cid) {
                    w.last_attention_preempt = Some(Instant::now());
                }
            }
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
    window_ctrl: Arc<WindowControl>,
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
    last_models_attempt: Option<Instant>,
    last_launch_attempt: Option<Instant>,
    last_error_at: Option<Instant>,
    missing_input_since: Option<Instant>,
    missing_window_since: Option<Instant>,
    last_window_reopen: Option<Instant>,
    /// Consecutive observation ticks with no content change (drives adaptive poll backoff).
    unchanged_obs_ticks: u8,
}

pub(super) fn cmd_priority(cmd: &Cmd) -> u8 {
    match cmd {
        Cmd::ShowWindow { .. } => 0,
        Cmd::PressCard { .. } | Cmd::Stop { .. } | Cmd::Restart => 1,
        Cmd::SendTurn { .. } | Cmd::Unwatch { .. } => 2,
        Cmd::RefreshModels(_)
        | Cmd::SelectModel { .. }
        | Cmd::ListChats(_)
        | Cmd::DeleteChat { .. }
        | Cmd::CleanupInactiveChats { .. }
        | Cmd::SelfTest(_)
        | Cmd::Shutdown { .. } => 3,
    }
}

pub(super) fn pop_highest_priority_cmd(cmds: &mut VecDeque<Cmd>) -> Option<Cmd> {
    let best_idx = cmds
        .iter()
        .enumerate()
        .min_by_key(|(_, c)| cmd_priority(c))
        .map(|(i, _)| i)?;
    cmds.remove(best_idx)
}

pub(super) fn norm(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(super) fn hash_obs(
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

pub(super) fn card_to_snapshot(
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

pub(super) struct WindowControl {
    pub(super) keep_hidden: bool,
    pub(super) vdisp: VirtualDisplayHandle,
    pub(super) desired_show: AtomicBool,
    pub(super) hide_guard: Arc<AtomicBool>,
    pub(super) saved_window_pos: Arc<Mutex<Option<(f64, f64)>>>,
    pub(super) op_lock: Mutex<()>,
}

impl WindowControl {
    pub(super) fn apply_visibility(&self, show: bool) {
        self.desired_show.store(show, Ordering::Release);
        if show {
            // Disarm background guard immediately so AppObserver / FocusPreserver stop pulling
            // Gemini back onto the virtual display while we bring it forward.
            self.hide_guard.store(false, Ordering::Release);
            app::set_background_guard_active(false);
        }
        let _op = self.op_lock.lock();
        let target_show = self.desired_show.load(Ordering::Acquire);
        if target_show {
            self.hide_guard.store(false, Ordering::Release);
            app::set_background_guard_active(false);
            if app::is_running() {
                app::show_and_activate_main_window(Some(&self.vdisp), &self.saved_window_pos);
            }
        } else if self.keep_hidden {
            // Keep hide_guard disarmed while moving windows to the virtual display so our own
            // AXWindowMoved / AXWindowResized notifications never trigger AppObserver lock contention.
            self.hide_guard.store(false, Ordering::Release);
            app::set_background_guard_active(false);
            if app::is_running() {
                if self.vdisp.is_active() {
                    app::park_on_virtual_display(&self.vdisp, &self.saved_window_pos);
                } else {
                    app::park_and_hide(&self.saved_window_pos);
                }
            }
            if !self.desired_show.load(Ordering::Acquire) {
                self.hide_guard.store(true, Ordering::Release);
                app::set_background_guard_active(true);
            }
        }
    }
}

#[derive(Clone)]
pub struct GeminiHandle {
    tx: mpsc::Sender<Cmd>,
    window_ctrl: Option<Arc<WindowControl>>,
}

pub(super) fn closed<T>() -> Result<T, String> {
    Err("Gemini 驱动线程已退出".into())
}

impl GeminiHandle {
    #[cfg(test)]
    pub fn detached_for_test() -> GeminiHandle {
        let (tx, _rx) = mpsc::channel();
        GeminiHandle {
            tx,
            window_ctrl: None,
        }
    }

    #[cfg(test)]
    pub fn with_receiver_for_test() -> (GeminiHandle, mpsc::Receiver<Cmd>) {
        let (tx, rx) = mpsc::channel();
        let handle = GeminiHandle {
            tx,
            window_ctrl: None,
        };
        (handle, rx)
    }

    pub fn spawn(
        restart_needed: bool,
        keep_hidden: bool,
        vdisp: VirtualDisplayHandle,
    ) -> (GeminiHandle, tmpsc::UnboundedReceiver<Event>) {
        let (tx, rx) = mpsc::channel();
        let (etx, erx) = tmpsc::unbounded_channel();
        let cache = load_runtime_cache();
        let saved_window_pos = Arc::new(Mutex::new(cache.saved_window_pos));
        let hide_guard = Arc::new(AtomicBool::new(keep_hidden));
        let window_ctrl = Arc::new(WindowControl {
            keep_hidden,
            vdisp: vdisp.clone(),
            desired_show: AtomicBool::new(false),
            hide_guard: hide_guard.clone(),
            saved_window_pos: saved_window_pos.clone(),
            op_lock: Mutex::new(()),
        });
        let worker_ctrl = window_ctrl.clone();
        let worker_saved_pos = saved_window_pos.clone();
        let worker_hide_guard = hide_guard.clone();
        let worker_vdisp = vdisp.clone();
        std::thread::Builder::new()
            .name("gemini-driver".into())
            .spawn(move || {
                let status = GeminiStatus {
                    keep_hidden,
                    virtual_display: worker_vdisp.is_active(),
                    models: cache.models.clone(),
                    current_model: cache.current_model.clone(),
                    models_synced_at_ms: cache.models_synced_at_ms,
                    account_tier: cache.account_tier.clone(),
                    quota_details: cache.quota_details.clone(),
                    mcp_config: Some(setup::inspect_registration(DEFAULT_SERVER_NAME)),
                    scheduler: AxSchedulerStatus::default(),
                    ..Default::default()
                };
                app::set_background_park_context(worker_vdisp.clone(), worker_saved_pos.clone());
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
                    vdisp: worker_vdisp,
                    window_ctrl: worker_ctrl,
                    hide_guard: worker_hide_guard,
                    saved_window_pos: worker_saved_pos,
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
                    last_models_attempt: None,
                    last_launch_attempt: None,
                    last_error_at: None,
                    missing_input_since: None,
                    missing_window_since: None,
                    last_window_reopen: None,
                    unchanged_obs_ticks: 0,
                };
                w.run();
            })
            .expect("spawn driver thread");
        (
            GeminiHandle {
                tx,
                window_ctrl: Some(window_ctrl),
            },
            erx,
        )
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
        self.stop_if_turn(chat_id, None).await
    }

    pub async fn stop_if_turn(
        &self,
        chat_id: &str,
        expected_turn_id: Option<i64>,
    ) -> Result<(), String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::Stop {
            chat_id: chat_id.into(),
            expected_turn_id,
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
        expected_turn: Option<i64>,
    ) -> Result<(), String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::PressCard {
            expected_turn,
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
        if let Some(ctrl) = self.window_ctrl.clone() {
            ctrl.desired_show.store(show, Ordering::Release);
            if show {
                ctrl.hide_guard.store(false, Ordering::Release);
                app::set_background_guard_active(false);
            }
            let _ = std::thread::Builder::new()
                .name("gemini-window-toggle".into())
                .spawn(move || {
                    objc2::rc::autoreleasepool(|_| ctrl.apply_visibility(show));
                });
            self.send(Cmd::ShowWindow { show, reply: None });
            return;
        }
        self.send(Cmd::ShowWindow { show, reply: None });
    }

    pub async fn show_window_wait(&self, show: bool) {
        if let Some(ctrl) = self.window_ctrl.clone() {
            let _ = tokio::task::spawn_blocking(move || {
                objc2::rc::autoreleasepool(|_| ctrl.apply_visibility(show));
            })
            .await;
            self.send(Cmd::ShowWindow { show, reply: None });
            return;
        }
        let (reply, rx) = oneshot::channel();
        if self.send(Cmd::ShowWindow {
            show,
            reply: Some(reply),
        }) {
            let _ = rx.await;
        }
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

    pub async fn cleanup_inactive_chats(
        &self,
        extra_dsh_chat_ids: Vec<String>,
    ) -> Result<usize, String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::CleanupInactiveChats {
            extra_dsh_chat_ids,
            reply,
        }) {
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

mod bootstrap;
mod commands;
mod runtime;

#[cfg(test)]
mod tests;
