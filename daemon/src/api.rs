use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{Path, Request, State};
use axum::http::{header, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use parking_lot::Mutex;
use serde_json::json;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_stream::wrappers::UnboundedReceiverStream;
use tokio_stream::StreamExt;

use crate::gemini::setup::{self, DEFAULT_SERVER_NAME};
use crate::gemini::worker::{Event as DriverEvent, GeminiHandle, SendTurnParams};
use crate::types::{
    data_dir, quota_exhausted_message, ConfirmButtonEvent, ConfirmCardEvent, GeminiStatus,
    PressCardRequest, QuotaState, RegisterMcpRequest, RegisterMcpResponse, SelectModelRequest,
    SendTurnOutcome, SendTurnRequest, StreamEvent, WindowRequest,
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
        c.has_markdown
            && c.started_elapsed > MIN_TURN_AGE_WITH_ROW
            && idle > IDLE_FALLBACK_WITH_ROW
    } else {
        c.started_elapsed > MIN_TURN_AGE_WITHOUT_ROW && idle > IDLE_FALLBACK_WITHOUT_ROW
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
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
    pub auth_token: Option<String>,
    token_reset_epoch: AtomicU64,
    last_mcp_reg: Mutex<Option<RegisterMcpRequest>>,
    active_turns: Mutex<HashMap<i64, ActiveTurn>>,
    turn_controls: Mutex<HashMap<i64, Arc<TurnControl>>>,
    turn_control_order: Mutex<VecDeque<i64>>,
    next_turn_id: AtomicI64,
}

impl AppState {
    pub fn new(gemini: GeminiHandle, auth_token: Option<String>) -> Arc<Self> {
        Arc::new(Self {
            gemini,
            status: Mutex::new(GeminiStatus::default()),
            telemetry: Mutex::new(json!({})),
            auth_token,
            token_reset_epoch: AtomicU64::new(0),
            last_mcp_reg: Mutex::new(None),
            active_turns: Mutex::new(HashMap::new()),
            turn_controls: Mutex::new(HashMap::new()),
            turn_control_order: Mutex::new(VecDeque::new()),
            next_turn_id: AtomicI64::new(1),
        })
    }

    fn register_turn_control(&self, turn_id: i64, initial_chat_id: Option<String>) -> Arc<TurnControl> {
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
                let need_stop = !send_outcome.stopped
                    && !ctrl.stopped_once.swap(true, Ordering::AcqRel);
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
        *self.last_mcp_reg.lock() = Some(req.clone());
        let changed =
            setup::ensure_registered(&name, &req.server_url, &req.token, &req.description)
                .map_err(|e| e.to_string())?;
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
            None => {
                let server_url = self
                    .telemetry
                    .lock()
                    .get("mcp")
                    .and_then(|m| m.get("serverUrl"))
                    .and_then(|u| u.as_str())
                    .filter(|u| !u.trim().is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| "http://127.0.0.1:41937/mcp".to_string());
                let token_path = data_dir().join("mcp.token");
                let token = std::fs::read_to_string(&token_path)
                    .map(|s| s.trim().to_string())
                    .ok()
                    .filter(|s| s.len() >= 16)
                    .ok_or_else(|| {
                        "尚未获取到 DSH 插件的 MCP 凭证，请确保 DSH 正在运行".to_string()
                    })?;
                RegisterMcpRequest {
                    server_name: Some(DEFAULT_SERVER_NAME.to_string()),
                    server_url,
                    token,
                    description: "DeepSeek Harness (DSH) local coding tools bridge. Use these tools for all local file operations, code search, and shell commands; pass _dsh_sid from the [DSH sid=...] message header.".to_string(),
                    restart_if_changed: true,
                }
            }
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
                                    let since = active.finished_since.get_or_insert_with(Instant::now);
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

async fn guard_http_request(
    State(st): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    // Reject all browser cross-origin / CSRF requests unconditionally (Tauri UI uses IPC invoke).
    if req.headers().contains_key(header::ORIGIN) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "cross-origin requests are forbidden" })),
        )
            .into_response();
    }

    // Require local bearer token on every route except read-only loopback `/health` probes.
    if req.uri().path() != "/health" {
        if let Some(expected) = st.auth_token.as_deref() {
            let authorized = req
                .headers()
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("Bearer "))
                .map(|got| constant_time_eq(got.trim().as_bytes(), expected.as_bytes()))
                .unwrap_or(false);
            if !authorized {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "unauthorized" })),
                )
                    .into_response();
            }
        }
    }

    next.run(req).await
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/dashboard", get(dashboard))
        .route("/telemetry", post(update_telemetry))
        .route("/telemetry/reset", post(reset_telemetry))
        .route("/models", get(models))
        .route("/models/refresh", post(refresh_models))
        .route("/models/select", post(select_model))
        .route("/turns", post(send_turn_stream))
        .route("/turns/{turn_id}/cancel", post(stop_turn))
        .route("/chats", get(list_chats))
        .route("/chats/cleanup", post(cleanup_chats))
        .route("/chats/{chat_id}/stop", post(stop_chat))
        .route("/chats/{chat_id}/card", post(press_card))
        .route("/chats/{chat_id}", delete(delete_chat))
        .route("/window", post(set_window))
        .route("/restart", post(restart_gemini))
        .route("/selftest", post(run_selftest))
        .route("/accessibility/open", post(open_accessibility))
        .route("/mcp/register", post(register_mcp))
        .route("/mcp/repair", post(repair_mcp))
        .layer(middleware::from_fn_with_state(state.clone(), guard_http_request))
        .with_state(state)
}

