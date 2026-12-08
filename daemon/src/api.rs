use std::collections::HashMap;
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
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
use tokio::sync::mpsc;
use tokio_stream::wrappers::UnboundedReceiverStream;
use tokio_stream::StreamExt;

use crate::gemini::setup::{self, DEFAULT_SERVER_NAME};
use crate::gemini::worker::{Event as DriverEvent, GeminiHandle};
use crate::types::{
    ConfirmButtonEvent, ConfirmCardEvent, GeminiStatus, PressCardRequest, RegisterMcpRequest,
    RegisterMcpResponse, SendTurnRequest, StreamEvent, WindowRequest,
};

/// Fallback idle timeout (when Gemini has not emitted an explicit `finished` marker yet).
/// Kept well above transient UI redraw / MCP approval gaps so multi-step tool loops are not cut short.
const IDLE_FALLBACK_WITH_ROW: Duration = Duration::from_secs(12);
const IDLE_FALLBACK_WITHOUT_ROW: Duration = Duration::from_secs(20);
const MIN_TURN_AGE_WITH_ROW: Duration = Duration::from_secs(5);
const MIN_TURN_AGE_WITHOUT_ROW: Duration = Duration::from_secs(8);

struct ActiveTurn {
    tx: mpsc::UnboundedSender<StreamEvent>,
    chat_id: String,
    last_markdown: String,
    idle_since: Option<Instant>,
    user_seen: bool,
    started_at: Instant,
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
        c.started_elapsed > MIN_TURN_AGE_WITHOUT_ROW
            && idle > IDLE_FALLBACK_WITHOUT_ROW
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

pub struct AppState {
    pub gemini: GeminiHandle,
    pub status: Mutex<GeminiStatus>,
    pub telemetry: Mutex<serde_json::Value>,
    pub auth_token: Option<String>,
    active_turns: Mutex<HashMap<i64, ActiveTurn>>,
    next_turn_id: AtomicI64,
}

impl AppState {
    pub fn new(gemini: GeminiHandle, auth_token: Option<String>) -> Arc<Self> {
        Arc::new(Self {
            gemini,
            status: Mutex::new(GeminiStatus::default()),
            telemetry: Mutex::new(json!({})),
            auth_token,
            active_turns: Mutex::new(HashMap::new()),
            next_turn_id: AtomicI64::new(1),
        })
    }

