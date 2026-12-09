//! Native macOS XPC transport for `dsh-gemini`, built on `rama-net-apple-xpc`.
//!
//! Supports:
//! - LaunchAgent-backed `MachServices` (`io.dsh.gemini-daemon.xpc`) with on-demand launch
//! - Anonymous XPC endpoints (`XpcEndpoint::anonymous_channel`) for in-process end-to-end tests
//! - Same-UID kernel peer verification via `XpcConnection::euid()`
//! - Request/reply RPC and full-duplex reverse-endpoint event streams with instant disconnect detection

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub use rama_net_apple_xpc::XpcEndpoint;
use rama_net_apple_xpc::{
    XpcClientConfig, XpcConnection, XpcConnectionError, XpcError as RamaXpcError, XpcEvent,
    XpcListener, XpcListenerConfig, XpcMessage,
};
use tokio::sync::{mpsc, watch};

pub const DEFAULT_MACH_SERVICE_NAME: &str = "io.dsh.gemini-daemon.xpc";
pub const LAUNCH_AGENT_LABEL: &str = "io.dsh.gemini-daemon";

const KEY_METHOD: &str = "method";
const KEY_PAYLOAD: &str = "payload";
const KEY_OK: &str = "ok";
const KEY_ERROR: &str = "error";
const KEY_ENDPOINT: &str = "endpoint";
const KEY_STREAM_ENDPOINT: &str = "stream_endpoint";
const KEY_SEQ: &str = "seq";
const KEY_EOF: &str = "eof";

#[derive(Debug, Clone)]
pub enum XpcError {
    Interrupted(String),
    Invalid(String),
    Remote(String),
    Timeout(String),
    Protocol(String),
}

impl std::fmt::Display for XpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            XpcError::Interrupted(s) => write!(f, "XPC connection interrupted: {s}"),
            XpcError::Invalid(s) => write!(f, "XPC connection invalid: {s}"),
            XpcError::Remote(s) => write!(f, "{s}"),
            XpcError::Timeout(s) => write!(f, "XPC request timed out: {s}"),
            XpcError::Protocol(s) => write!(f, "XPC protocol error: {s}"),
        }
    }
}

impl std::error::Error for XpcError {}

impl From<RamaXpcError> for XpcError {
    fn from(err: RamaXpcError) -> Self {
        match err {
            RamaXpcError::Connection(XpcConnectionError::Interrupted) => {
                XpcError::Interrupted("connection interrupted".into())
            }
            RamaXpcError::Connection(other) => XpcError::Invalid(other.to_string()),
            other => XpcError::Protocol(other.to_string()),
        }
    }
}

fn dict_take_string(map: &mut BTreeMap<String, XpcMessage>, key: &str) -> Option<String> {
    match map.remove(key) {
        Some(XpcMessage::String(s)) => Some(s),
        _ => None,
    }
}

fn dict_take_data(map: &mut BTreeMap<String, XpcMessage>, key: &str) -> Option<Vec<u8>> {
    match map.remove(key) {
        Some(XpcMessage::Data(b)) => Some(b),
        _ => None,
    }
}

fn dict_take_bool(map: &mut BTreeMap<String, XpcMessage>, key: &str) -> Option<bool> {
    match map.remove(key) {
        Some(XpcMessage::Bool(b)) => Some(b),
        _ => None,
    }
}

fn dict_take_u64(map: &mut BTreeMap<String, XpcMessage>, key: &str) -> Option<u64> {
    match map.remove(key) {
        Some(XpcMessage::Uint64(v)) => Some(v),
        _ => None,
    }
}

fn dict_take_endpoint(map: &mut BTreeMap<String, XpcMessage>, key: &str) -> Option<XpcEndpoint> {
    match map.remove(key) {
        Some(XpcMessage::Endpoint(ep)) => Some(ep),
        _ => None,
    }
}

