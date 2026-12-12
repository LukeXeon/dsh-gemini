use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use deepgemini_xpc::{PeerDisconnectHook, XpcRequest, XpcRequestHandler, XpcStreamSender};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::{mpsc, oneshot, watch};

use crate::gemini::setup::{self, DEFAULT_SERVER_NAME};
use crate::gemini::worker::{Event as DriverEvent, GeminiHandle, SendTurnParams};
use crate::types::{
    load_token_usage_file, now_ms, quota_exhausted_message, save_token_usage_file,
    ConfirmButtonEvent, ConfirmCardEvent, GeminiStatus, QuotaState, RegisterMcpRequest,
    RegisterMcpResponse, SelectModelRequest, SendTurnOutcome, SendTurnRequest, StreamEvent,
    WindowRequest,
};

/// Fallback idle timeout (when Gemini has not emitted an explicit `finished` marker yet).
/// Kept well above transient UI redraw / MCP approval gaps so multi-step tool loops are not cut short.
const IDLE_FALLBACK_WITH_ROW: Duration = Duration::from_secs(12);
const IDLE_FALLBACK_WITHOUT_ROW: Duration = Duration::from_secs(20);
const MIN_TURN_AGE_WITH_ROW: Duration = Duration::from_secs(5);
const MIN_TURN_AGE_WITHOUT_ROW: Duration = Duration::from_secs(8);
/// Require `finished && !running` with unchanged markdown for this window before emitting `Done`,
/// preventing tail truncation if SwiftUI mounts the action bar slightly before final text flushes.
const FINISHED_STABILIZATION_WINDOW: Duration = Duration::from_millis(650);
const MAX_CONCURRENT_ACTIVE_TURNS: usize = 12;
const MAX_RETAINED_TURN_CONTROLS: usize = 256;

pub(super) struct ActiveTurn {
    pub(super) tx: mpsc::UnboundedSender<StreamEvent>,
    pub(super) chat_id: String,
    pub(super) last_chat_title: Option<String>,
    pub(super) last_markdown: String,
    pub(super) last_markdown_authoritative: bool,
    pub(super) last_obs_fingerprint: u64,
    pub(super) idle_since: Option<Instant>,
    pub(super) finished_since: Option<Instant>,
    pub(super) user_seen: bool,
    pub(super) started_at: Instant,
}

pub(super) struct TurnControl {
    pub(super) cancel: Arc<AtomicBool>,
    pub(super) submitted: AtomicBool,
    pub(super) finished_normally: AtomicBool,
    pub(super) stopped_once: AtomicBool,
    pub(super) chat_id: Mutex<Option<String>>,
    pub(super) settled_tx: watch::Sender<Option<Result<SendTurnOutcome, String>>>,
    pub(super) settled_rx: watch::Receiver<Option<Result<SendTurnOutcome, String>>>,
}

impl TurnControl {
    pub(super) fn new(initial_chat_id: Option<String>) -> Arc<Self> {
        let (settled_tx, settled_rx) = watch::channel(None);
        Arc::new(Self {
            cancel: Arc::new(AtomicBool::new(false)),
            submitted: AtomicBool::new(false),
            finished_normally: AtomicBool::new(false),
            stopped_once: AtomicBool::new(false),
            chat_id: Mutex::new(initial_chat_id),
            settled_tx,
            settled_rx,
        })
    }

    pub(super) async fn wait_send_settled(&self) -> Result<SendTurnOutcome, String> {
        let mut rx = self.settled_rx.clone();
        loop {
            if let Some(res) = rx.borrow().clone() {
                return res;
            }
            if rx.changed().await.is_err() {
                return Ok(SendTurnOutcome {
                    submitted: self.submitted.load(Ordering::Acquire),
                    chat_id: self.chat_id.lock().clone(),
                    stopped: true,
                });
            }
        }
    }
}

struct IdleCheck {
    running: bool,
    pub(super) user_seen: bool,
    waiting_input: bool,
    has_card: bool,
    mcp_in_flight: bool,
    has_row: bool,
    has_markdown: bool,
    started_elapsed: Duration,
    idle_elapsed: Option<Duration>,
}

