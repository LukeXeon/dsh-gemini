//! Ultra-lightweight `stdio <-> macOS XPC` MCP shim bundled inside `DSH Gemini.app/Contents/MacOS/dsh-gemini-mcp`.
//!
//! Protocol:
//! - Gemini.app spawns this binary as an MCP stdio server and writes newline-delimited JSON-RPC to stdin.
//! - On demand (and automatically on reconnect), this shim asks the `DSH Gemini.app` LaunchAgent Broker
//!   (`io.dsh.gemini-daemon.xpc`) for the active `dsh web` plugin's anonymous `XpcEndpoint`.
//! - Once resolved, all MCP JSON-RPC calls (`mcp_rpc`) and server push notifications (`mcp_events`, e.g.
//!   `notifications/tools/list_changed`) flow peer-to-peer directly between this shim and `dsh web`.

use std::sync::Arc;
use std::time::Duration;

use dsh_gemini_xpc::{XpcClient, XpcError, DEFAULT_MACH_SERVICE_NAME};
use serde_json::{json, Value};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;

const RPC_TIMEOUT: Duration = Duration::from_secs(65);
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);
const RESOLVE_RETRY_ATTEMPTS: usize = 12;
const RESOLVE_RETRY_DELAY: Duration = Duration::from_millis(250);

struct DirectPeer {
    generation: u64,
    client: XpcClient,
}

struct ShimBridge<W> {
    service_name: String,
    broker_endpoint: Option<dsh_gemini_xpc::XpcEndpoint>,
    writer: Arc<Mutex<W>>,
    peer: Arc<Mutex<Option<DirectPeer>>>,
    next_gen: Arc<Mutex<u64>>,
}

impl<W: AsyncWrite + Unpin + Send + 'static> ShimBridge<W> {
    fn new(
        service_name: String,
        broker_endpoint: Option<dsh_gemini_xpc::XpcEndpoint>,
        writer: W,
    ) -> Arc<Self> {
        Arc::new(Self {
            service_name,
            broker_endpoint,
            writer: Arc::new(Mutex::new(writer)),
            peer: Arc::new(Mutex::new(None)),
            next_gen: Arc::new(Mutex::new(1)),
        })
    }

    async fn write_line(&self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let mut w = self.writer.lock().await;
        let _ = w.write_all(bytes).await;
        if !bytes.ends_with(b"\n") {
            let _ = w.write_all(b"\n").await;
        }
        let _ = w.flush().await;
    }

    fn connect_broker(&self) -> Result<XpcClient, XpcError> {
        if let Some(ep) = &self.broker_endpoint {
            XpcClient::connect_endpoint(ep)
        } else {
            XpcClient::connect_mach_service(&self.service_name)
        }
    }

    async fn invalidate_peer(&self, generation: u64) {
        let mut guard = self.peer.lock().await;
        if guard.as_ref().map(|p| p.generation) == Some(generation) {
            if let Some(old) = guard.take() {
                old.client.cancel();
            }
        }
    }

    async fn get_or_resolve_peer(self: &Arc<Self>) -> Result<(u64, XpcClient), String> {
        {
            let guard = self.peer.lock().await;
            if let Some(p) = guard.as_ref() {
                return Ok((p.generation, p.client.clone()));
            }
        }

        let mut last_err = String::from("DSH MCP XPC endpoint unavailable");
        for attempt in 0..RESOLVE_RETRY_ATTEMPTS {
            match self.resolve_once().await {
                Ok(pair) => return Ok(pair),
                Err(e) => {
                    last_err = e;
                    if attempt + 1 < RESOLVE_RETRY_ATTEMPTS {
                        tokio::time::sleep(RESOLVE_RETRY_DELAY).await;
                    }
                }
            }
        }
        Err(last_err)
    }

    async fn resolve_once(self: &Arc<Self>) -> Result<(u64, XpcClient), String> {
        let broker = self.connect_broker().map_err(|e| e.to_string())?;
        let (_meta, direct_ep) = broker
            .request_endpoint("mcp_resolve_endpoint", b"{}", Some(RESOLVE_TIMEOUT))
            .await
            .map_err(|e| e.to_string())?;
        broker.cancel();

        let direct = XpcClient::connect_endpoint(&direct_ep).map_err(|e| e.to_string())?;
        let generation = {
            let mut g = self.next_gen.lock().await;
            let cur = *g;
            *g += 1;
            cur
        };

        // Open reverse event stream for server-pushed notifications (`notifications/tools/list_changed`)
        // and instant disconnect detection when `dsh web` restarts.
        if let Ok(mut ev_stream) = direct
            .open_stream("mcp_events", b"{}", Some(RESOLVE_TIMEOUT))
            .await
        {
            let bridge = self.clone();
            tokio::spawn(async move {
                while let Some(ev) = ev_stream.next_event().await {
                    match ev {
                        Ok(item) => bridge.write_line(&item.payload).await,
                        Err(_) => break,
                    }
                }
                bridge.invalidate_peer(generation).await;
            });
        }

        let mut guard = self.peer.lock().await;
        if let Some(old) = guard.replace(DirectPeer {
            generation,
            client: direct.clone(),
        }) {
            old.client.cancel();
        }
        Ok((generation, direct))
    }

    async fn handle_stdin_line(self: &Arc<Self>, line: String) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let parsed_id = serde_json::from_str::<Value>(trimmed)
            .ok()
            .and_then(|v| v.get("id").cloned());

        for attempt in 0..2 {
            let (gen, client) = match self.get_or_resolve_peer().await {
                Ok(pair) => pair,
                Err(err) => {
                    self.write_jsonrpc_error(parsed_id.as_ref(), -32000, &err)
                        .await;
                    return;
                }
            };

            match client
                .request("mcp_rpc", trimmed.as_bytes(), Some(RPC_TIMEOUT))
                .await
            {
                Ok(reply) => {
                    if !reply.is_empty() {
                        self.write_line(&reply).await;
                    }
                    return;
                }
                Err(XpcError::Interrupted(_)) | Err(XpcError::Invalid(_)) if attempt == 0 => {
                    self.invalidate_peer(gen).await;
                    continue;
                }
                Err(err) => {
                    if matches!(err, XpcError::Interrupted(_) | XpcError::Invalid(_)) {
                        self.invalidate_peer(gen).await;
                    }
                    self.write_jsonrpc_error(parsed_id.as_ref(), -32000, &err.to_string())
                        .await;
                    return;
                }
            }
        }
    }

    async fn write_jsonrpc_error(&self, id: Option<&Value>, code: i32, message: &str) {
        let Some(id_val) = id else {
            // JSON-RPC notifications have no `id` and expect no error reply.
            return;
        };
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "error": {
                "code": code,
                "message": message,
            }
        });
        if let Ok(bytes) = serde_json::to_vec(&payload) {
            self.write_line(&bytes).await;
        }
    }
}