/// Server-side handle to push streaming events back to a client over its reverse XPC endpoint.
#[derive(Clone)]
pub struct XpcStreamSender {
    tx: mpsc::UnboundedSender<StreamCmd>,
    closed_rx: watch::Receiver<bool>,
    finished: Arc<AtomicBool>,
}

enum StreamCmd {
    Event { seq: u64, payload: Vec<u8> },
    Finish,
}

impl XpcStreamSender {
    fn from_endpoint(endpoint: XpcEndpoint, rt: &tokio::runtime::Handle) -> Option<Self> {
        let mut conn = endpoint.into_connection().ok()?;
        let (tx, mut rx) = mpsc::unbounded_channel::<StreamCmd>();
        let (closed_tx, closed_rx) = watch::channel(false);
        let finished = Arc::new(AtomicBool::new(false));
        let finished_task = finished.clone();

        rt.spawn(async move {
            loop {
                tokio::select! {
                    ev = conn.recv() => {
                        match ev {
                            None | Some(XpcEvent::Error(_)) => break,
                            Some(_) => {}
                        }
                    }
                    cmd = rx.recv() => {
                        match cmd {
                            Some(StreamCmd::Event { seq, payload }) => {
                                let mut dict = BTreeMap::new();
                                dict.insert(KEY_SEQ.to_string(), XpcMessage::Uint64(seq));
                                dict.insert(KEY_EOF.to_string(), XpcMessage::Bool(false));
                                dict.insert(KEY_PAYLOAD.to_string(), XpcMessage::Data(payload));
                                if conn.send(XpcMessage::Dictionary(dict)).is_err() {
                                    break;
                                }
                            }
                            Some(StreamCmd::Finish) => {
                                let mut dict = BTreeMap::new();
                                dict.insert(KEY_EOF.to_string(), XpcMessage::Bool(true));
                                let _ = conn.send(XpcMessage::Dictionary(dict));
                                break;
                            }
                            None => break,
                        }
                    }
                }
            }
            finished_task.store(true, Ordering::Release);
            conn.cancel();
            let _ = closed_tx.send(true);
        });

        Some(Self {
            tx,
            closed_rx,
            finished,
        })
    }

    pub fn is_closed(&self) -> bool {
        *self.closed_rx.borrow() || self.finished.load(Ordering::Acquire)
    }

    pub async fn closed(&self) {
        let mut rx = self.closed_rx.clone();
        while !*rx.borrow() {
            if rx.changed().await.is_err() {
                break;
            }
        }
    }

    pub fn send_event(&self, seq: u64, payload_json: &[u8]) -> bool {
        if self.is_closed() {
            return false;
        }
        self.tx
            .send(StreamCmd::Event {
                seq,
                payload: payload_json.to_vec(),
            })
            .is_ok()
    }

    pub fn finish(&self) {
        if self.finished.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.tx.send(StreamCmd::Finish);
    }
}

/// Incoming RPC request passed to the server handler.
pub struct XpcRequest {
    pub method: String,
    pub payload: Vec<u8>,
    pub peer_id: u64,
    pub peer_pid: i32,
    pub endpoint: Option<XpcEndpoint>,
    pub stream: Option<XpcStreamSender>,
}

/// Reply returned by an [`XpcRequestHandler`], optionally attaching an [`XpcEndpoint`]
/// (for Broker / Rendezvous endpoint hand-off).
#[derive(Clone)]
pub struct XpcReply {
    pub payload: Vec<u8>,
    pub endpoint: Option<XpcEndpoint>,
}

impl XpcReply {
    pub fn new(payload: Vec<u8>) -> Self {
        Self {
            payload,
            endpoint: None,
        }
    }

    pub fn with_endpoint(payload: Vec<u8>, endpoint: XpcEndpoint) -> Self {
        Self {
            payload,
            endpoint: Some(endpoint),
        }
    }
}

