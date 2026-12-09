use std::sync::Arc;
use std::time::Duration;

use dsh_gemini_xpc::{XpcClient, XpcError, XpcStream, DEFAULT_MACH_SERVICE_NAME};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use tokio::sync::{watch, Mutex};

fn to_napi_err(err: XpcError) -> Error {
    Error::from_reason(err.to_string())
}

fn is_idempotent_rpc(method: &str) -> bool {
    matches!(
        method,
        "health"
            | "dashboard"
            | "models"
            | "chats_list"
            | "telemetry"
            | "telemetry_reset"
            | "mcp_register"
            | "stop_turn"
            | "chat_stop"
            | "window_set"
            | "panel_show"
    )
}

#[napi]
pub fn default_xpc_service_name() -> String {
    DEFAULT_MACH_SERVICE_NAME.to_string()
}

/// Runs a real in-process macOS XPC RPC + reverse-endpoint stream round-trip through `rama-net-apple-xpc`.
#[napi]
pub async fn self_test_anonymous_xpc() -> Result<bool> {
    let handler: dsh_gemini_xpc::XpcRequestHandler = Arc::new(|req| {
        Box::pin(async move {
            match req.method.as_str() {
                "ping" => Ok(br#"{"pong":true}"#.to_vec()),
                "stream" => {
                    let stream = req
                        .stream
                        .ok_or_else(|| "missing stream endpoint".to_string())?;
                    tokio::spawn(async move {
                        let _ = stream.send_event(1, br#"{"type":"observation","step":1}"#);
                        let _ = stream.send_event(2, br#"{"type":"done"}"#);
                        stream.finish();
                    });
                    Ok(br#"{"ok":true}"#.to_vec())
                }
                other => Err(format!("unknown method: {other}")),
            }
        })
    });

    let (server, endpoint) =
        dsh_gemini_xpc::XpcServer::bind_anonymous(tokio::runtime::Handle::current(), handler)
            .map_err(to_napi_err)?;
    let client = XpcClient::connect_endpoint(&endpoint).map_err(to_napi_err)?;

    let pong = client
        .request("ping", b"{}", Some(Duration::from_secs(5)))
        .await
        .map_err(to_napi_err)?;
    if pong != br#"{"pong":true}"# {
        server.shutdown();
        return Err(Error::from_reason("unexpected XPC ping response"));
    }

    let mut stream = client
        .open_stream("stream", b"{}", Some(Duration::from_secs(5)))
        .await
        .map_err(to_napi_err)?;
    let mut count = 0u32;
    while let Some(ev) = stream.next_event().await {
        let _ = ev.map_err(to_napi_err)?;
        count += 1;
    }
    server.shutdown();
    Ok(count == 2)
}

#[napi]
pub struct NativeXpcStream {
    initial_reply: String,
    stream: Arc<Mutex<Option<XpcStream>>>,
    close_tx: watch::Sender<bool>,
    raw_cancel: watch::Sender<bool>,
}

#[napi]
impl NativeXpcStream {
    #[napi(getter)]
    pub fn initial_reply(&self) -> String {
        self.initial_reply.clone()
    }

    /// Awaits the next JSON event string from the daemon, or returns `null` when the stream ends.
    #[napi]
    pub async fn next_event(&self) -> Result<Option<String>> {
        let mut close_rx = self.close_tx.subscribe();
        if *close_rx.borrow() {
            return Ok(None);
        }

        let mut guard = tokio::select! {
            biased;
            res = close_rx.changed() => {
                if res.is_err() || *close_rx.borrow() {
                    let _ = self.raw_cancel.send(true);
                    return Ok(None);
                }
                self.stream.lock().await
            }
            g = self.stream.lock() => g,
        };
        if *close_rx.borrow() {
            if let Some(s) = guard.take() {
                s.close();
            }
            return Ok(None);
        }
        let Some(stream) = guard.as_mut() else {
            return Ok(None);
        };

        let next = tokio::select! {
            biased;
            _ = close_rx.changed() => {
                stream.close();
                None
            }
            ev = stream.next_event() => ev,
        };

        match next {
            None => {
                *guard = None;
                Ok(None)
            }
            Some(Ok(ev)) => {
                let text = String::from_utf8(ev.payload)
                    .map_err(|e| Error::from_reason(format!("invalid UTF-8 in XPC event: {e}")))?;
                Ok(Some(text))
            }
            Some(Err(err)) => {
                *guard = None;
                Err(to_napi_err(err))
            }
        }
    }

    /// Immediately closes the reverse XPC endpoint, signalling cancellation to the daemon.
    #[napi]
    pub fn close(&self) {
        let _ = self.raw_cancel.send(true);
        let _ = self.close_tx.send(true);
        if let Ok(mut guard) = self.stream.try_lock() {
            if let Some(stream) = guard.take() {
                stream.close();
            }
        }
    }
}

#[napi]
pub struct NativeXpcClient {
    service_name: String,
    client: Arc<parking_lot::Mutex<XpcClient>>,
}

#[napi]
impl NativeXpcClient {
    #[napi(constructor)]
    pub fn new(service_name: Option<String>) -> Result<Self> {
        let name = service_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_MACH_SERVICE_NAME.to_string());
        let client = XpcClient::connect_mach_service(&name).map_err(to_napi_err)?;
        Ok(Self {
            service_name: name,
            client: Arc::new(parking_lot::Mutex::new(client)),
        })
    }

    #[napi(getter)]
    pub fn service_name(&self) -> String {
        self.service_name.clone()
    }

    fn current_client(&self) -> XpcClient {
        self.client.lock().clone()
    }

    /// Replaces `failed` with a fresh MachService connection only if no concurrent task has
    /// already swapped in a newer connection.
    fn reconnect_if_same(&self, failed: &XpcClient) -> Result<XpcClient> {
        let mut guard = self.client.lock();
        if !guard.same_conn(failed) {
            return Ok(guard.clone());
        }
        let fresh = XpcClient::connect_mach_service(&self.service_name).map_err(to_napi_err)?;
        failed.cancel();
        *guard = fresh.clone();
        Ok(fresh)
    }

    #[napi]
    pub async fn request(
        &self,
        method: String,
        payload_json: String,
        timeout_ms: Option<u32>,
    ) -> Result<String> {
        let timeout = timeout_ms.map(|ms| Duration::from_millis(u64::from(ms)));
        let payload = payload_json.into_bytes();

        let used = self.current_client();
        let first = used.request(&method, &payload, timeout).await;

        let bytes = match first {
            Ok(b) => b,
            Err(XpcError::Interrupted(_)) if is_idempotent_rpc(&method) => {
                tokio::time::sleep(Duration::from_millis(100)).await;
                self.current_client()
                    .request(&method, &payload, timeout)
                    .await
                    .map_err(to_napi_err)?
            }
            Err(XpcError::Invalid(_)) if is_idempotent_rpc(&method) => {
                let fresh = self.reconnect_if_same(&used)?;
                fresh
                    .request(&method, &payload, timeout)
                    .await
                    .map_err(to_napi_err)?
            }
            Err(err @ XpcError::Invalid(_)) => {
                let _ = self.reconnect_if_same(&used);
                return Err(to_napi_err(err));
            }
            Err(err) => return Err(to_napi_err(err)),
        };

        String::from_utf8(bytes)
            .map_err(|e| Error::from_reason(format!("invalid UTF-8 in XPC reply: {e}")))
    }

    #[napi]
    pub async fn open_stream(
        &self,
        method: String,
        payload_json: String,
        timeout_ms: Option<u32>,
    ) -> Result<NativeXpcStream> {
        let timeout = timeout_ms.map(|ms| Duration::from_millis(u64::from(ms)));
        let payload = payload_json.into_bytes();

        let used = self.current_client();
        let opened = match used.open_stream(&method, &payload, timeout).await {
            Ok(s) => s,
            Err(XpcError::Interrupted(_)) => {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let retry_conn = self.current_client();
                match retry_conn.open_stream(&method, &payload, timeout).await {
                    Ok(s) => s,
                    Err(XpcError::Invalid(_)) => {
                        let fresh = self.reconnect_if_same(&retry_conn)?;
                        fresh
                            .open_stream(&method, &payload, timeout)
                            .await
                            .map_err(to_napi_err)?
                    }
                    Err(err) => return Err(to_napi_err(err)),
                }
            }
            Err(XpcError::Invalid(_)) => {
                let fresh = self.reconnect_if_same(&used)?;
                fresh
                    .open_stream(&method, &payload, timeout)
                    .await
                    .map_err(to_napi_err)?
            }
            Err(err) => return Err(to_napi_err(err)),
        };

        let initial_reply = String::from_utf8(opened.initial_reply.clone())
            .map_err(|e| Error::from_reason(format!("invalid UTF-8 in stream reply: {e}")))?;
        let (close_tx, _close_rx) = watch::channel(false);
        let raw_cancel = opened.cancel_sender();

        Ok(NativeXpcStream {
            initial_reply,
            stream: Arc::new(Mutex::new(Some(opened))),
            close_tx,
            raw_cancel,
        })
    }

    #[napi]
    pub fn close(&self) {
        self.client.lock().cancel();
    }
}