fn compute_obs_fingerprint(
    md: &str,
    summary: Option<&str>,
    heading: Option<&str>,
    steps: &[String],
) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    md.hash(&mut h);
    summary.hash(&mut h);
    heading.hash(&mut h);
    steps.hash(&mut h);
    h.finish()
}

/// Determines whether an active turn without an explicit `finished` marker should
/// be closed by the idle fallback. Never triggers while Gemini is running, waiting for
/// user/MCP input, or showing a confirmation card.
fn should_complete_on_idle(c: IdleCheck) -> bool {
    if c.running || !c.user_seen || c.waiting_input || c.has_card || c.mcp_in_flight {
        return false;
    }
    let Some(idle) = c.idle_elapsed else {
        return false;
    };
    if c.has_row && c.has_markdown {
        c.started_elapsed > MIN_TURN_AGE_WITH_ROW && idle > IDLE_FALLBACK_WITH_ROW
    } else {
        c.started_elapsed > MIN_TURN_AGE_WITHOUT_ROW && idle > IDLE_FALLBACK_WITHOUT_ROW
    }
}

fn zeroed_token_usage(
    existing: Option<&serde_json::Value>,
    reset_epoch: u64,
    reset_at_ms: i64,
) -> serde_json::Value {
    let tokenizer = existing
        .and_then(|t| t.get("tokenizer"))
        .and_then(|v| v.as_str())
        .unwrap_or("ai-tokenizer (gemini-3-pro)");
    json!({
        "schemaVersion": 1,
        "tokenizer": tokenizer,
        "turns": 0,
        "totalInputTokens": 0,
        "totalCacheReadTokens": 0,
        "totalOutputTokens": 0,
        "totalReasoningTokens": 0,
        "totalTokens": 0,
        "lastTurn": serde_json::Value::Null,
        "daily": {},
        "hourly": {},
        "hourOfDay": vec![0u64; 24],
        "models": {},
        "resetAtMs": reset_at_ms,
        "resetEpoch": reset_epoch,
        "sessionWatermarks": {},
    })
}

fn sanitize_token_usage_for_telemetry(mut val: serde_json::Value) -> serde_json::Value {
    if let Some(obj) = val.as_object_mut() {
        obj.remove("sessionWatermarks");
    }
    val
}

pub struct AppState {
    pub gemini: GeminiHandle,
    pub status: Mutex<GeminiStatus>,
    pub telemetry: Mutex<serde_json::Value>,
    token_usage_path: Option<PathBuf>,
    on_show_panel: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    token_reset_epoch: AtomicU64,
    last_reset_at_ms: AtomicI64,
    mcp_lease: Mutex<McpLease>,
    active_turns: Mutex<HashMap<i64, ActiveTurn>>,
    turn_controls: Mutex<HashMap<i64, Arc<TurnControl>>>,
    turn_control_order: Mutex<VecDeque<i64>>,
    next_turn_id: AtomicI64,
}

#[derive(Default)]
pub(super) struct McpLease {
    pub(super) active_peer: Option<u64>,
    pub(super) peer_pid: Option<i32>,
    pub(super) last_reg: Option<RegisterMcpRequest>,
}

impl AppState {
    #[allow(dead_code)]
    pub fn new(gemini: GeminiHandle) -> Arc<Self> {
        Self::with_token_usage_path(gemini, None)
    }