impl From<Vec<u8>> for XpcReply {
    fn from(payload: Vec<u8>) -> Self {
        Self::new(payload)
    }
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type XpcRequestHandler =
    Arc<dyn Fn(XpcRequest) -> BoxFuture<'static, Result<XpcReply, String>> + Send + Sync>;
pub type PeerDisconnectHook = Arc<dyn Fn(u64) + Send + Sync>;

static NEXT_PEER_ID: AtomicU64 = AtomicU64::new(1);

/// macOS XPC server backed by either a LaunchAgent MachService or an anonymous listener.
pub struct XpcServer {
    shutdown_tx: watch::Sender<bool>,
}

impl XpcServer {
    pub fn bind_mach_service(
        service_name: &str,
        rt: tokio::runtime::Handle,
        handler: XpcRequestHandler,
    ) -> Result<Self, XpcError> {
        Self::bind_mach_service_with_disconnect(service_name, rt, handler, None)
    }

    pub fn bind_mach_service_with_disconnect(
        service_name: &str,
        rt: tokio::runtime::Handle,
        handler: XpcRequestHandler,
        on_disconnect: Option<PeerDisconnectHook>,
    ) -> Result<Self, XpcError> {
        let mut listener = XpcListener::bind(
            XpcListenerConfig::new(service_name.to_string())
                .with_target_queue_label("io.dsh.gemini.xpc.listener".into()),
        )?;
        let expected_uid = unsafe { libc::geteuid() };
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let rt_accept = rt.clone();
        rt.spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            listener.cancel();
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Some(peer) = accepted else {
                            if let Some(reason) = listener.termination_reason() {
                                log::warn!("XPC listener terminated: {reason}");
                            }
                            break;
                        };
                        Self::spawn_peer(
                            peer,
                            expected_uid,
                            &rt_accept,
                            handler.clone(),
                            on_disconnect.clone(),
                        );
                    }
                }
            }
        });

        Ok(Self { shutdown_tx })
    }

    pub fn bind_anonymous(
        rt: tokio::runtime::Handle,
        handler: XpcRequestHandler,
    ) -> Result<(Self, XpcEndpoint), XpcError> {
        Self::bind_anonymous_with_disconnect(rt, handler, None)
    }

    pub fn bind_anonymous_with_disconnect(
        rt: tokio::runtime::Handle,
        handler: XpcRequestHandler,
        on_disconnect: Option<PeerDisconnectHook>,
    ) -> Result<(Self, XpcEndpoint), XpcError> {
        let (mut listener_conn, endpoint) =
            XpcEndpoint::anonymous_channel(Some("io.dsh.gemini.xpc.anon-listener"))?;
        let expected_uid = unsafe { libc::geteuid() };
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let rt_accept = rt.clone();
        rt.spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            listener_conn.cancel();
                            break;
                        }
                    }
                    ev = listener_conn.recv() => {
                        match ev {
                            Some(XpcEvent::Connection(peer)) => {
                                Self::spawn_peer(
                                    peer,
                                    expected_uid,
                                    &rt_accept,
                                    handler.clone(),
                                    on_disconnect.clone(),
                                );
                            }
                            Some(XpcEvent::Error(_)) | None => break,
                            Some(XpcEvent::Message(_)) => {}
                        }
                    }
                }
            }
        });

        Ok((Self { shutdown_tx }, endpoint))
    }

    fn spawn_peer(
        mut peer: XpcConnection,
        expected_uid: u32,
        rt: &tokio::runtime::Handle,
        handler: XpcRequestHandler,
        on_disconnect: Option<PeerDisconnectHook>,
    ) {
        let peer_uid = peer.euid();
        let peer_pid = peer.pid();
        if peer_uid != expected_uid {
            log::warn!(
                "rejecting XPC peer pid={peer_pid} uid={peer_uid} (expected uid={expected_uid})"
            );
            peer.cancel();
            return;
        }

        let peer_id = NEXT_PEER_ID.fetch_add(1, Ordering::Relaxed);
        let rt_req = rt.clone();
        rt.spawn(async move {
            while let Some(ev) = peer.recv().await {
                match ev {
                    XpcEvent::Message(received) => {
                        let handler_clone = handler.clone();
                        let rt_stream = rt_req.clone();
                        rt_req.spawn(async move {
                            let mut dict = match received.message() {
                                XpcMessage::Dictionary(map) => map.clone(),
                                _ => {
                                    let mut reply = BTreeMap::new();
                                    reply.insert(KEY_OK.to_string(), XpcMessage::Bool(false));
                                    reply.insert(
                                        KEY_ERROR.to_string(),
                                        XpcMessage::String("expected dictionary request".into()),
                                    );
                                    let _ = received.reply(XpcMessage::Dictionary(reply));
                                    return;
                                }
                            };
                            let method =
                                dict_take_string(&mut dict, KEY_METHOD).unwrap_or_default();
                            let payload =
                                dict_take_data(&mut dict, KEY_PAYLOAD).unwrap_or_default();
                            let endpoint = dict_take_endpoint(&mut dict, KEY_ENDPOINT);
                            let stream = dict_take_endpoint(&mut dict, KEY_STREAM_ENDPOINT)
                                .and_then(|ep| XpcStreamSender::from_endpoint(ep, &rt_stream));

                            let result = handler_clone(XpcRequest {
                                method,
                                payload,
                                peer_id,
                                peer_pid,
                                endpoint,
                                stream,
                            })
                            .await;

                            let mut reply = BTreeMap::new();
                            match result {
                                Ok(ok_reply) => {
                                    reply.insert(KEY_OK.to_string(), XpcMessage::Bool(true));
                                    reply.insert(
                                        KEY_PAYLOAD.to_string(),
                                        XpcMessage::Data(ok_reply.payload),
                                    );
                                    if let Some(ep) = ok_reply.endpoint {
                                        reply.insert(
                                            KEY_ENDPOINT.to_string(),
                                            XpcMessage::Endpoint(ep),
                                        );
                                    }
                                }
                                Err(err) => {
                                    reply.insert(KEY_OK.to_string(), XpcMessage::Bool(false));
                                    reply.insert(KEY_ERROR.to_string(), XpcMessage::String(err));
                                }
                            }
                            let _ = received.reply(XpcMessage::Dictionary(reply));
                        });
                    }
                    XpcEvent::Error(_) => break,
                    XpcEvent::Connection(_) => {}
                }
            }
            if let Some(cb) = on_disconnect {
                cb(peer_id);
            }
        });
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }
}