async fn run_stdio_loop<R, W>(
    reader: R,
    writer: W,
    service_name: String,
    broker_endpoint: Option<dsh_gemini_xpc::XpcEndpoint>,
) where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let bridge = ShimBridge::new(service_name, broker_endpoint, writer);
    let mut lines = reader.lines();
    let mut in_flight = Vec::new();

    while let Ok(Some(line)) = lines.next_line().await {
        let bridge_clone = bridge.clone();
        in_flight.push(tokio::spawn(async move {
            bridge_clone.handle_stdin_line(line).await;
        }));
    }

    for handle in in_flight {
        let _ = handle.await;
    }
}

#[tokio::main]
async fn main() {
    let service_name = std::env::var("DSH_GEMINI_XPC_SERVICE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_MACH_SERVICE_NAME.to_string());
    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    run_stdio_loop(stdin, stdout, service_name, None).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use dsh_gemini_xpc::{XpcEndpoint, XpcReply, XpcRequestHandler, XpcServer};
    use std::sync::Mutex as StdMutex;
    use tokio::io::{duplex, AsyncReadExt};

    #[tokio::test]
    async fn stdio_shim_resolves_via_broker_forwards_rpc_and_streams_notifications() {
        let slot: Arc<StdMutex<Option<XpcEndpoint>>> = Arc::new(StdMutex::new(None));
        let slot_srv = slot.clone();
        let broker_handler: XpcRequestHandler = Arc::new(move |req| {
            let slot = slot_srv.clone();
            Box::pin(async move {
                match req.method.as_str() {
                    "mcp_resolve_endpoint" => {
                        let ep = slot
                            .lock()
                            .unwrap()
                            .clone()
                            .ok_or_else(|| "not registered".to_string())?;
                        Ok(XpcReply::with_endpoint(br#"{"ok":true}"#.to_vec(), ep))
                    }
                    _ => Err("unknown".into()),
                }
            })
        });
        let (broker, broker_ep) =
            XpcServer::bind_anonymous(tokio::runtime::Handle::current(), broker_handler).unwrap();

        let provider_handler: XpcRequestHandler = Arc::new(|req| {
            Box::pin(async move {
                match req.method.as_str() {
                    "mcp_rpc" => {
                        let v: Value = serde_json::from_slice(&req.payload).unwrap();
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": v["id"],
                            "result": { "echoMethod": v["method"] }
                        });
                        Ok(XpcReply::new(serde_json::to_vec(&reply).unwrap()))
                    }
                    "mcp_events" => {
                        let stream = req.stream.expect("events stream");
                        tokio::spawn(async move {
                            let notif = json!({
                                "jsonrpc": "2.0",
                                "method": "notifications/tools/list_changed"
                            });
                            let _ = stream.send_event(1, &serde_json::to_vec(&notif).unwrap());
                            tokio::time::sleep(Duration::from_millis(50)).await;
                            stream.finish();
                        });
                        Ok(XpcReply::new(br#"{"ok":true}"#.to_vec()))
                    }
                    _ => Err("unknown".into()),
                }
            })
        });
        let (provider, provider_ep) =
            XpcServer::bind_anonymous(tokio::runtime::Handle::current(), provider_handler).unwrap();
        *slot.lock().unwrap() = Some(provider_ep);

        let (mut client_in, shim_in) = duplex(4096);
        let (shim_out, mut client_out) = duplex(4096);

        let loop_task = tokio::spawn(async move {
            run_stdio_loop(
                BufReader::new(shim_in),
                shim_out,
                DEFAULT_MACH_SERVICE_NAME.to_string(),
                Some(broker_ep),
            )
            .await;
        });

        let req_line = r#"{"jsonrpc":"2.0","id":7,"method":"tools/list"}"#;
        client_in
            .write_all(format!("{req_line}\n").as_bytes())
            .await
            .unwrap();
        // Give the notification stream a moment to emit before closing stdin
        tokio::time::sleep(Duration::from_millis(120)).await;
        drop(client_in);
        loop_task.await.unwrap();

        let mut output = String::new();
        client_out.read_to_string(&mut output).await.unwrap();
        let lines: Vec<Value> = output
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert!(
            lines
                .iter()
                .any(|v| v["id"] == 7 && v["result"]["echoMethod"] == "tools/list"),
            "missing RPC response in {lines:?}"
        );
        assert!(
            lines
                .iter()
                .any(|v| v["method"] == "notifications/tools/list_changed"),
            "missing push notification in {lines:?}"
        );

        provider.shutdown();
        broker.shutdown();
    }
}