async fn health(State(st): State<Arc<AppState>>) -> Json<GeminiStatus> {
    Json(st.status.lock().clone())
}

async fn dashboard(State(st): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let status = st.status.lock().clone();
    let telemetry = st.telemetry.lock().clone();
    Json(json!({
        "status": status,
        "telemetry": telemetry,
        "resetEpoch": st.current_reset_epoch(),
    }))
}

async fn update_telemetry(
    State(st): State<Arc<AppState>>,
    Json(payload): Json<serde_json::Value>,
) -> impl IntoResponse {
    let reset_epoch = st.ingest_telemetry(payload);
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "resetEpoch": reset_epoch })),
    )
}

async fn reset_telemetry(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    let reset_epoch = st.reset_token_usage();
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "resetEpoch": reset_epoch })),
    )
}

async fn list_chats(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.gemini.list_chats().await {
        Ok(chats) => (StatusCode::OK, Json(json!({ "chats": chats }))).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

async fn cleanup_chats(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.gemini.cleanup_inactive_chats().await {
        Ok(deleted) => (StatusCode::OK, Json(json!({ "ok": true, "deleted": deleted }))).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

async fn models(State(st): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let s = st.status.lock().clone();
    Json(json!({
        "phase": s.phase,
        "models": s.models,
        "currentModel": s.current_model,
        "modelsSyncedAtMs": s.models_synced_at_ms,
    }))
}

async fn refresh_models(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.gemini.refresh_models().await {
        Ok(models) => (StatusCode::OK, Json(json!({ "models": models }))).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

async fn select_model(
    State(st): State<Arc<AppState>>,
    Json(req): Json<SelectModelRequest>,
) -> impl IntoResponse {
    match st.gemini.select_model(&req.model).await {
        Ok(chosen) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "currentModel": chosen })),
        )
            .into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

fn stream_event_to_sse(ev: StreamEvent) -> Result<SseEvent, Infallible> {
    let data = serde_json::to_string(&ev).unwrap_or_default();
    Ok(SseEvent::default().data(data))
}

async fn send_turn_stream(
    State(st): State<Arc<AppState>>,
    Json(req): Json<SendTurnRequest>,
) -> Sse<impl tokio_stream::Stream<Item = Result<SseEvent, Infallible>>> {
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
        let stream = UnboundedReceiverStream::new(rx).map(stream_event_to_sse);
        return Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(10)));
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

    let stream = UnboundedReceiverStream::new(rx).map(stream_event_to_sse);

    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
}

async fn stop_turn(
    State(st): State<Arc<AppState>>,
    Path(turn_id): Path<i64>,
) -> impl IntoResponse {
    match st.stop_turn_by_id(turn_id).await {
        Ok(outcome) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "submitted": outcome.submitted,
                "chatId": outcome.chat_id,
                "stopped": outcome.stopped,
            })),
        )
            .into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