impl Drop for XpcServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Incoming event from a reverse-endpoint XPC stream.
#[derive(Debug, Clone)]
pub struct XpcStreamEvent {
    pub seq: u64,
    pub payload: Vec<u8>,
}

/// Client-side handle for an active reverse-endpoint XPC stream.
pub struct XpcStream {
    pub initial_reply: Vec<u8>,
    rx: mpsc::UnboundedReceiver<Result<XpcStreamEvent, XpcError>>,
    cancel_tx: watch::Sender<bool>,
}

impl XpcStream {
    pub async fn next_event(&mut self) -> Option<Result<XpcStreamEvent, XpcError>> {
        self.rx.recv().await
    }

    pub fn close(&self) {
        let _ = self.cancel_tx.send(true);
    }
}

impl Drop for XpcStream {
    fn drop(&mut self) {
        self.close();
    }
}

/// Client connection to either a LaunchAgent MachService or an anonymous XPC endpoint.
#[derive(Clone)]
pub struct XpcClient {
    conn: Arc<XpcConnection>,
}

impl XpcClient {
    pub fn connect_mach_service(service_name: &str) -> Result<Self, XpcError> {
        let conn = XpcConnection::connect(
            XpcClientConfig::new(service_name.to_string())
                .with_target_queue_label("io.dsh.gemini.xpc.client".into()),
        )?;
        Ok(Self {
            conn: Arc::new(conn),
        })
    }

