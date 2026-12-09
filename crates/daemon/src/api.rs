use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dsh_gemini_xpc::{
    PeerDisconnectHook, XpcEndpoint, XpcReply, XpcRequest, XpcRequestHandler, XpcStreamSender,
};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::{mpsc, oneshot, watch};

use crate::gemini::setup::{self, DEFAULT_MCP_DESCRIPTION, DEFAULT_SERVER_NAME};
use crate::gemini::worker::{Event as DriverEvent, GeminiHandle, SendTurnParams};
use crate::types::{
    quota_exhausted_message, ConfirmButtonEvent, ConfirmCardEvent, GeminiStatus, QuotaState,
    RegisterMcpRequest, RegisterMcpResponse, SelectModelRequest, SendTurnOutcome, SendTurnRequest,
    StreamEvent, WindowRequest,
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

struct ActiveTurn {
    tx: mpsc::UnboundedSender<StreamEvent>,
    chat_id: String,
    last_chat_title: Option<String>,
    last_markdown: String,
    idle_since: Option<Instant>,
    finished_since: Option<Instant>,
    user_seen: bool,
    started_at: Instant,
}

struct TurnControl {
    cancel: Arc<AtomicBool>,
    submitted: AtomicBool,
    finished_normally: AtomicBool,
    stopped_once: AtomicBool,
    chat_id: Mutex<Option<String>>,
    settled_tx: watch::Sender<Option<Result<SendTurnOutcome, String>>>,
    settled_rx: watch::Receiver<Option<Result<SendTurnOutcome, String>>>,
}

impl TurnControl {
    fn new(initial_chat_id: Option<String>) -> Arc<Self> {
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

    async fn wait_send_settled(&self) -> Result<SendTurnOutcome, String> {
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
    user_seen: bool,
    waiting_input: bool,
    has_card: bool,
    has_row: bool,
    has_markdown: bool,
    started_elapsed: Duration,
    idle_elapsed: Option<Duration>,
}

/// Determines whether an active turn without an explicit `finished` marker should
/// be closed by the idle fallback. Never triggers while Gemini is running, waiting for
/// user/MCP input, or showing a confirmation card.
fn should_complete_on_idle(c: IdleCheck) -> bool {
    if c.running || !c.user_seen || c.waiting_input || c.has_card {
        return false;
    }
    let Some(idle) = c.idle_elapsed else {
        return false;
    };
    if c.has_row {
        c.has_markdown && c.started_elapsed > MIN_TURN_AGE_WITH_ROW && idle > IDLE_FALLBACK_WITH_ROW
    } else {
        c.started_elapsed > MIN_TURN_AGE_WITHOUT_ROW && idle > IDLE_FALLBACK_WITHOUT_ROW
    }
}

fn zeroed_token_usage(existing: Option<&serde_json::Value>) -> serde_json::Value {
    let tokenizer = existing
        .and_then(|t| t.get("tokenizer"))
        .and_then(|v| v.as_str())
        .unwrap_or("ai-tokenizer (gemini-3-pro)");
    json!({
        "tokenizer": tokenizer,
        "turns": 0,
        "totalInputTokens": 0,
        "totalCacheReadTokens": 0,
        "totalOutputTokens": 0,
        "totalReasoningTokens": 0,
        "totalTokens": 0,
        "lastTurn": serde_json::Value::Null,
    })
}

pub struct AppState {
    pub gemini: GeminiHandle,
    pub status: Mutex<GeminiStatus>,
    pub telemetry: Mutex<serde_json::Value>,
    on_show_panel: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    token_reset_epoch: AtomicU64,
    last_mcp_reg: Mutex<Option<RegisterMcpRequest>>,
    mcp_endpoint: Mutex<Option<(u64, XpcEndpoint)>>,
    active_turns: Mutex<HashMap<i64, ActiveTurn>>,
    turn_controls: Mutex<HashMap<i64, Arc<TurnControl>>>,
    turn_control_order: Mutex<VecDeque<i64>>,
    next_turn_id: AtomicI64,
}

impl AppState {
    pub fn new(gemini: GeminiHandle) -> Arc<Self> {
        Arc::new(Self {
            gemini,
            status: Mutex::new(GeminiStatus::default()),
            telemetry: Mutex::new(json!({})),
            on_show_panel: Mutex::new(None),
            token_reset_epoch: AtomicU64::new(0),
            last_mcp_reg: Mutex::new(None),
            mcp_endpoint: Mutex::new(None),
            active_turns: Mutex::new(HashMap::new()),
            turn_controls: Mutex::new(HashMap::new()),
            turn_control_order: Mutex::new(VecDeque::new()),
            next_turn_id: AtomicI64::new(1),
        })
    }

    pub fn set_mcp_endpoint(&self, peer_id: u64, endpoint: XpcEndpoint) {
        *self.mcp_endpoint.lock() = Some((peer_id, endpoint));
    }

    pub fn get_mcp_endpoint(&self) -> Option<XpcEndpoint> {
        self.mcp_endpoint.lock().as_ref().map(|(_, ep)| ep.clone())
    }

    pub fn has_mcp_endpoint(&self) -> bool {
        self.mcp_endpoint.lock().is_some()
    }

    pub fn clear_mcp_endpoint_for_peer(&self, peer_id: u64) {
        let mut guard = self.mcp_endpoint.lock();
        if guard.as_ref().map(|(id, _)| *id) == Some(peer_id) {
            *guard = None;
        }
    }

    pub fn set_show_panel_callback(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        *self.on_show_panel.lock() = Some(cb);
    }

    pub fn trigger_show_panel(&self) {
        if let Some(cb) = self.on_show_panel.lock().clone() {
            cb();
        }
    }

    fn register_turn_control(
        &self,
        turn_id: i64,
        initial_chat_id: Option<String>,
    ) -> Arc<TurnControl> {
        let ctrl = TurnControl::new(initial_chat_id);
        let mut controls = self.turn_controls.lock();
        let mut order = self.turn_control_order.lock();
        if controls.contains_key(&turn_id) {
            order.retain(|id| *id != turn_id);
        } else if controls.len() >= MAX_RETAINED_TURN_CONTROLS {
            if let Some(evicted) = order.pop_front() {
                controls.remove(&evicted);
            }
        }
        controls.insert(turn_id, ctrl.clone());
        order.push_back(turn_id);
        ctrl
    }

    fn mark_turn_finished(&self, turn_id: i64, was_stopped: bool) {
        if let Some(ctrl) = self.turn_controls.lock().get(&turn_id) {
            ctrl.finished_normally.store(true, Ordering::Release);
            if was_stopped {
                ctrl.stopped_once.store(true, Ordering::Release);
            }
        }
    }

    pub fn current_reset_epoch(&self) -> u64 {
        self.token_reset_epoch.load(Ordering::Relaxed)
    }

    pub fn reset_token_usage(&self) -> u64 {
        let next_epoch = self.token_reset_epoch.fetch_add(1, Ordering::Relaxed) + 1;
        let mut tel = self.telemetry.lock();
        let zeroed = zeroed_token_usage(tel.get("tokenUsage"));
        if let Some(obj) = tel.as_object_mut() {
            obj.insert("tokenUsage".into(), zeroed);
            obj.insert("ackResetEpoch".into(), json!(next_epoch));
        } else {
            *tel = json!({
                "tokenUsage": zeroed,
                "ackResetEpoch": next_epoch,
            });
        }
        next_epoch
    }

    pub fn ingest_telemetry(&self, mut payload: serde_json::Value) -> u64 {
        let epoch = self.current_reset_epoch();
        if epoch > 0 {
            let ack = payload
                .get("ackResetEpoch")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            if ack < epoch {
                let zeroed = zeroed_token_usage(payload.get("tokenUsage"));
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("tokenUsage".into(), zeroed);
                }
            }
        }
        *self.telemetry.lock() = payload;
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
        let send_outcome = ctrl.wait_send_settled().await?;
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
                let still_active = self.active_turns.lock().contains_key(&turn_id);
                if need_stop || still_active {
                    let _ = self.stop_chat_by_id(cid).await;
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

    pub fn apply_mcp_registration(
        &self,
        req: RegisterMcpRequest,
    ) -> Result<RegisterMcpResponse, String> {
        let name = req
            .server_name
            .as_deref()
            .unwrap_or(DEFAULT_SERVER_NAME)
            .to_string();
        let desc = if req.description.trim().is_empty() {
            DEFAULT_MCP_DESCRIPTION.to_string()
        } else {
            req.description.clone()
        };
        let command = setup::default_mcp_command().display().to_string();
        *self.last_mcp_reg.lock() = Some(req.clone());
        let changed =
            setup::ensure_registered(&name, &command, &desc).map_err(|e| e.to_string())?;
        self.status.lock().mcp_config = Some(setup::inspect_registration(&name));
        let restarted = changed && req.restart_if_changed;
        if restarted {
            self.gemini.restart();
        }
        Ok(RegisterMcpResponse { changed, restarted })
    }

    pub fn repair_mcp_registration(&self) -> Result<RegisterMcpResponse, String> {
        let cached = self.last_mcp_reg.lock().clone();
        let req = match cached {
            Some(mut r) => {
                r.restart_if_changed = true;
                r
            }
            None => RegisterMcpRequest {
                server_name: Some(DEFAULT_SERVER_NAME.to_string()),
                description: DEFAULT_MCP_DESCRIPTION.to_string(),
                restart_if_changed: true,
            },
        };
        self.apply_mcp_registration(req)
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
                    });
                }
            }
            DriverEvent::DriverReset { reason } => {
                let drained: Vec<ActiveTurn> = {
                    let mut map = self.active_turns.lock();
                    map.drain().map(|(_, v)| v).collect()
                };
                for active in drained {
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
                                });
                                done_chat = Some(chat_id.clone());
                                done_was_stopped = true;
                            } else if r.finished && !running {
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
                                            });
                                        }
                                        done_chat = Some(chat_id.clone());
                                    }
                                }
                            } else if !running
                                && active.user_seen
                                && !waiting_input
                                && !has_card
                                && active.started_at.elapsed() > MIN_TURN_AGE_WITH_ROW
                            {
                                active.finished_since = None;
                                let idle = active.idle_since.get_or_insert_with(Instant::now);
                                if should_complete_on_idle(IdleCheck {
                                    running,
                                    user_seen: active.user_seen,
                                    waiting_input,
                                    has_card,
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
                            && active.started_at.elapsed() > MIN_TURN_AGE_WITHOUT_ROW
                        {
                            active.finished_since = None;
                            let idle = active.idle_since.get_or_insert_with(Instant::now);
                            if should_complete_on_idle(IdleCheck {
                                running,
                                user_seen: active.user_seen,
                                waiting_input: false,
                                has_card: false,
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
                                    });
                                }
                                done_chat = Some(chat_id.clone());
                            }
                        } else if active.tx.is_closed() {
                            disconnected_chat = Some(chat_id.clone());
                        } else {
                            active.idle_since = None;
                        }
                    }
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnIdRequest {
    turn_id: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatIdRequest {
    chat_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatPressCardRequest {
    chat_id: String,
    card_key: String,
    button_id: String,
}

fn parse_payload<T: for<'de> Deserialize<'de>>(bytes: &[u8]) -> Result<T, String> {
    serde_json::from_slice(bytes).map_err(|e| format!("invalid request payload: {e}"))
}

fn encode_json<T: serde::Serialize>(val: &T) -> Result<XpcReply, String> {
    serde_json::to_vec(val)
        .map(XpcReply::new)
        .map_err(|e| format!("failed to serialize response: {e}"))
}

pub fn xpc_handler(state: Arc<AppState>) -> XpcRequestHandler {
    Arc::new(move |req: XpcRequest| {
        let st = state.clone();
        Box::pin(async move { dispatch_xpc_request(st, req).await })
    })
}

pub fn xpc_disconnect_hook(state: Arc<AppState>) -> PeerDisconnectHook {
    Arc::new(move |peer_id: u64| {
        state.clear_mcp_endpoint_for_peer(peer_id);
    })
}

async fn dispatch_xpc_request(st: Arc<AppState>, req: XpcRequest) -> Result<XpcReply, String> {
    match req.method.as_str() {
        "health" => {
            let status = st.status.lock().clone();
            encode_json(&status)
        }
        "dashboard" => {
            let status = st.status.lock().clone();
            let telemetry = st.telemetry.lock().clone();
            encode_json(&json!({
                "status": status,
                "telemetry": telemetry,
                "resetEpoch": st.current_reset_epoch(),
            }))
        }
        "telemetry" => {
            let payload: serde_json::Value = parse_payload(&req.payload)?;
            let reset_epoch = st.ingest_telemetry(payload);
            encode_json(&json!({
                "ok": true,
                "resetEpoch": reset_epoch,
                "mcpBrokerRegistered": st.has_mcp_endpoint(),
            }))
        }
        "telemetry_reset" => {
            let reset_epoch = st.reset_token_usage();
            encode_json(&json!({ "ok": true, "resetEpoch": reset_epoch }))
        }
        "models" => {
            let s = st.status.lock().clone();
            encode_json(&json!({
                "phase": s.phase,
                "models": s.models,
                "currentModel": s.current_model,
                "modelsSyncedAtMs": s.models_synced_at_ms,
            }))
        }
        "models_refresh" => {
            let models = st.gemini.refresh_models().await?;
            encode_json(&json!({ "models": models }))
        }
        "models_select" => {
            let body: SelectModelRequest = parse_payload(&req.payload)?;
            let chosen = st.gemini.select_model(&body.model).await?;
            encode_json(&json!({ "ok": true, "currentModel": chosen }))
        }
        "send_turn" => {
            let body: SendTurnRequest = parse_payload(&req.payload)?;
            let stream = req
                .stream
                .ok_or_else(|| "send_turn requires a reverse XPC stream endpoint".to_string())?;
            let turn_id = start_turn_stream(st, body, stream);
            encode_json(&json!({ "ok": true, "turnId": turn_id }))
        }
        "stop_turn" => {
            let body: TurnIdRequest = parse_payload(&req.payload)?;
            let outcome = st.stop_turn_by_id(body.turn_id).await?;
            encode_json(&json!({
                "ok": true,
                "submitted": outcome.submitted,
                "chatId": outcome.chat_id,
                "stopped": outcome.stopped,
            }))
        }
        "chats_list" => {
            let chats = st.gemini.list_chats().await?;
            encode_json(&json!({ "chats": chats }))
        }
        "chats_cleanup" => {
            let deleted = st.gemini.cleanup_inactive_chats().await?;
            encode_json(&json!({ "ok": true, "deleted": deleted }))
        }
        "chat_stop" => {
            let body: ChatIdRequest = parse_payload(&req.payload)?;
            let removed_turns = st.stop_chat_by_id(&body.chat_id).await?;
            encode_json(&json!({ "ok": true, "stoppedTurns": removed_turns }))
        }
        "chat_press_card" => {
            let body: ChatPressCardRequest = parse_payload(&req.payload)?;
            st.gemini
                .press_card(&body.chat_id, &body.card_key, &body.button_id)
                .await?;
            encode_json(&json!({ "ok": true }))
        }
        "chat_delete" => {
            let body: ChatIdRequest = parse_payload(&req.payload)?;
            st.gemini.unwatch(&body.chat_id, None);
            st.gemini.delete_chat(&body.chat_id).await?;
            encode_json(&json!({ "ok": true }))
        }
        "window_set" => {
            let body: WindowRequest = parse_payload(&req.payload)?;
            st.gemini.show_window(body.show);
            encode_json(&json!({ "ok": true }))
        }
        "panel_show" => {
            st.trigger_show_panel();
            encode_json(&json!({ "ok": true }))
        }
        "restart_gemini" => {
            st.gemini.restart();
            encode_json(&json!({ "ok": true }))
        }
        "selftest" => {
            let items = st.gemini.selftest().await;
            encode_json(&json!({ "items": items }))
        }
        "accessibility_open" => {
            crate::ax_guide::open_system_settings_accessibility()?;
            crate::ax_guide::show_async();
            encode_json(&json!({ "ok": true }))
        }
        "mcp_register" => {
            if let Some(ep) = req.endpoint {
                st.set_mcp_endpoint(req.peer_id, ep);
            }
            let body: RegisterMcpRequest = parse_payload(&req.payload)?;
            let resp = st.apply_mcp_registration(body)?;
            encode_json(&resp)
        }
        "mcp_register_endpoint" => {
            let ep = req
                .endpoint
                .ok_or_else(|| "missing XpcEndpoint in mcp_register_endpoint".to_string())?;
            st.set_mcp_endpoint(req.peer_id, ep);
            encode_json(&json!({ "ok": true }))
        }
        "mcp_resolve_endpoint" => {
            let ep = st
                .get_mcp_endpoint()
                .ok_or_else(|| "DSH 插件尚未注册 MCP XPC 端点".to_string())?;
            let payload = serde_json::to_vec(&json!({ "ok": true }))
                .map_err(|e| format!("failed to serialize response: {e}"))?;
            Ok(XpcReply::with_endpoint(payload, ep))
        }
        "mcp_repair" => {
            let resp = st.repair_mcp_registration()?;
            encode_json(&resp)
        }
        other => Err(format!("unknown XPC method: {other}")),
    }
}

fn spawn_xpc_stream_pump(mut rx: mpsc::UnboundedReceiver<StreamEvent>, stream: XpcStreamSender) {
    tokio::spawn(async move {
        let mut seq: u64 = 0;
        loop {
            tokio::select! {
                _ = stream.closed() => {
                    // Client disconnected or crashed; dropping `rx` triggers `tx_disconnect.closed().await`.
                    break;
                }
                maybe_ev = rx.recv() => {
                    let Some(ev) = maybe_ev else {
                        stream.finish();
                        break;
                    };
                    let is_terminal = matches!(ev, StreamEvent::Done { .. } | StreamEvent::Error { .. });
                    seq += 1;
                    if let Ok(bytes) = serde_json::to_vec(&ev) {
                        if !stream.send_event(seq, &bytes) {
                            break;
                        }
                    }
                    if is_terminal {
                        stream.finish();
                        break;
                    }
                }
            }
        }
        drop(rx);
    });
}

fn start_turn_stream(st: Arc<AppState>, req: SendTurnRequest, stream: XpcStreamSender) -> i64 {
    let turn_id = req
        .turn_id
        .unwrap_or_else(|| st.next_turn_id.fetch_add(1, Ordering::Relaxed));
    let (tx, rx) = mpsc::unbounded_channel::<StreamEvent>();
    let reject_msg: Option<String> = {
        let mut map = st.active_turns.lock();
        if map.contains_key(&turn_id) {
            Some(format!("重复的 turn_id（{turn_id}），该轮对话已在执行中"))
        } else {
            let at_cap = map.len() >= MAX_CONCURRENT_ACTIVE_TURNS
                && req
                    .chat_id
                    .as_deref()
                    .is_none_or(|cid| !map.values().any(|a| a.chat_id == cid));
            if at_cap {
                Some(format!(
                    "当前活跃对话已达并发上限（{MAX_CONCURRENT_ACTIVE_TURNS}），请等待部分对话结束后再试"
                ))
            } else {
                map.insert(
                    turn_id,
                    ActiveTurn {
                        tx: tx.clone(),
                        chat_id: req.chat_id.clone().unwrap_or_default(),
                        last_chat_title: None,
                        last_markdown: String::new(),
                        idle_since: None,
                        finished_since: None,
                        user_seen: false,
                        started_at: Instant::now(),
                    },
                );
                None
            }
        }
    };
    if let Some(message) = reject_msg {
        let _ = tx.send(StreamEvent::Error { message });
        drop(tx);
        spawn_xpc_stream_pump(rx, stream);
        return turn_id;
    }

    let ctrl = st.register_turn_control(turn_id, req.chat_id.clone());
    let st_clone = st.clone();

    let st_disconnect = st.clone();
    let tx_disconnect = tx.clone();
    let ctrl_disconnect = ctrl.clone();
    tokio::spawn(async move {
        tx_disconnect.closed().await;
        ctrl_disconnect.cancel.store(true, Ordering::Release);
        let orphaned_chat = st_disconnect
            .active_turns
            .lock()
            .remove(&turn_id)
            .map(|a| a.chat_id)
            .filter(|c| !c.is_empty());
        if let Some(cid) = orphaned_chat {
            st_disconnect.gemini.unwatch(&cid, Some(turn_id));
            if !ctrl_disconnect.finished_normally.load(Ordering::Acquire)
                && !ctrl_disconnect.stopped_once.swap(true, Ordering::AcqRel)
            {
                let _ = st_disconnect.gemini.stop(&cid).await;
            }
        }
    });

    let (submitted_tx, submitted_rx) = oneshot::channel::<Option<String>>();
    let tx_submitted = tx.clone();
    let ctrl_submitted = ctrl.clone();
    tokio::spawn(async move {
        if let Ok(maybe_cid) = submitted_rx.await {
            ctrl_submitted.submitted.store(true, Ordering::Release);
            if let Some(ref cid) = maybe_cid {
                *ctrl_submitted.chat_id.lock() = Some(cid.clone());
            }
            let _ = tx_submitted.send(StreamEvent::Submitted {
                turn_id,
                chat_id: maybe_cid,
            });
        }
    });

    tokio::spawn(async move {
        if tx.is_closed() {
            ctrl.cancel.store(true, Ordering::Release);
            st_clone.active_turns.lock().remove(&turn_id);
            let _ = ctrl.settled_tx.send(Some(Ok(SendTurnOutcome {
                submitted: false,
                chat_id: req.chat_id,
                stopped: true,
            })));
            return;
        }
        let images: Vec<PathBuf> = req.images.into_iter().map(PathBuf::from).collect();
        match st_clone
            .gemini
            .send_turn(SendTurnParams {
                turn_id,
                chat_id: req.chat_id,
                text: req.text,
                images,
                model: req.model,
                cancel: ctrl.cancel.clone(),
                submitted_tx: Some(submitted_tx),
            })
            .await
        {
            Ok(mut outcome) => {
                if outcome.submitted {
                    ctrl.submitted.store(true, Ordering::Release);
                }
                if let Some(ref cid) = outcome.chat_id {
                    *ctrl.chat_id.lock() = Some(cid.clone());
                }

                if outcome.submitted
                    && !outcome.stopped
                    && (ctrl.cancel.load(Ordering::Acquire) || tx.is_closed())
                {
                    st_clone.active_turns.lock().remove(&turn_id);
                    if let Some(ref cid) = outcome.chat_id {
                        st_clone.gemini.unwatch(cid, Some(turn_id));
                        if !ctrl.stopped_once.swap(true, Ordering::AcqRel) {
                            let _ = st_clone.gemini.stop(cid).await;
                        }
                    }
                    outcome.stopped = true;
                    let _ = ctrl.settled_tx.send(Some(Ok(outcome)));
                    return;
                }

                if !outcome.submitted || outcome.stopped {
                    st_clone.active_turns.lock().remove(&turn_id);
                    let _ = ctrl.settled_tx.send(Some(Ok(outcome)));
                    return;
                }

                let chat_id = outcome.chat_id.clone().unwrap_or_default();
                if let Some(active) = st_clone.active_turns.lock().get_mut(&turn_id) {
                    active.chat_id = chat_id.clone();
                }
                let _ = ctrl.settled_tx.send(Some(Ok(outcome)));
                if tx
                    .send(StreamEvent::Started {
                        chat_id: chat_id.clone(),
                        turn_id,
                    })
                    .is_err()
                {
                    st_clone.active_turns.lock().remove(&turn_id);
                    if !chat_id.is_empty() {
                        st_clone.gemini.unwatch(&chat_id, Some(turn_id));
                        if !ctrl.stopped_once.swap(true, Ordering::AcqRel) {
                            let _ = st_clone.gemini.stop(&chat_id).await;
                        }
                    }
                }
            }
            Err(message) => {
                st_clone.active_turns.lock().remove(&turn_id);
                let _ = ctrl.settled_tx.send(Some(Err(message.clone())));
                let _ = tx.send(StreamEvent::Error { message });
            }
        }
    });

    spawn_xpc_stream_pump(rx, stream);
    turn_id
}

#[cfg(test)]
mod tests {
    use super::*;
    use dsh_gemini_xpc::{XpcClient, XpcServer};

    #[test]
    fn idle_fallback_does_not_fire_while_waiting_input_or_showing_card() {
        assert!(!should_complete_on_idle(IdleCheck {
            running: false,
            user_seen: true,
            waiting_input: true,
            has_card: false,
            has_row: true,
            has_markdown: true,
            started_elapsed: Duration::from_secs(30),
            idle_elapsed: Some(Duration::from_secs(30)),
        }));
        assert!(!should_complete_on_idle(IdleCheck {
            running: false,
            user_seen: true,
            waiting_input: false,
            has_card: true,
            has_row: true,
            has_markdown: true,
            started_elapsed: Duration::from_secs(30),
            idle_elapsed: Some(Duration::from_secs(30)),
        }));
    }

    #[test]
    fn idle_fallback_tolerates_transient_mcp_gaps_and_fires_after_threshold() {
        assert!(!should_complete_on_idle(IdleCheck {
            running: false,
            user_seen: true,
            waiting_input: false,
            has_card: false,
            has_row: true,
            has_markdown: true,
            started_elapsed: Duration::from_secs(10),
            idle_elapsed: Some(Duration::from_secs(4)),
        }));
        assert!(should_complete_on_idle(IdleCheck {
            running: false,
            user_seen: true,
            waiting_input: false,
            has_card: false,
            has_row: true,
            has_markdown: true,
            started_elapsed: Duration::from_secs(20),
            idle_elapsed: Some(Duration::from_secs(13)),
        }));
    }

    #[test]
    fn reset_token_usage_guards_against_stale_telemetry_overwrites() {
        let gemini = GeminiHandle::detached_for_test();
        let state = AppState::new(gemini);
        state.ingest_telemetry(json!({
            "tokenUsage": { "turns": 5, "totalTokens": 12000 },
            "ackResetEpoch": 0,
        }));
        let ep = state.reset_token_usage();
        assert_eq!(ep, 1);
        assert_eq!(state.telemetry.lock()["tokenUsage"]["totalTokens"], 0);

        // Stale heartbeat with ackResetEpoch 0 must NOT overwrite the reset zeroed counters.
        state.ingest_telemetry(json!({
            "tokenUsage": { "turns": 5, "totalTokens": 12000 },
            "ackResetEpoch": 0,
        }));
        assert_eq!(state.telemetry.lock()["tokenUsage"]["totalTokens"], 0);

        // Once plugin acknowledges epoch 1, fresh usage is recorded normally.
        state.ingest_telemetry(json!({
            "tokenUsage": { "turns": 1, "totalTokens": 350 },
            "ackResetEpoch": 1,
        }));
        assert_eq!(state.telemetry.lock()["tokenUsage"]["totalTokens"], 350);
    }

    #[tokio::test]
    async fn xpc_rpc_routes_work_and_panel_show_triggers_callback() {
        let gemini = GeminiHandle::detached_for_test();
        let state = AppState::new(gemini);
        let panel_shown = Arc::new(AtomicBool::new(false));
        let panel_flag = panel_shown.clone();
        state.set_show_panel_callback(Arc::new(move || {
            panel_flag.store(true, Ordering::Release);
        }));

        let (server, endpoint) =
            XpcServer::bind_anonymous(tokio::runtime::Handle::current(), xpc_handler(state))
                .unwrap();
        let client = XpcClient::connect_endpoint(&endpoint).unwrap();

        let health_bytes = client
            .request("health", b"{}", Some(Duration::from_secs(5)))
            .await
            .unwrap();
        let health: serde_json::Value = serde_json::from_slice(&health_bytes).unwrap();
        assert!(health.get("phase").is_some());

        let models_bytes = client
            .request("models", b"{}", Some(Duration::from_secs(5)))
            .await
            .unwrap();
        let models: serde_json::Value = serde_json::from_slice(&models_bytes).unwrap();
        assert!(models["models"].is_array());

        let _ = client
            .request("panel_show", b"{}", Some(Duration::from_secs(5)))
            .await
            .unwrap();
        assert!(panel_shown.load(Ordering::Acquire));

        let err = client
            .request("nonexistent_method", b"{}", Some(Duration::from_secs(5)))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("unknown XPC method"));

        server.shutdown();
    }

    #[tokio::test]
    async fn stop_turn_settles_first_message_blind_spot_and_pre_send_cancellation() {
        use crate::gemini::worker::Cmd;

        let (gemini, rx) = GeminiHandle::with_receiver_for_test();
        let state = AppState::new(gemini);
        let (server, endpoint) =
            XpcServer::bind_anonymous(tokio::runtime::Handle::current(), xpc_handler(state))
                .unwrap();
        let client = XpcClient::connect_endpoint(&endpoint).unwrap();

        // Fake driver thread simulating:
        // - turn 101: cancelled BEFORE send.press() (`submitted: false`)
        // - turn 102: first message (`chatId: None`), send.press() clicked (`submitted_tx` fired),
        //   then cancelled while waiting for sidebar -> harvests `chat_first_102` and stops!
        let worker_thread = std::thread::spawn(move || {
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    Cmd::SendTurn {
                        turn_id: 101,
                        cancel,
                        reply,
                        ..
                    } => {
                        while !cancel.load(Ordering::Acquire) {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        let _ = reply.send(Ok(SendTurnOutcome {
                            submitted: false,
                            chat_id: None,
                            stopped: true,
                        }));
                    }
                    Cmd::SendTurn {
                        turn_id: 102,
                        cancel,
                        mut submitted_tx,
                        reply,
                        ..
                    } => {
                        if let Some(stx) = submitted_tx.take() {
                            let _ = stx.send(None);
                        }
                        while !cancel.load(Ordering::Acquire) {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        std::thread::sleep(Duration::from_millis(30));
                        let _ = reply.send(Ok(SendTurnOutcome {
                            submitted: true,
                            chat_id: Some("chat_first_102".into()),
                            stopped: true,
                        }));
                        break;
                    }
                    Cmd::Stop { reply, .. } => {
                        let _ = reply.send(Ok(()));
                    }
                    Cmd::Unwatch { .. } => {}
                    _ => {}
                }
            }
        });

        // 1. Pre-send cancel (turn 101):
        let stream_101 = client
            .open_stream(
                "send_turn",
                br#"{"turnId":101,"text":"unsent msg"}"#,
                Some(Duration::from_secs(5)),
            )
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(25)).await;
        let resp_101 = client
            .request(
                "stop_turn",
                br#"{"turnId":101}"#,
                Some(Duration::from_secs(5)),
            )
            .await
            .unwrap();
        let json_101: serde_json::Value = serde_json::from_slice(&resp_101).unwrap();
        assert_eq!(json_101["submitted"], false);
        assert!(json_101["chatId"].is_null());
        drop(stream_101);

        // 2. First-message post-click blind-spot cancel (turn 102):
        let mut stream_102 = client
            .open_stream(
                "send_turn",
                br#"{"turnId":102,"text":"first msg in new session"}"#,
                Some(Duration::from_secs(5)),
            )
            .await
            .unwrap();
        let ev = stream_102.next_event().await.unwrap().unwrap();
        let ev_json: serde_json::Value = serde_json::from_slice(&ev.payload).unwrap();
        assert_eq!(ev_json["type"], "submitted");

        let resp_102 = client
            .request(
                "stop_turn",
                br#"{"turnId":102}"#,
                Some(Duration::from_secs(5)),
            )
            .await
            .unwrap();
        let json_102: serde_json::Value = serde_json::from_slice(&resp_102).unwrap();
        assert_eq!(json_102["submitted"], true);
        assert_eq!(json_102["chatId"], "chat_first_102");

        drop(stream_102);
        server.shutdown();
        let _ = worker_thread.join();
    }

    #[test]
    fn quota_banner_without_answer_fails_turn_but_answered_turn_completes() {
        let (gemini, _rx) = GeminiHandle::with_receiver_for_test();
        let state = AppState::new(gemini);
        let observe = |turn_id: i64, quota_exhausted: bool, markdown: Option<&str>| {
            let (tx, mut rx) = mpsc::unbounded_channel();
            state.active_turns.lock().insert(
                turn_id,
                ActiveTurn {
                    tx,
                    chat_id: "c_1".into(),
                    last_chat_title: None,
                    last_markdown: String::new(),
                    idle_since: None,
                    finished_since: None,
                    user_seen: true,
                    started_at: Instant::now(),
                },
            );
            let row = markdown.map(|md| {
                Box::new(crate::gemini::ui::AssistantRow {
                    markdown: Some(md.into()),
                    finished: true,
                    ..Default::default()
                })
            });
            state.on_driver_event(DriverEvent::Observation {
                chat_id: "c_1".into(),
                turn_id,
                chat_title: Some("任务标题".into()),
                running: false,
                user_seen: true,
                quota_exhausted,
                row: row.clone(),
            });
            // When finished with markdown, allow the stabilization window to settle on the next tick.
            if let Some(active) = state.active_turns.lock().get_mut(&turn_id) {
                if active.finished_since.is_some() {
                    active.finished_since = Some(
                        Instant::now() - FINISHED_STABILIZATION_WINDOW - Duration::from_millis(50),
                    );
                }
            }
            if state.active_turns.lock().contains_key(&turn_id) && markdown.is_some() {
                state.on_driver_event(DriverEvent::Observation {
                    chat_id: "c_1".into(),
                    turn_id,
                    chat_title: Some("任务标题".into()),
                    running: false,
                    user_seen: true,
                    quota_exhausted,
                    row,
                });
            }
            let mut events = Vec::new();
            while let Ok(ev) = rx.try_recv() {
                events.push(serde_json::to_value(ev).unwrap());
            }
            (events, state.active_turns.lock().contains_key(&turn_id))
        };

        let (events, still_active) = observe(1, true, None);
        assert!(!still_active);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["type"], "error");
        let message = events[0]["message"].as_str().unwrap();
        assert!(message.contains("额度已用完"));

        let (events, still_active) = observe(2, true, Some("已完成"));
        assert!(!still_active);
        assert_eq!(events.last().unwrap()["type"], "done");
        assert_eq!(events.last().unwrap()["reason"], "completed");

        // Cached `QuotaState::Exhausted` alone (without a live banner) must NOT kill a slow-starting
        // turn before `user_seen` and idle fallback have settled, so post-reset turns survive; once
        // idle fallback settles with empty output, it fails as `QUOTA` instead of empty `Done`.
        state.status.lock().quota = QuotaState::Exhausted;
        let (tx3, mut rx3) = mpsc::unbounded_channel();
        state.active_turns.lock().insert(
            3,
            ActiveTurn {
                tx: tx3,
                chat_id: "c_1".into(),
                last_chat_title: None,
                last_markdown: String::new(),
                idle_since: None,
                finished_since: None,
                user_seen: false,
                started_at: Instant::now() - Duration::from_secs(12),
            },
        );
        state.on_driver_event(DriverEvent::Observation {
            chat_id: "c_1".into(),
            turn_id: 3,
            chat_title: None,
            running: false,
            user_seen: false,
            quota_exhausted: false,
            row: None,
        });
        assert!(
            state.active_turns.lock().contains_key(&3),
            "slow-starting turn without user_seen or banner must not be killed by stale pool state"
        );
        assert!(rx3.try_recv().is_err());

        state.active_turns.lock().get_mut(&3).unwrap().idle_since =
            Some(Instant::now() - IDLE_FALLBACK_WITHOUT_ROW - Duration::from_secs(1));
        state.on_driver_event(DriverEvent::Observation {
            chat_id: "c_1".into(),
            turn_id: 3,
            chat_title: None,
            running: false,
            user_seen: true,
            quota_exhausted: false,
            row: None,
        });
        assert!(!state.active_turns.lock().contains_key(&3));
        let settled_ev = serde_json::to_value(rx3.try_recv().unwrap()).unwrap();
        assert_eq!(settled_ev["type"], "error");
        assert!(settled_ev["message"]
            .as_str()
            .unwrap()
            .contains("额度已用完"));
    }

    #[test]
    fn finished_stabilization_window_captures_late_markdown_tail() {
        let (gemini, _rx) = GeminiHandle::with_receiver_for_test();
        let state = AppState::new(gemini);
        let (tx, mut rx) = mpsc::unbounded_channel();
        state.active_turns.lock().insert(
            77,
            ActiveTurn {
                tx,
                chat_id: "c_stab".into(),
                last_chat_title: None,
                last_markdown: String::new(),
                idle_since: None,
                finished_since: None,
                user_seen: true,
                started_at: Instant::now(),
            },
        );
        let send_obs = |md: &str, running: bool, finished: bool| {
            state.on_driver_event(DriverEvent::Observation {
                chat_id: "c_stab".into(),
                turn_id: 77,
                chat_title: None,
                running,
                user_seen: true,
                quota_exhausted: false,
                row: Some(Box::new(crate::gemini::ui::AssistantRow {
                    markdown: Some(md.into()),
                    finished,
                    ..Default::default()
                })),
            });
        };

        // 1. First `finished && !running` arrives with partial text -> must NOT complete immediately.
        send_obs("Hello", false, true);
        assert!(state.active_turns.lock().contains_key(&77));
        let ev1 = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
        assert_eq!(ev1["type"], "observation");
        assert!(rx.try_recv().is_err());

        // 2. Late markdown tail arrives -> resets stabilization window, still active.
        state
            .active_turns
            .lock()
            .get_mut(&77)
            .unwrap()
            .finished_since =
            Some(Instant::now() - FINISHED_STABILIZATION_WINDOW - Duration::from_millis(50));
        send_obs("Hello, full tail!", false, true);
        assert!(state.active_turns.lock().contains_key(&77));
        let ev2 = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
        assert_eq!(ev2["type"], "observation");
        assert!(rx.try_recv().is_err());

        // 3. Once unchanged for >= FINISHED_STABILIZATION_WINDOW -> emits Done with full tail.
        state
            .active_turns
            .lock()
            .get_mut(&77)
            .unwrap()
            .finished_since =
            Some(Instant::now() - FINISHED_STABILIZATION_WINDOW - Duration::from_millis(50));
        send_obs("Hello, full tail!", false, true);
        assert!(!state.active_turns.lock().contains_key(&77));
        let ev3 = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
        assert_eq!(ev3["type"], "observation");
        let done = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
        assert_eq!(done["type"], "done");
        assert_eq!(done["markdown"], "Hello, full tail!");
    }

    #[tokio::test]
    async fn duplicate_turn_id_and_concurrency_cap_are_rejected() {
        let (gemini, _rx) = GeminiHandle::with_receiver_for_test();
        let state = AppState::new(gemini);
        let (server, endpoint) = XpcServer::bind_anonymous(
            tokio::runtime::Handle::current(),
            xpc_handler(state.clone()),
        )
        .unwrap();
        let client = XpcClient::connect_endpoint(&endpoint).unwrap();

        // Pre-populate active turn 500 to test duplicate turn_id rejection.
        let (tx_existing, _rx_existing) = mpsc::unbounded_channel();
        state.active_turns.lock().insert(
            500,
            ActiveTurn {
                tx: tx_existing,
                chat_id: "c_existing".into(),
                last_chat_title: None,
                last_markdown: String::new(),
                idle_since: None,
                finished_since: None,
                user_seen: false,
                started_at: Instant::now(),
            },
        );

        let mut dup_stream = client
            .open_stream(
                "send_turn",
                br#"{"turnId":500,"text":"duplicate"}"#,
                Some(Duration::from_secs(5)),
            )
            .await
            .unwrap();
        let dup_ev = dup_stream.next_event().await.unwrap().unwrap();
        let dup_body = String::from_utf8_lossy(&dup_ev.payload);
        assert!(dup_body.contains("重复的 turn_id"), "got: {dup_body}");

        // Fill up to MAX_CONCURRENT_ACTIVE_TURNS to test concurrency cap rejection.
        for i in 1..MAX_CONCURRENT_ACTIVE_TURNS {
            let (tx, _rx) = mpsc::unbounded_channel();
            state.active_turns.lock().insert(
                600 + i as i64,
                ActiveTurn {
                    tx,
                    chat_id: format!("c_{i}"),
                    last_chat_title: None,
                    last_markdown: String::new(),
                    idle_since: None,
                    finished_since: None,
                    user_seen: false,
                    started_at: Instant::now(),
                },
            );
        }
        let mut cap_stream = client
            .open_stream(
                "send_turn",
                br#"{"turnId":999,"text":"over cap"}"#,
                Some(Duration::from_secs(5)),
            )
            .await
            .unwrap();
        let cap_ev = cap_stream.next_event().await.unwrap().unwrap();
        let cap_body = String::from_utf8_lossy(&cap_ev.payload);
        assert!(cap_body.contains("并发上限"), "got: {cap_body}");

        server.shutdown();
    }
}