async fn stop_chat(
    State(st): State<Arc<AppState>>,
    Path(chat_id): Path<String>,
) -> impl IntoResponse {
    match st.stop_chat_by_id(&chat_id).await {
        Ok(removed_turns) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "stoppedTurns": removed_turns })),
        )
            .into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

async fn press_card(
    State(st): State<Arc<AppState>>,
    Path(chat_id): Path<String>,
    Json(req): Json<PressCardRequest>,
) -> impl IntoResponse {
    match st
        .gemini
        .press_card(&chat_id, &req.card_key, &req.button_id)
        .await
    {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

async fn delete_chat(
    State(st): State<Arc<AppState>>,
    Path(chat_id): Path<String>,
) -> impl IntoResponse {
    st.gemini.unwatch(&chat_id, None);
    match st.gemini.delete_chat(&chat_id).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

async fn set_window(
    State(st): State<Arc<AppState>>,
    Json(req): Json<WindowRequest>,
) -> impl IntoResponse {
    st.gemini.show_window(req.show);
    (StatusCode::OK, Json(json!({ "ok": true })))
}

async fn restart_gemini(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    st.gemini.restart();
    (StatusCode::OK, Json(json!({ "ok": true })))
}

async fn run_selftest(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    let items = st.gemini.selftest().await;
    (StatusCode::OK, Json(json!({ "items": items })))
}

async fn open_accessibility() -> impl IntoResponse {
    match crate::ax_guide::open_system_settings_accessibility() {
        Ok(_) => {
            crate::ax_guide::show_async();
            (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

async fn register_mcp(
    State(st): State<Arc<AppState>>,
    Json(req): Json<RegisterMcpRequest>,
) -> impl IntoResponse {
    match st.apply_mcp_registration(req) {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

async fn repair_mcp(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.repair_mcp_registration() {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    async fn send_raw_http(addr: std::net::SocketAddr, raw_req: &str) -> u16 {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(raw_req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let head = String::from_utf8_lossy(&buf);
        let status_line = head.lines().next().unwrap_or("");
        status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0)
    }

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
        let state = AppState::new(gemini, None);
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
    async fn http_guard_blocks_cross_origin_and_enforces_bearer_token() {
        let gemini = GeminiHandle::detached_for_test();
        let state = AppState::new(gemini, Some("secret-daemon-tok".into()));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router(state)).await;
        });

        let s1 = send_raw_http(
            addr,
            "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s1, 200);

        let s2 = send_raw_http(
            addr,
            "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s2, 403);

        let s3 = send_raw_http(
            addr,
            "GET /models HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s3, 401);

        let s4 = send_raw_http(
            addr,
            "GET /models HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer wrong\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s4, 401);

        let s5 = send_raw_http(
            addr,
            "GET /models HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer secret-daemon-tok\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s5, 200);

        let s6 = send_raw_http(
            addr,
            "POST /restart HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://localhost:8080\r\nAuthorization: Bearer secret-daemon-tok\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s6, 403);

        srv.abort();
    }

    async fn send_raw_http_body(addr: std::net::SocketAddr, raw_req: &str) -> (u16, String) {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(raw_req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let text = String::from_utf8_lossy(&buf).to_string();
        let status = text
            .lines()
            .next()
            .unwrap_or("")
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        let body = text
            .split_once("\r\n\r\n")
            .map(|(_, b)| b.to_string())
            .unwrap_or_default();
        (status, body)
    }

    #[tokio::test]
    async fn stop_turn_settles_first_message_blind_spot_and_pre_send_cancellation() {
        use crate::gemini::worker::Cmd;

        let (gemini, rx) = GeminiHandle::with_receiver_for_test();
        let state = AppState::new(gemini, None);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router(state)).await;
        });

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
                        // Simulate bounded sidebar harvest after active-pane stop.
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
        let body_101 = r#"{"turnId":101,"text":"unsent msg"}"#;
        let mut sse_101 = TcpStream::connect(addr).await.unwrap();
        sse_101
            .write_all(
                format!(
                    "POST /turns HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body_101.len(),
                    body_101
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(25)).await;
        let (st_101, resp_101) = send_raw_http_body(
            addr,
            "POST /turns/101/cancel HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(st_101, 200);
        let json_101: serde_json::Value = serde_json::from_str(&resp_101).unwrap();
        assert_eq!(json_101["submitted"], false);
        assert!(json_101["chatId"].is_null());
        drop(sse_101);

        // 2. First-message post-click blind-spot cancel (turn 102):
        let body_102 = r#"{"turnId":102,"text":"first msg in new session"}"#;
        let mut sse_102 = TcpStream::connect(addr).await.unwrap();
        sse_102
            .write_all(
                format!(
                    "POST /turns HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body_102.len(),
                    body_102
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        // Read initial SSE frame and confirm `submitted` event arrives BEFORE `started`!
        let mut chunk = vec![0u8; 1024];
        let mut collected = String::new();
        for _ in 0..10 {
            let n = sse_102.read(&mut chunk).await.unwrap();
            collected.push_str(&String::from_utf8_lossy(&chunk[..n]));
            if collected.contains(r#""type":"submitted""#) {
                break;
            }
        }
        assert!(collected.contains(r#""type":"submitted""#));
        assert!(!collected.contains(r#""type":"started""#));

        // Now user interrupts BEFORE `started` is emitted: `/turns/102/cancel` must wait for harvest & return `chat_first_102`!
        let (st_102, resp_102) = send_raw_http_body(
            addr,
            "POST /turns/102/cancel HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(st_102, 200);
        let json_102: serde_json::Value = serde_json::from_str(&resp_102).unwrap();
        assert_eq!(json_102["submitted"], true);
        assert_eq!(json_102["chatId"], "chat_first_102");

        drop(sse_102);
        srv.abort();
        let _ = worker_thread.join();
    }

    #[test]
    fn quota_banner_without_answer_fails_turn_but_answered_turn_completes() {
        let (gemini, _rx) = GeminiHandle::with_receiver_for_test();
        let state = AppState::new(gemini, None);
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
                    active.finished_since =
                        Some(Instant::now() - FINISHED_STABILIZATION_WINDOW - Duration::from_millis(50));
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
        assert!(settled_ev["message"].as_str().unwrap().contains("额度已用完"));
    }

    #[test]
    fn finished_stabilization_window_captures_late_markdown_tail() {
        let (gemini, _rx) = GeminiHandle::with_receiver_for_test();
        let state = AppState::new(gemini, None);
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
        state.active_turns.lock().get_mut(&77).unwrap().finished_since =
            Some(Instant::now() - FINISHED_STABILIZATION_WINDOW - Duration::from_millis(50));
        send_obs("Hello, full tail!", false, true);
        assert!(state.active_turns.lock().contains_key(&77));
        let ev2 = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
        assert_eq!(ev2["type"], "observation");
        assert!(rx.try_recv().is_err());

        // 3. Once unchanged for >= FINISHED_STABILIZATION_WINDOW -> emits Done with full tail.
        state.active_turns.lock().get_mut(&77).unwrap().finished_since =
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
        let state = AppState::new(gemini, None);
        let app = router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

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

        let post_turn = |payload: &str| {
            format!(
                "POST /turns HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(),
                payload
            )
        };
        let (dup_status, dup_body) = send_raw_http_body(
            addr,
            &post_turn(r#"{"turnId":500,"text":"duplicate"}"#),
        )
        .await;
        assert_eq!(dup_status, 200);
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
        let (cap_status, cap_body) = send_raw_http_body(
            addr,
            &post_turn(r#"{"turnId":999,"text":"over cap"}"#),
        )
        .await;
        assert_eq!(cap_status, 200);
        assert!(cap_body.contains("并发上限"), "got: {cap_body}");

        srv.abort();
    }
}