    pub fn on_driver_event(self: &Arc<Self>, ev: DriverEvent) {
        match ev {
            DriverEvent::Status(s) => {
                *self.status.lock() = s;
            }
            DriverEvent::TurnSuperseded { chat_id, turn_id } => {
                if let Some(active) = self.active_turns.lock().remove(&turn_id) {
                    let _ = active.tx.send(StreamEvent::Done {
                        chat_id,
                        turn_id,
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
                running,
                user_seen,
                row,
            } => {
                let mut done_chat: Option<String> = None;
                let mut disconnected_chat: Option<String> = None;
                {
                    let mut map = self.active_turns.lock();
                    if let Some(active) = map.get_mut(&turn_id) {
                        if active.chat_id.is_empty() {
                            active.chat_id = chat_id.clone();
                        }
                        if user_seen {
                            active.user_seen = true;
                        }
                        if let Some(r) = row {
                            let md = r.markdown.unwrap_or_default();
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
                                    reason: "stopped".into(),
                                    markdown: active.last_markdown.clone(),
                                });
                                done_chat = Some(chat_id.clone());
                            } else if r.finished && !running {
                                let _ = active.tx.send(StreamEvent::Done {
                                    chat_id: chat_id.clone(),
                                    turn_id,
                                    reason: "completed".into(),
                                    markdown: active.last_markdown.clone(),
                                });
                                done_chat = Some(chat_id.clone());
                            } else if !running
                                && active.user_seen
                                && !waiting_input
                                && !has_card
                                && active.started_at.elapsed() > MIN_TURN_AGE_WITH_ROW
                            {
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
                                    let _ = active.tx.send(StreamEvent::Done {
                                        chat_id: chat_id.clone(),
                                        turn_id,
                                        reason: "completed".into(),
                                        markdown: active.last_markdown.clone(),
                                    });
                                    done_chat = Some(chat_id.clone());
                                }
                            } else {
                                active.idle_since = None;
                            }
                        } else if !running
                            && active.user_seen
                            && active.started_at.elapsed() > MIN_TURN_AGE_WITHOUT_ROW
                        {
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
                                let _ = active.tx.send(StreamEvent::Done {
                                    chat_id: chat_id.clone(),
                                    turn_id,
                                    reason: "completed".into(),
                                    markdown: active.last_markdown.clone(),
                                });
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
        .route("/models", get(models))
        .route("/models/refresh", post(refresh_models))
        .route("/turns", post(send_turn_stream))
        .route("/chats", get(list_chats))
        .route("/chats/{chat_id}/stop", post(stop_chat))
        .route("/chats/{chat_id}/card", post(press_card))
        .route("/chats/{chat_id}", delete(delete_chat))
        .route("/window", post(set_window))
        .route("/restart", post(restart_gemini))
        .route("/selftest", post(run_selftest))
        .route("/accessibility/open", post(open_accessibility))
        .route("/mcp/register", post(register_mcp))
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
    }))
}

async fn update_telemetry(
    State(st): State<Arc<AppState>>,
    Json(payload): Json<serde_json::Value>,
) -> impl IntoResponse {
    *st.telemetry.lock() = payload;
    (StatusCode::OK, Json(json!({ "ok": true })))
}

async fn list_chats(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.gemini.list_chats().await {
        Ok(chats) => (StatusCode::OK, Json(json!({ "chats": chats }))).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

async fn models(State(st): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let s = st.status.lock().clone();
    Json(json!({
        "phase": s.phase,
        "models": s.models,
        "currentModel": s.current_model,
    }))
}

async fn refresh_models(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.gemini.refresh_models().await {
        Ok(models) => (StatusCode::OK, Json(json!({ "models": models }))).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

async fn send_turn_stream(
    State(st): State<Arc<AppState>>,
    Json(req): Json<SendTurnRequest>,
) -> Sse<impl tokio_stream::Stream<Item = Result<SseEvent, Infallible>>> {
    let turn_id = req
        .turn_id
        .unwrap_or_else(|| st.next_turn_id.fetch_add(1, Ordering::Relaxed));
    let (tx, rx) = mpsc::unbounded_channel::<StreamEvent>();
    let st_clone = st.clone();

    // Register before calling send_turn so early observations are never dropped.
    st.active_turns.lock().insert(
        turn_id,
        ActiveTurn {
            tx: tx.clone(),
            chat_id: req.chat_id.clone().unwrap_or_default(),
            last_markdown: String::new(),
            idle_since: None,
            user_seen: false,
            started_at: Instant::now(),
        },
    );

    // Immediately clean up `active_turns` and `watches` as soon as the SSE client disconnects,
    // even if no new `DriverEvent::Observation` arrives.
    let st_disconnect = st.clone();
    let tx_disconnect = tx.clone();
    tokio::spawn(async move {
        tx_disconnect.closed().await;
        let orphaned_chat = st_disconnect
            .active_turns
            .lock()
            .remove(&turn_id)
            .map(|a| a.chat_id)
            .filter(|c| !c.is_empty());
        if let Some(cid) = orphaned_chat {
            st_disconnect.gemini.unwatch(&cid, Some(turn_id));
        }
    });

    tokio::spawn(async move {
        if tx.is_closed() {
            st_clone.active_turns.lock().remove(&turn_id);
            return;
        }
        let images: Vec<PathBuf> = req.images.into_iter().map(PathBuf::from).collect();
        match st_clone
            .gemini
            .send_turn(turn_id, req.chat_id, req.text, images, req.model)
            .await
        {
            Ok(chat_id) => {
                if let Some(active) = st_clone.active_turns.lock().get_mut(&turn_id) {
                    active.chat_id = chat_id.clone();
                }
                if tx
                    .send(StreamEvent::Started {
                        chat_id: chat_id.clone(),
                        turn_id,
                    })
                    .is_err()
                {
                    st_clone.active_turns.lock().remove(&turn_id);
                    st_clone.gemini.unwatch(&chat_id, Some(turn_id));
                }
            }
            Err(message) => {
                st_clone.active_turns.lock().remove(&turn_id);
                let _ = tx.send(StreamEvent::Error { message });
            }
        }
    });

    let stream = UnboundedReceiverStream::new(rx).map(|ev| {
        let data = serde_json::to_string(&ev).unwrap_or_else(|_| "{}".into());
        Ok::<SseEvent, Infallible>(SseEvent::default().data(data))
    });

    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
}

async fn stop_chat(
    State(st): State<Arc<AppState>>,
    Path(chat_id): Path<String>,
) -> impl IntoResponse {
    let removed_turns: Vec<i64> = {
        let mut map = st.active_turns.lock();
        let ids: Vec<i64> = map
            .iter()
            .filter(|(_, a)| a.chat_id == chat_id)
            .map(|(k, _)| *k)
            .collect();
        for id in &ids {
            if let Some(a) = map.remove(id) {
                let _ = a.tx.send(StreamEvent::Done {
                    chat_id: chat_id.clone(),
                    turn_id: *id,
                    reason: "stopped".into(),
                    markdown: a.last_markdown,
                });
            }
        }
        ids
    };
    st.gemini.unwatch(&chat_id, None);
    match st.gemini.stop(&chat_id).await {
        Ok(()) => (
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
    match st.gemini.press_card(&chat_id, &req.card_key, &req.button_id).await {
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
    let name = req.server_name.as_deref().unwrap_or(DEFAULT_SERVER_NAME);
    match setup::ensure_registered(name, &req.server_url, &req.token, &req.description) {
        Ok(changed) => {
            let restarted = changed && req.restart_if_changed;
            if restarted {
                st.gemini.restart();
            }
            (
                StatusCode::OK,
                Json(RegisterMcpResponse { changed, restarted }),
            )
                .into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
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
        // 4s gap during MCP tool call / UI redraw must NOT cut off the stream.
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
        // Sustained idle past threshold with markdown closes cleanly.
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

    #[tokio::test]
    async fn http_guard_blocks_cross_origin_and_enforces_bearer_token() {
        let gemini = GeminiHandle::detached_for_test();
        let state = AppState::new(gemini, Some("secret-daemon-tok".into()));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router(state)).await;
        });

        // 1. `/health` without Origin works for loopback readiness checks.
        let s1 = send_raw_http(addr, "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").await;
        assert_eq!(s1, 200);

        // 2. `/health` WITH Origin header (browser cross-origin probe) is rejected with 403.
        let s2 = send_raw_http(
            addr,
            "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s2, 403);

        // 3. Protected endpoint without Bearer token returns 401.
        let s3 = send_raw_http(addr, "GET /models HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").await;
        assert_eq!(s3, 401);

        // 4. Protected endpoint with wrong Bearer token returns 401.
        let s4 = send_raw_http(
            addr,
            "GET /models HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer wrong\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s4, 401);

        // 5. Protected endpoint with valid Bearer token succeeds.
        let s5 = send_raw_http(
            addr,
            "GET /models HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer secret-daemon-tok\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s5, 200);

        // 6. Protected endpoint WITH valid Bearer token AND Origin header is still rejected with 403.
        let s6 = send_raw_http(
            addr,
            "POST /restart HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://localhost:8080\r\nAuthorization: Bearer secret-daemon-tok\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s6, 403);

        srv.abort();
    }
}