    pub fn connect_endpoint(endpoint: &XpcEndpoint) -> Result<Self, XpcError> {
        let conn = endpoint.clone().into_connection()?;
        Ok(Self {
            conn: Arc::new(conn),
        })
    }

    pub fn cancel(&self) {
        self.conn.cancel();
    }

    /// Sends an RPC request and awaits the reply.
    pub async fn request(
        &self,
        method: &str,
        payload: &[u8],
        timeout: Option<Duration>,
    ) -> Result<Vec<u8>, XpcError> {
        let mut dict = BTreeMap::new();
        dict.insert(
            KEY_METHOD.to_string(),
            XpcMessage::String(method.to_string()),
        );
        dict.insert(KEY_PAYLOAD.to_string(), XpcMessage::Data(payload.to_vec()));
        let reply = self
            .send_with_reply(XpcMessage::Dictionary(dict), timeout)
            .await?;
        Ok(reply.payload)
    }

    /// Sends an RPC request attaching an [`XpcEndpoint`] (e.g. registering an anonymous MCP server).
    pub async fn request_with_endpoint(
        &self,
        method: &str,
        payload: &[u8],
        endpoint: XpcEndpoint,
        timeout: Option<Duration>,
    ) -> Result<Vec<u8>, XpcError> {
        let mut dict = BTreeMap::new();
        dict.insert(
            KEY_METHOD.to_string(),
            XpcMessage::String(method.to_string()),
        );
        dict.insert(KEY_PAYLOAD.to_string(), XpcMessage::Data(payload.to_vec()));
        dict.insert(KEY_ENDPOINT.to_string(), XpcMessage::Endpoint(endpoint));
        let reply = self
            .send_with_reply(XpcMessage::Dictionary(dict), timeout)
            .await?;
        Ok(reply.payload)
    }

    /// Sends an RPC request expecting an [`XpcEndpoint`] in the reply (Broker / Rendezvous lookup).
    pub async fn request_endpoint(
        &self,
        method: &str,
        payload: &[u8],
        timeout: Option<Duration>,
    ) -> Result<(Vec<u8>, XpcEndpoint), XpcError> {
        let mut dict = BTreeMap::new();
        dict.insert(
            KEY_METHOD.to_string(),
            XpcMessage::String(method.to_string()),
        );
        dict.insert(KEY_PAYLOAD.to_string(), XpcMessage::Data(payload.to_vec()));
        let reply = self
            .send_with_reply(XpcMessage::Dictionary(dict), timeout)
            .await?;
        let ep = reply
            .endpoint
            .ok_or_else(|| XpcError::Protocol("missing endpoint in XPC reply".into()))?;
        Ok((reply.payload, ep))
    }

    /// Opens a full-duplex reverse-endpoint stream for a streaming RPC (such as `send_turn`).
    pub async fn open_stream(
        &self,
        method: &str,
        payload: &[u8],
        timeout: Option<Duration>,
    ) -> Result<XpcStream, XpcError> {
        let (mut listener_conn, endpoint) =
            XpcEndpoint::anonymous_channel(Some("io.dsh.gemini.xpc.stream-rx"))?;
        let (tx, rx) = mpsc::unbounded_channel::<Result<XpcStreamEvent, XpcError>>();
        let (cancel_tx, mut cancel_rx) = watch::channel(false);

        tokio::spawn(async move {
            // 1. Wait for the server to connect back via our anonymous endpoint.
            let mut peer = loop {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            listener_conn.cancel();
                            return;
                        }
                    }
                    ev = listener_conn.recv() => {
                        match ev {
                            Some(XpcEvent::Connection(peer)) => break peer,
                            Some(XpcEvent::Error(err)) => {
                                let _ = tx.send(Err(XpcError::Invalid(err.to_string())));
                                listener_conn.cancel();
                                return;
                            }
                            None => return,
                            Some(XpcEvent::Message(_)) => {}
                        }
                    }
                }
            };

