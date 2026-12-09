use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use dsh_gemini_xpc::{
    XpcClient, XpcEndpoint, XpcError, XpcReply, XpcRequestHandler, XpcServer, XpcStream,
    XpcStreamSender, DEFAULT_MACH_SERVICE_NAME,
};
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use tokio::sync::{watch, Mutex};

fn to_napi_err(err: XpcError) -> Error {
    Error::from_reason(err.to_string())
}

fn is_idempotent_read(method: &str) -> bool {
    matches!(method, "health" | "dashboard" | "models" | "chats_list")
}

#[napi]
pub fn default_xpc_service_name() -> String {
    DEFAULT_MACH_SERVICE_NAME.to_string()
}

/// Runs a real in-process macOS XPC RPC + reverse-endpoint stream + Broker/Rendezvous handoff test.
#[napi]
pub async fn self_test_anonymous_xpc() -> Result<bool> {
    let handler: XpcRequestHandler = Arc::new(|req| {
        Box::pin(async move {
            match req.method.as_str() {
                "ping" => Ok(XpcReply::new(br#"{"pong":true}"#.to_vec())),
                "stream" => {
                    let stream = req
                        .stream
                        .ok_or_else(|| "missing stream endpoint".to_string())?;
                    tokio::spawn(async move {
                        let _ = stream.send_event(1, br#"{"type":"observation","step":1}"#);
                        let _ = stream.send_event(2, br#"{"type":"done"}"#);
                        stream.finish();
                    });
                    Ok(XpcReply::new(br#"{"ok":true}"#.to_vec()))
                }
                other => Err(format!("unknown method: {other}")),
            }
        })
    });

    let (server, endpoint) = XpcServer::bind_anonymous(tokio::runtime::Handle::current(), handler)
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

/// Anonymous macOS XPC server hosted inside Node.js (`dsh web`) to receive peer-to-peer MCP calls
/// from `dsh-gemini-mcp` shims and broadcast `notifications/tools/list_changed` events.
#[napi]
pub struct NativeXpcServer {
    server: Arc<parking_lot::Mutex<Option<XpcServer>>>,
    endpoint: XpcEndpoint,
    subscribers: Arc<parking_lot::Mutex<Vec<XpcStreamSender>>>,
    next_seq: Arc<AtomicU64>,
}

#[napi]
impl NativeXpcServer {
    /// Pushes a JSON notification line to all connected `dsh-gemini-mcp` shims.
    /// Returns the number of live shims that received the notification.
    #[napi]
    pub fn broadcast_event(&self, payload_json: String) -> u32 {
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let bytes = payload_json.as_bytes();
        let mut subs = self.subscribers.lock();
        subs.retain(|s| !s.is_closed());
        let mut delivered = 0u32;
        for s in subs.iter() {
            if s.send_event(seq, bytes) {
                delivered += 1;
            }
        }
        delivered
    }

    #[napi]
    pub fn subscriber_count(&self) -> u32 {
        let mut subs = self.subscribers.lock();
        subs.retain(|s| !s.is_closed());
        subs.len() as u32
    }

    /// Runs a real local XPC RPC + `mcp_events` round-trip directly against this server instance.
    #[napi]
    pub async fn self_test_call(&self, method: String, payload_json: String) -> Result<String> {
        let client = XpcClient::connect_endpoint(&self.endpoint).map_err(to_napi_err)?;
        let reply = client
            .request(
                &method,
                payload_json.as_bytes(),
                Some(Duration::from_secs(5)),
            )
            .await
            .map_err(to_napi_err)?;
        client.cancel();
        String::from_utf8(reply)
            .map_err(|e| Error::from_reason(format!("invalid UTF-8 in XPC reply: {e}")))
    }

    #[napi]
    pub fn close(&self) {
        if let Some(srv) = self.server.lock().take() {
            srv.shutdown();
        }
        let mut subs = self.subscribers.lock();
        for s in subs.drain(..) {
            s.finish();
        }
    }

    pub(crate) fn endpoint(&self) -> XpcEndpoint {
        self.endpoint.clone()
    }
}

/// Starts an anonymous macOS XPC server whose RPC calls invoke the JS callback
/// `(method: string, payloadJson: string) => Promise<string>`.
/// Requests to `mcp_events` automatically register a reverse-endpoint notification subscriber.
#[napi(
    ts_args_type = "onRequest: (method: string, payloadJson: string) => Promise<string>",
    ts_return_type = "Promise<NativeXpcServer>"
)]
pub fn create_xpc_server(env: Env, on_request: JsFunction) -> Result<Object> {
    let tsfn: ThreadsafeFunction<(String, String), ErrorStrategy::Fatal> = on_request
        .create_threadsafe_function(
            0,
            |ctx: napi::threadsafe_function::ThreadSafeCallContext<(String, String)>| {
                let method = ctx.env.create_string(&ctx.value.0)?;
                let payload = ctx.env.create_string(&ctx.value.1)?;
                Ok(vec![method, payload])
            },
        )?;
    let tsfn = Arc::new(tsfn);

    env.execute_tokio_future(
        async move {
            let subscribers: Arc<parking_lot::Mutex<Vec<XpcStreamSender>>> =
                Arc::new(parking_lot::Mutex::new(Vec::new()));
            let subs_handler = subscribers.clone();
            let rt = tokio::runtime::Handle::current();
            let rt_sub = rt.clone();

            let handler: XpcRequestHandler = Arc::new(move |req| {
                let tsfn = tsfn.clone();
                let subs = subs_handler.clone();
                let rt_sub = rt_sub.clone();
                Box::pin(async move {
                    if req.method == "mcp_events" {
                        let stream = req.stream.ok_or_else(|| {
                            "missing reverse stream endpoint for mcp_events".to_string()
                        })?;
                        {
                            let mut guard = subs.lock();
                            guard.retain(|s| !s.is_closed());
                            guard.push(stream.clone());
                        }
                        let subs_cleanup = subs.clone();
                        rt_sub.spawn(async move {
                            stream.closed().await;
                            subs_cleanup.lock().retain(|s| !s.is_closed());
                        });
                        return Ok(XpcReply::new(br#"{"ok":true}"#.to_vec()));
                    }

                    let payload_str = String::from_utf8(req.payload)
                        .map_err(|e| format!("invalid UTF-8 in XPC request payload: {e}"))?;
                    let promise: Promise<String> = tsfn
                        .call_async((req.method, payload_str))
                        .await
                        .map_err(|e| format!("failed to invoke JS XPC handler: {e}"))?;
                    let reply_str = promise
                        .await
                        .map_err(|e| format!("JS XPC handler rejected: {e}"))?;
                    Ok(XpcReply::new(reply_str.into_bytes()))
                })
            });

            let _ = ThreadsafeFunctionCallMode::NonBlocking;
            let (server, endpoint) = XpcServer::bind_anonymous(rt, handler).map_err(to_napi_err)?;

            Ok(NativeXpcServer {
                server: Arc::new(parking_lot::Mutex::new(Some(server))),
                endpoint,
                subscribers,
                next_seq: Arc::new(AtomicU64::new(1)),
            })
        },
        |&mut env, server| server.into_instance(env).map(|inst| inst.as_object(env)),
    )
}

#[napi]
pub struct NativeXpcStream {
    initial_reply: String,
    stream: Arc<Mutex<Option<XpcStream>>>,
    close_tx: watch::Sender<bool>,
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

        let mut guard = self.stream.lock().await;
        let Some(stream) = guard.as_mut() else {
            return Ok(None);
        };

        let next = tokio::select! {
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

    fn reconnect(&self) -> Result<XpcClient> {
        let fresh = XpcClient::connect_mach_service(&self.service_name).map_err(to_napi_err)?;
        let mut guard = self.client.lock();
        guard.cancel();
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

        let first = self
            .current_client()
            .request(&method, &payload, timeout)
            .await;

        let bytes = match first {
            Ok(b) => b,
            Err(XpcError::Interrupted(_)) if is_idempotent_read(&method) => {
                tokio::time::sleep(Duration::from_millis(100)).await;
                self.current_client()
                    .request(&method, &payload, timeout)
                    .await
                    .map_err(to_napi_err)?
            }
            Err(XpcError::Invalid(_)) if is_idempotent_read(&method) => {
                let fresh = self.reconnect()?;
                fresh
                    .request(&method, &payload, timeout)
                    .await
                    .map_err(to_napi_err)?
            }
            Err(err) => return Err(to_napi_err(err)),
        };

        String::from_utf8(bytes)
            .map_err(|e| Error::from_reason(format!("invalid UTF-8 in XPC reply: {e}")))
    }

    /// Sends an RPC request attaching a [`NativeXpcServer`]'s anonymous [`XpcEndpoint`]
    /// so `DSH Gemini.app` can broker peer-to-peer connections from `dsh-gemini-mcp` shims.
    #[napi]
    pub async fn register_server_endpoint(
        &self,
        method: String,
        payload_json: String,
        server: &NativeXpcServer,
        timeout_ms: Option<u32>,
    ) -> Result<String> {
        let timeout = timeout_ms.map(|ms| Duration::from_millis(u64::from(ms)));
        let payload = payload_json.into_bytes();
        let endpoint = server.endpoint();

        let first = self
            .current_client()
            .request_with_endpoint(&method, &payload, endpoint.clone(), timeout)
            .await;

        let bytes = match first {
            Ok(b) => b,
            Err(XpcError::Invalid(_)) => {
                let fresh = self.reconnect()?;
                fresh
                    .request_with_endpoint(&method, &payload, endpoint, timeout)
                    .await
                    .map_err(to_napi_err)?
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

        let opened = match self
            .current_client()
            .open_stream(&method, &payload, timeout)
            .await
        {
            Ok(s) => s,
            Err(XpcError::Invalid(_)) => {
                let fresh = self.reconnect()?;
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

        Ok(NativeXpcStream {
            initial_reply,
            stream: Arc::new(Mutex::new(Some(opened))),
            close_tx,
        })
    }

    #[napi]
    pub fn close(&self) {
        self.client.lock().cancel();
    }
}