    pub fn with_token_usage_path(
        gemini: GeminiHandle,
        token_usage_path: Option<PathBuf>,
    ) -> Arc<Self> {
        let persisted = token_usage_path.as_deref().and_then(load_token_usage_file);
        let initial_epoch = persisted
            .as_ref()
            .and_then(|v| v.get("resetEpoch"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let initial_reset_at_ms = persisted
            .as_ref()
            .and_then(|v| v.get("resetAtMs"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let initial_telemetry = match persisted {
            Some(usage) => json!({
                "tokenUsage": sanitize_token_usage_for_telemetry(usage),
                "ackResetEpoch": initial_epoch,
            }),
            None => json!({}),
        };
        Arc::new(Self {
            gemini,
            status: Mutex::new(GeminiStatus::default()),
            telemetry: Mutex::new(initial_telemetry),
            token_usage_path,
            on_show_panel: Mutex::new(None),
            token_reset_epoch: AtomicU64::new(initial_epoch),
            last_reset_at_ms: AtomicI64::new(initial_reset_at_ms),
            mcp_lease: Mutex::new(McpLease::default()),
            active_turns: Mutex::new(HashMap::new()),
            turn_controls: Mutex::new(HashMap::new()),
            turn_control_order: Mutex::new(VecDeque::new()),
            next_turn_id: AtomicI64::new(1),
        })
    }

    pub fn set_show_panel_callback(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        *self.on_show_panel.lock() = Some(cb);
    }

    pub fn trigger_show_panel(&self) {
        if let Some(cb) = self.on_show_panel.lock().clone() {
            cb();
        }
    }

    pub(super) fn register_turn_control(
        &self,
        turn_id: i64,
        initial_chat_id: Option<String>,
    ) -> Arc<TurnControl> {
        let ctrl = TurnControl::new(initial_chat_id);
        let active_ids: std::collections::HashSet<i64> =
            self.active_turns.lock().keys().copied().collect();
        let mut controls = self.turn_controls.lock();
        let mut order = self.turn_control_order.lock();
        if controls.contains_key(&turn_id) {
            order.retain(|id| *id != turn_id);
        } else if controls.len() >= MAX_RETAINED_TURN_CONTROLS {
            if let Some(pos) = order.iter().position(|id| !active_ids.contains(id)) {
                if let Some(evicted) = order.remove(pos) {
                    controls.remove(&evicted);
                }
            } else if let Some(evicted) = order.pop_front() {
                controls.remove(&evicted);
            }
        }
        controls.insert(turn_id, ctrl.clone());
        order.push_back(turn_id);
        ctrl
    }

    pub(super) fn mark_turn_finished(&self, turn_id: i64, was_stopped: bool) {
        if let Some(ctrl) = self.turn_controls.lock().get(&turn_id) {
            ctrl.finished_normally.store(true, Ordering::Release);
            if was_stopped {
                ctrl.cancel.store(true, Ordering::Release);
                ctrl.stopped_once.store(true, Ordering::Release);
            }
        }
    }

    pub(super) fn has_in_flight_mcp_calls(&self, turn_id: i64) -> bool {
        self.telemetry
            .lock()
            .get("mcp")
            .and_then(|m| m.get("inFlightTurnIds"))
            .and_then(|v| v.as_array())
            .is_some_and(|ids| ids.iter().any(|id| id.as_i64() == Some(turn_id)))
    }

    pub fn current_reset_epoch(&self) -> u64 {
        self.token_reset_epoch.load(Ordering::Relaxed)
    }

    pub fn telemetry_dsh_chat_ids(&self) -> Vec<String> {
        let tel = self.telemetry.lock();
        tel.get("dshSessions")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        item.get("chatId")
                            .and_then(|c| c.as_str())
                            .map(str::to_string)
                    })
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub async fn cleanup_dsh_chats(&self) -> Result<usize, String> {
        let extra_ids = self.telemetry_dsh_chat_ids();
        self.gemini.cleanup_inactive_chats(extra_ids).await
    }

    pub fn reset_token_usage(&self) -> u64 {
        let mut tel = self.telemetry.lock();
        let next_epoch = self.token_reset_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        let reset_at_ms = now_ms();
        self.last_reset_at_ms.store(reset_at_ms, Ordering::Release);
        let persisted_zeroed = zeroed_token_usage(tel.get("tokenUsage"), next_epoch, reset_at_ms);
        if let Some(ref path) = self.token_usage_path {
            save_token_usage_file(path, &persisted_zeroed);
        }
        let ui_zeroed = sanitize_token_usage_for_telemetry(persisted_zeroed);
        if let Some(obj) = tel.as_object_mut() {
            obj.insert("tokenUsage".into(), ui_zeroed);
            obj.insert("ackResetEpoch".into(), json!(next_epoch));
        } else {
            *tel = json!({
                "tokenUsage": ui_zeroed,
                "ackResetEpoch": next_epoch,
            });
        }
        next_epoch
    }

    pub fn ingest_telemetry(&self, mut payload: serde_json::Value) -> u64 {
        let mut tel = self.telemetry.lock();
        if !payload.is_object() {
            return self.token_reset_epoch.load(Ordering::Acquire);
        }
        let ack = payload
            .get("ackResetEpoch")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let epoch = self
            .token_reset_epoch
            .fetch_max(ack, Ordering::AcqRel)
            .max(ack);
        if epoch > 0 && ack < epoch {
            let reset_at_ms = self.last_reset_at_ms.load(Ordering::Acquire);
            let zeroed = sanitize_token_usage_for_telemetry(zeroed_token_usage(
                payload.get("tokenUsage").or_else(|| tel.get("tokenUsage")),
                epoch,
                reset_at_ms,
            ));
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("tokenUsage".into(), zeroed);
            }
        }
        *tel = payload;
        epoch
    }

    pub async fn stop_chat_by_id(&self, chat_id: &str) -> Result<Vec<i64>, String> {
        let removed_turns: Vec<i64> = {
            let mut map = self.active_turns.lock();
            let ids: Vec<i64> = map
                .iter()
                .filter(|(_, a)| a.chat_id == chat_id)
                .map(|(k, _)| *k)
                .collect();
            for id in &ids {
                if let Some(a) = map.remove(id) {
                    let _ = a.tx.send(StreamEvent::Done {
                        chat_id: chat_id.to_string(),
                        turn_id: *id,
                        chat_title: a.last_chat_title,
                        reason: "stopped".into(),
                        markdown: a.last_markdown,
                        authoritative: a.last_markdown_authoritative,
                    });
                }
            }
            ids
        };
        for id in &removed_turns {
            self.mark_turn_finished(*id, true);
        }
        self.gemini.unwatch(chat_id, None);
        self.gemini.stop(chat_id).await?;
        Ok(removed_turns)
    }

    pub async fn set_window_visibility(&self, show: bool) {
        {
            let mut st = self.status.lock();
            st.show_window = show;
            st.hidden = st.running && st.keep_hidden && !show;
        }
        self.gemini.show_window_wait(show).await;
        {
            let mut st = self.status.lock();
            st.show_window = show;
            st.hidden = st.running && st.keep_hidden && !show;
        }
    }

    pub fn set_window_visibility_async(&self, show: bool) {
        {
            let mut st = self.status.lock();
            st.show_window = show;
            st.hidden = st.running && st.keep_hidden && !show;
        }
        self.gemini.show_window(show);
    }

    pub async fn delete_chat_by_id(&self, chat_id: &str) -> Result<(), String> {
        let removed_turns: Vec<i64> = {
            let mut map = self.active_turns.lock();
            let ids: Vec<i64> = map
                .iter()
                .filter(|(_, a)| a.chat_id == chat_id)
                .map(|(k, _)| *k)
                .collect();
            for id in &ids {
                if let Some(a) = map.remove(id) {
                    let _ = a.tx.send(StreamEvent::Done {
                        chat_id: chat_id.to_string(),
                        turn_id: *id,
                        chat_title: a.last_chat_title,
                        reason: "stopped".into(),
                        markdown: a.last_markdown,
                        authoritative: a.last_markdown_authoritative,
                    });
                }
            }
            ids
        };
        for id in &removed_turns {
            self.mark_turn_finished(*id, true);
        }
        self.gemini.unwatch(chat_id, None);
        self.gemini.delete_chat(chat_id).await
    }

    /// Cancels an in-flight or streaming turn by `turn_id`, waiting until any ongoing UI send /
    /// first-message sidebar `chat_id` harvest and `Stop` click have settled on the worker thread.
    pub async fn stop_turn_by_id(&self, turn_id: i64) -> Result<SendTurnOutcome, String> {
        let ctrl = self.turn_controls.lock().get(&turn_id).cloned();
        let Some(ctrl) = ctrl else {
            let fallback_cid = self
                .active_turns
                .lock()
                .get(&turn_id)
                .map(|a| a.chat_id.clone())
                .filter(|c| !c.is_empty());
            if let Some(ref cid) = fallback_cid {
                let _ = self.stop_chat_by_id(cid).await;
                return Ok(SendTurnOutcome {
                    submitted: true,
                    chat_id: Some(cid.clone()),
                    stopped: true,
                });
            }
            return Ok(SendTurnOutcome {
                submitted: false,
                chat_id: None,
                stopped: true,
            });
        };

        ctrl.cancel.store(true, Ordering::Release);
        let send_outcome = match ctrl.wait_send_settled().await {
            Ok(outcome) => outcome,
            Err(_) => SendTurnOutcome {
                submitted: ctrl.submitted.load(Ordering::Acquire),
                chat_id: ctrl.chat_id.lock().clone(),
                stopped: true,
            },
        };
        let resolved_cid = send_outcome
            .chat_id
            .clone()
            .or_else(|| ctrl.chat_id.lock().clone())
            .filter(|c| !c.is_empty());
        let submitted = send_outcome.submitted || ctrl.submitted.load(Ordering::Acquire);

        if submitted {
            if let Some(ref cid) = resolved_cid {
                let need_stop =
                    !send_outcome.stopped && !ctrl.stopped_once.swap(true, Ordering::AcqRel);
                let removed_active = self.active_turns.lock().remove(&turn_id);
                if let Some(a) = removed_active {
                    let _ = a.tx.send(StreamEvent::Done {
                        chat_id: cid.clone(),
                        turn_id,
                        chat_title: a.last_chat_title,
                        reason: "stopped".into(),
                        markdown: a.last_markdown,
                        authoritative: a.last_markdown_authoritative,
                    });
                    self.mark_turn_finished(turn_id, true);
                    self.gemini.unwatch(cid, Some(turn_id));
                    let _ = self.gemini.stop_if_turn(cid, Some(turn_id)).await;
                } else if need_stop {
                    self.mark_turn_finished(turn_id, true);
                    self.gemini.unwatch(cid, Some(turn_id));
                    let _ = self.gemini.stop_if_turn(cid, Some(turn_id)).await;
                }
            }
        }
        self.active_turns.lock().remove(&turn_id);
        Ok(SendTurnOutcome {
            submitted,
            chat_id: resolved_cid,
            stopped: true,
        })
    }

    pub fn has_registered_mcp_peer(&self, peer_id: u64) -> bool {
        let lease = self.mcp_lease.lock();
        lease.active_peer == Some(peer_id) && lease.last_reg.is_some()
    }

    pub fn has_any_registered_mcp_peer(&self) -> bool {
        let lease = self.mcp_lease.lock();
        lease.active_peer.is_some() && lease.last_reg.is_some()
    }

    pub fn has_other_registered_mcp_peer(&self, peer_id: u64) -> bool {
        let lease = self.mcp_lease.lock();
        lease.active_peer.is_some_and(|p| p != peer_id) && lease.last_reg.is_some()
    }

    pub fn on_xpc_peer_disconnect(&self, peer_id: u64) {
        let matched = {
            let mut lease = self.mcp_lease.lock();
            if lease.active_peer == Some(peer_id) {
                if let Some(req) = &lease.last_reg {
                    setup::disconnect(&req.server_url);
                }
                lease.active_peer = None;
                lease.peer_pid = None;
                lease.last_reg = None;
                true
            } else {
                false
            }
        };
        if matched {
            if let Some(obj) = self.telemetry.lock().as_object_mut() {
                obj.remove("mcp");
            }
            log::info!("XPC MCP peer #{peer_id} disconnected; cleared active MCP endpoint state");
        }
    }

    pub fn apply_mcp_registration(
        &self,
        req: RegisterMcpRequest,
        peer_id: Option<u64>,
        peer_pid: Option<i32>,
    ) -> Result<RegisterMcpResponse, String> {
        self.apply_mcp_registration_with(req, peer_id, peer_pid, |name, url, token, desc| {
            setup::ensure_registered(name, url, token, desc).map_err(|e| e.to_string())
        })
    }

    pub(super) fn apply_mcp_registration_with<F>(
        &self,
        req: RegisterMcpRequest,
        peer_id: Option<u64>,
        peer_pid: Option<i32>,
        register_fn: F,
    ) -> Result<RegisterMcpResponse, String>
    where
        F: FnOnce(&str, &str, &str, &str) -> Result<bool, String>,
    {
        let name = req
            .server_name
            .as_deref()
            .unwrap_or(DEFAULT_SERVER_NAME)
            .to_string();
        let changed = {
            let mut lease = self.mcp_lease.lock();
            if let Some(pid) = peer_id {
                if let (Some(active_peer), Some(existing_reg)) =
                    (lease.active_peer, lease.last_reg.as_ref())
                {
                    if active_peer != pid {
                        let same_process = peer_pid.is_some() && lease.peer_pid == peer_pid;
                        let same_url = existing_reg.server_url == req.server_url;
                        if !same_process && !same_url {
                            log::debug!(
                                "ignoring competing MCP registration from XPC peer #{pid} (pid={peer_pid:?}); lease already held by peer #{active_peer} (pid={:?})",
                                lease.peer_pid
                            );
                            return Ok(RegisterMcpResponse {
                                changed: false,
                                restarted: false,
                            });
                        }
                        log::info!(
                            "XPC peer #{pid} (pid={peer_pid:?}) took over MCP lease from peer #{active_peer} (same_process={same_process}, same_url={same_url})"
                        );
                    }
                }
            }
            let changed = register_fn(&name, &req.server_url, &req.token, &req.description)?;
            if let Some(pid) = peer_id {
                lease.active_peer = Some(pid);
                lease.peer_pid = peer_pid;
            }
            lease.last_reg = Some(req.clone());
            changed
        };
        self.status.lock().mcp_config = Some(setup::inspect_registration(&name));
        let restarted = false;
        Ok(RegisterMcpResponse { changed, restarted })
    }

    pub fn repair_mcp_registration(&self) -> Result<RegisterMcpResponse, String> {
        let _ = std::fs::remove_file(crate::types::data_dir().join("connector-id"));
        let req = self.mcp_lease.lock().last_reg.clone().ok_or_else(|| {
            "尚未收到 DSH 插件的 MCP 端口协商，请确保 dsh web 正在运行".to_string()
        })?;
        self.apply_mcp_registration(req, None, None)
    }

    pub fn on_driver_event(self: &Arc<Self>, ev: DriverEvent) {
        match ev {
            DriverEvent::Status(s) => {
                *self.status.lock() = *s;
            }
            DriverEvent::TurnSuperseded { chat_id, turn_id } => {
                self.mark_turn_finished(turn_id, true);
                if let Some(active) = self.active_turns.lock().remove(&turn_id) {
                    let _ = active.tx.send(StreamEvent::Done {
                        chat_id,
                        turn_id,
                        chat_title: active.last_chat_title,
                        reason: "stopped".into(),
                        markdown: active.last_markdown,
                        authoritative: active.last_markdown_authoritative,
                    });
                }
            }
            DriverEvent::WatchStalled { turn_id, reason } => {
                self.mark_turn_finished(turn_id, true);
                if let Some(active) = self.active_turns.lock().remove(&turn_id) {
                    let _ = active.tx.send(StreamEvent::Error { message: reason });
                }
            }
            DriverEvent::DriverReset { reason } => {
                let drained: Vec<(i64, ActiveTurn)> = {
                    let mut map = self.active_turns.lock();
                    map.drain().collect()
                };
                for (tid, active) in drained {
                    self.mark_turn_finished(tid, true);
                    let _ = active.tx.send(StreamEvent::Error {
                        message: reason.clone(),
                    });
                }
            }
            DriverEvent::Observation {
                chat_id,
                turn_id,
                chat_title,
                running,
                user_seen,
                quota_exhausted,
                row,
            } => {
                let mut done_chat: Option<String> = None;
                let mut done_was_stopped = false;
                let mut disconnected_chat: Option<String> = None;
                let mut orphan_watch_chat: Option<String> = None;
                let mcp_in_flight = self.has_in_flight_mcp_calls(turn_id);
                {
                    let mut map = self.active_turns.lock();
                    if let Some(active) = map.get_mut(&turn_id) {
                        if active.chat_id.is_empty() {
                            active.chat_id = chat_id.clone();
                        }
                        if let Some(t) = chat_title.filter(|s| !s.trim().is_empty()) {
                            active.last_chat_title = Some(t);
                        }
                        if user_seen {
                            active.user_seen = true;
                        }
                        let row_has_text = row
                            .as_ref()
                            .and_then(|r| r.markdown.as_deref())
                            .is_some_and(|m| !m.is_empty());
                        let (pools_exhausted, quota_details) = {
                            let st = self.status.lock();
                            (st.quota == QuotaState::Exhausted, st.quota_details.clone())
                        };
                        if quota_exhausted
                            && !running
                            && !row_has_text
                            && active.last_markdown.is_empty()
                        {
                            // Gemini stopped without an answer and actively displays its usage-limit banner.
                            let message = quota_exhausted_message(quota_details.as_ref());
                            let _ = active.tx.send(StreamEvent::Error { message });
                            done_chat = Some(chat_id.clone());
                        } else if let Some(r) = row {
                            let r = *r;
                            let md = r.markdown.unwrap_or_default();
                            let md_changed = !md.is_empty() && md != active.last_markdown;
                            if !md.is_empty() {
                                active.last_markdown = md.clone();
                                active.last_markdown_authoritative = r.markdown_authoritative;
                            }
                            let fp = compute_obs_fingerprint(
                                &md,
                                r.summary.as_deref(),
                                r.heading.as_deref(),
                                &r.steps,
                            );
                            let obs_changed = fp != active.last_obs_fingerprint;
                            active.last_obs_fingerprint = fp;
                            if obs_changed {
                                active.idle_since = None;
                            }
                            let card = r.card.map(|c| ConfirmCardEvent {
                                key: c.key(),
                                title: c.title,
                                tool_display: c.tool_display,
                                details: c.details,
                                buttons: c
                                    .buttons
                                    .into_iter()
                                    .map(|b| ConfirmButtonEvent {
                                        id: b.id,
                                        title: b.label,
                                    })
                                    .collect(),
                            });
                            let waiting_input = r.waiting_input;
                            let has_card = card.is_some();
                            if active
                                .tx
                                .send(StreamEvent::Observation {
                                    chat_id: chat_id.clone(),
                                    turn_id,
                                    chat_title: active.last_chat_title.clone(),
                                    running,
                                    user_seen: active.user_seen,
                                    summary: r.summary,
                                    heading: r.heading,
                                    steps: r.steps,
                                    markdown: md,
                                    authoritative: r.markdown_authoritative,
                                    finished: r.finished,
                                    waiting_input,
                                    stopped: r.stopped,
                                    card,
                                })
                                .is_err()
                            {
                                disconnected_chat = Some(chat_id.clone());
                            } else if r.stopped {
                                let _ = active.tx.send(StreamEvent::Done {
                                    chat_id: chat_id.clone(),
                                    turn_id,
                                    chat_title: active.last_chat_title.clone(),
                                    reason: "stopped".into(),
                                    markdown: active.last_markdown.clone(),
                                    authoritative: active.last_markdown_authoritative,
                                });
                                done_chat = Some(chat_id.clone());
                                done_was_stopped = true;
                            } else if r.finished
                                && !running
                                && !waiting_input
                                && !has_card
                                && !mcp_in_flight
                            {
                                active.idle_since = None;
                                if md_changed {
                                    active.finished_since = Some(Instant::now());
                                } else {
                                    let since =
                                        active.finished_since.get_or_insert_with(Instant::now);
                                    if since.elapsed() >= FINISHED_STABILIZATION_WINDOW {
                                        if active.last_markdown.is_empty() && pools_exhausted {
                                            let message =
                                                quota_exhausted_message(quota_details.as_ref());
                                            let _ = active.tx.send(StreamEvent::Error { message });
                                        } else {
                                            let _ = active.tx.send(StreamEvent::Done {
                                                chat_id: chat_id.clone(),
                                                turn_id,
                                                chat_title: active.last_chat_title.clone(),
                                                reason: "completed".into(),
                                                markdown: active.last_markdown.clone(),
                                                authoritative: active.last_markdown_authoritative,
                                            });
                                        }
                                        done_chat = Some(chat_id.clone());
                                    }
                                }
                            } else if !running
                                && active.user_seen
                                && !waiting_input
                                && !has_card
                                && !mcp_in_flight
                                && active.started_at.elapsed() > MIN_TURN_AGE_WITH_ROW
                            {
                                active.finished_since = None;
                                let idle = active.idle_since.get_or_insert_with(Instant::now);
                                if should_complete_on_idle(IdleCheck {
                                    running,
                                    user_seen: active.user_seen,
                                    waiting_input,
                                    has_card,
                                    mcp_in_flight,
                                    has_row: true,
                                    has_markdown: !active.last_markdown.is_empty(),
                                    started_elapsed: active.started_at.elapsed(),
                                    idle_elapsed: Some(idle.elapsed()),
                                }) {
                                    if active.last_markdown.is_empty() && pools_exhausted {
                                        let message =
                                            quota_exhausted_message(quota_details.as_ref());
                                        let _ = active.tx.send(StreamEvent::Error { message });
                                    } else {
                                        let _ = active.tx.send(StreamEvent::Done {
                                            chat_id: chat_id.clone(),
                                            turn_id,
                                            chat_title: active.last_chat_title.clone(),
                                            reason: "completed".into(),
                                            markdown: active.last_markdown.clone(),
                                            authoritative: active.last_markdown_authoritative,
                                        });
                                    }
                                    done_chat = Some(chat_id.clone());
                                }
                            } else {
                                active.idle_since = None;
                                active.finished_since = None;
                            }
                        } else if !running
                            && active.user_seen
                            && !mcp_in_flight
                            && active.started_at.elapsed() > MIN_TURN_AGE_WITHOUT_ROW
                        {
                            active.finished_since = None;
                            let idle = active.idle_since.get_or_insert_with(Instant::now);
                            if should_complete_on_idle(IdleCheck {
                                running,
                                user_seen: active.user_seen,
                                waiting_input: false,
                                has_card: false,
                                mcp_in_flight,
                                has_row: false,
                                has_markdown: !active.last_markdown.is_empty(),
                                started_elapsed: active.started_at.elapsed(),
                                idle_elapsed: Some(idle.elapsed()),
                            }) {
                                if active.last_markdown.is_empty() && pools_exhausted {
                                    let message = quota_exhausted_message(quota_details.as_ref());
                                    let _ = active.tx.send(StreamEvent::Error { message });
                                } else {
                                    let _ = active.tx.send(StreamEvent::Done {
                                        chat_id: chat_id.clone(),
                                        turn_id,
                                        chat_title: active.last_chat_title.clone(),
                                        reason: "completed".into(),
                                        markdown: active.last_markdown.clone(),
                                        authoritative: active.last_markdown_authoritative,
                                    });
                                }
                                done_chat = Some(chat_id.clone());
                            }
                        } else if active.tx.is_closed() {
                            disconnected_chat = Some(chat_id.clone());
                        } else {
                            active.idle_since = None;
                        }
                    } else {
                        orphan_watch_chat = Some(chat_id.clone());
                    }
                }
                if let Some(cid) = orphan_watch_chat {
                    self.gemini.unwatch(&cid, Some(turn_id));
                }
                if let Some(cid) = done_chat.or(disconnected_chat) {
                    self.mark_turn_finished(turn_id, done_was_stopped);
                    self.active_turns.lock().remove(&turn_id);
                    self.gemini.unwatch(&cid, Some(turn_id));
                }
            }
        }
    }
}

mod routes;
pub use routes::{xpc_disconnect_hook, xpc_handler};

#[cfg(test)]
mod tests;