            // 2. Pump stream events from the server's reverse connection until EOF or disconnect.
            loop {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            peer.cancel();
                            listener_conn.cancel();
                            return;
                        }
                    }
                    ev = peer.recv() => {
                        match ev {
                            Some(XpcEvent::Message(received)) => {
                                if let XpcMessage::Dictionary(mut dict) = received.into_message() {
                                    if dict_take_bool(&mut dict, KEY_EOF).unwrap_or(false) {
                                        break;
                                    }
                                    let seq = dict_take_u64(&mut dict, KEY_SEQ).unwrap_or(0);
                                    let bytes = dict_take_data(&mut dict, KEY_PAYLOAD).unwrap_or_default();
                                    if tx.send(Ok(XpcStreamEvent { seq, payload: bytes })).is_err() {
                                        break;
                                    }
                                }
                            }
                            Some(XpcEvent::Error(err)) => {
                                let mapped = match err {
                                    XpcConnectionError::Interrupted => XpcError::Interrupted(err.to_string()),
                                    other => XpcError::Invalid(other.to_string()),
                                };
                                let _ = tx.send(Err(mapped));
                                break;
                            }
                            None => break,
                            Some(XpcEvent::Connection(_)) => {}
                        }
                    }
                }
            }

            peer.cancel();
            listener_conn.cancel();
        });

        let mut dict = BTreeMap::new();
        dict.insert(
            KEY_METHOD.to_string(),
            XpcMessage::String(method.to_string()),
        );
        dict.insert(KEY_PAYLOAD.to_string(), XpcMessage::Data(payload.to_vec()));
        dict.insert(
            KEY_STREAM_ENDPOINT.to_string(),
            XpcMessage::Endpoint(endpoint),
        );

        match self
            .send_with_reply(XpcMessage::Dictionary(dict), timeout)
            .await
        {
            Ok(reply) => Ok(XpcStream {
                initial_reply: reply.payload,
                rx,
                cancel_tx,
            }),
            Err(err) => {
                let _ = cancel_tx.send(true);
                Err(err)
            }
        }
    }

    async fn send_with_reply(
        &self,
        msg: XpcMessage,
        timeout: Option<Duration>,
    ) -> Result<XpcReply, XpcError> {
        let fut = self.conn.send_request(msg);
        let reply = match timeout {
            Some(dur) => match tokio::time::timeout(dur, fut).await {
                Ok(res) => res?,
                Err(_) => return Err(XpcError::Timeout(format!("exceeded {}ms", dur.as_millis()))),
            },
            None => fut.await?,
        };

        let XpcMessage::Dictionary(mut dict) = reply else {
            return Err(XpcError::Protocol(
                "unexpected non-dictionary XPC reply".into(),
            ));
        };
        let ok = dict_take_bool(&mut dict, KEY_OK).unwrap_or(false);
        if ok {
            Ok(XpcReply {
                payload: dict_take_data(&mut dict, KEY_PAYLOAD).unwrap_or_default(),
                endpoint: dict_take_endpoint(&mut dict, KEY_ENDPOINT),
            })
        } else {
            let err_msg =
                dict_take_string(&mut dict, KEY_ERROR).unwrap_or_else(|| "remote XPC error".into());
            Err(XpcError::Remote(err_msg))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn anonymous_xpc_rpc_and_error_handling() {
        let handler: XpcRequestHandler = Arc::new(|req| {
            Box::pin(async move {
                match req.method.as_str() {
                    "echo" => {
                        let mut v: serde_json::Value =
                            serde_json::from_slice(&req.payload).unwrap_or_default();
                        v["peerPid"] = json!(req.peer_pid);
                        Ok(XpcReply::new(serde_json::to_vec(&v).unwrap()))
                    }
                    "fail" => Err("boom from server".into()),
                    other => Err(format!("unknown method: {other}")),
                }
            })
        });

        let (server, endpoint) =
            XpcServer::bind_anonymous(tokio::runtime::Handle::current(), handler).unwrap();
        let client = XpcClient::connect_endpoint(&endpoint).unwrap();

        let body = serde_json::to_vec(&json!({ "hello": "xpc" })).unwrap();
        let reply = client
            .request("echo", &body, Some(Duration::from_secs(5)))
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&reply).unwrap();
        assert_eq!(parsed["hello"], "xpc");
        assert_eq!(parsed["peerPid"], std::process::id());

        let err = client
            .request("fail", b"{}", Some(Duration::from_secs(5)))
            .await
            .unwrap_err();
        assert!(matches!(err, XpcError::Remote(msg) if msg == "boom from server"));

        server.shutdown();
    }

    #[tokio::test]
    async fn anonymous_xpc_stream_delivers_events_and_detects_disconnect() {
        let disconnect_flag = Arc::new(AtomicBool::new(false));
        let disconnect_flag_srv = disconnect_flag.clone();

        let handler: XpcRequestHandler = Arc::new(move |req| {
            let flag = disconnect_flag_srv.clone();
            Box::pin(async move {
                match req.method.as_str() {
                    "stream_ok" => {
                        let stream = req.stream.expect("stream sender");
                        tokio::spawn(async move {
                            for seq in 1..=3u64 {
                                let ev = serde_json::to_vec(&json!({ "step": seq })).unwrap();
                                assert!(stream.send_event(seq, &ev));
                                tokio::time::sleep(Duration::from_millis(10)).await;
                            }
                            stream.finish();
                        });
                        Ok(XpcReply::new(
                            serde_json::to_vec(&json!({ "started": true })).unwrap(),
                        ))
                    }
                    "stream_until_drop" => {
                        let stream = req.stream.expect("stream sender");
                        tokio::spawn(async move {
                            let _ = stream.send_event(1, br#"{"alive":true}"#);
                            stream.closed().await;
                            flag.store(true, Ordering::Release);
                        });
                        Ok(XpcReply::new(
                            serde_json::to_vec(&json!({ "started": true })).unwrap(),
                        ))
                    }
                    _ => Err("unknown".into()),
                }
            })
        });

        let (server, endpoint) =
            XpcServer::bind_anonymous(tokio::runtime::Handle::current(), handler).unwrap();
        let client = XpcClient::connect_endpoint(&endpoint).unwrap();

        let mut stream = client
            .open_stream("stream_ok", b"{}", Some(Duration::from_secs(5)))
            .await
            .unwrap();
        let init: serde_json::Value = serde_json::from_slice(&stream.initial_reply).unwrap();
        assert_eq!(init["started"], true);

        let mut received = Vec::new();
        while let Some(ev) = stream.next_event().await {
            let ev = ev.unwrap();
            let v: serde_json::Value = serde_json::from_slice(&ev.payload).unwrap();
            received.push((ev.seq, v["step"].as_u64().unwrap()));
        }
        assert_eq!(received, vec![(1, 1), (2, 2), (3, 3)]);

        let mut stream2 = client
            .open_stream("stream_until_drop", b"{}", Some(Duration::from_secs(5)))
            .await
            .unwrap();
        let first = stream2.next_event().await.unwrap().unwrap();
        assert_eq!(first.seq, 1);
        drop(stream2);

        for _ in 0..50 {
            if disconnect_flag.load(Ordering::Acquire) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            disconnect_flag.load(Ordering::Acquire),
            "server should observe client stream drop via XPC_ERROR_CONNECTION_INVALID"
        );

        server.shutdown();
    }

    #[tokio::test]
    async fn broker_rendezvous_and_peer_disconnect_cleanup() {
        let slot: Arc<std::sync::Mutex<Option<(u64, XpcEndpoint)>>> =
            Arc::new(std::sync::Mutex::new(None));
        let slot_req = slot.clone();
        let slot_disc = slot.clone();

        let broker_handler: XpcRequestHandler = Arc::new(move |req| {
            let slot = slot_req.clone();
            Box::pin(async move {
                match req.method.as_str() {
                    "register" => {
                        let ep = req.endpoint.ok_or_else(|| "missing endpoint".to_string())?;
                        *slot.lock().unwrap() = Some((req.peer_id, ep));
                        Ok(XpcReply::new(br#"{"ok":true}"#.to_vec()))
                    }
                    "resolve" => {
                        let ep = slot
                            .lock()
                            .unwrap()
                            .as_ref()
                            .map(|(_, ep)| ep.clone())
                            .ok_or_else(|| "no endpoint".to_string())?;
                        Ok(XpcReply::with_endpoint(br#"{"ok":true}"#.to_vec(), ep))
                    }
                    _ => Err("unknown".into()),
                }
            })
        });
        let disconnect_hook: PeerDisconnectHook = Arc::new(move |peer_id| {
            let mut g = slot_disc.lock().unwrap();
            if g.as_ref().map(|(id, _)| *id) == Some(peer_id) {
                *g = None;
            }
        });

        let (broker, broker_ep) = XpcServer::bind_anonymous_with_disconnect(
            tokio::runtime::Handle::current(),
            broker_handler,
            Some(disconnect_hook),
        )
        .unwrap();

        // Provider server (simulates `dsh web` MCP bridge)
        let provider_handler: XpcRequestHandler = Arc::new(|req| {
            Box::pin(async move {
                match req.method.as_str() {
                    "mcp_rpc" => Ok(XpcReply::new(req.payload)),
                    "mcp_events" => {
                        let s = req.stream.expect("events stream");
                        tokio::spawn(async move {
                            let _ = s
                                .send_event(1, br#"{"method":"notifications/tools/list_changed"}"#);
                            s.finish();
                        });
                        Ok(XpcReply::new(br#"{"ok":true}"#.to_vec()))
                    }
                    _ => Err("unknown".into()),
                }
            })
        });
        let (provider, provider_ep) =
            XpcServer::bind_anonymous(tokio::runtime::Handle::current(), provider_handler).unwrap();

        let provider_to_broker = XpcClient::connect_endpoint(&broker_ep).unwrap();
        provider_to_broker
            .request_with_endpoint("register", b"{}", provider_ep, Some(Duration::from_secs(5)))
            .await
            .unwrap();

        // Consumer resolves endpoint via broker and talks directly to provider
        let consumer_to_broker = XpcClient::connect_endpoint(&broker_ep).unwrap();
        let (_meta, direct_ep) = consumer_to_broker
            .request_endpoint("resolve", b"{}", Some(Duration::from_secs(5)))
            .await
            .unwrap();
        let direct = XpcClient::connect_endpoint(&direct_ep).unwrap();
        let echoed = direct
            .request(
                "mcp_rpc",
                br#"{"id":1,"method":"tools/list"}"#,
                Some(Duration::from_secs(5)),
            )
            .await
            .unwrap();
        assert_eq!(echoed, br#"{"id":1,"method":"tools/list"}"#);

        let mut ev_stream = direct
            .open_stream("mcp_events", b"{}", Some(Duration::from_secs(5)))
            .await
            .unwrap();
        let ev = ev_stream.next_event().await.unwrap().unwrap();
        assert_eq!(
            ev.payload,
            br#"{"method":"notifications/tools/list_changed"}"#
        );

        // Dropping provider's broker connection clears the registered slot
        provider_to_broker.cancel();
        drop(provider_to_broker);
        for _ in 0..50 {
            if slot.lock().unwrap().is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(slot.lock().unwrap().is_none());

        provider.shutdown();
        broker.shutdown();
    }
}
