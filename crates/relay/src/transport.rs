//! One HTTP/1 connection per message. Connect to a numeric loopback address
//! directly: no system proxy, redirects, pooled-connection retries or DNS.
use std::fs::OpenOptions;
use std::io::Read;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

use anyhow::{ensure, Context, Result};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Bytes;
use hyper::client::conn::http1;
use hyper::header::{HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE, HOST};
use hyper::Request;
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::Value;
use tokio::net::TcpStream;

const MAX_RESPONSE: usize = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    server_url: String,
    token: String,
}

#[derive(PartialEq, Eq)]
pub struct Endpoint {
    port: u16,
    token: String,
}

impl Endpoint {
    pub fn load(path: &Path) -> Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0
        );
        let mut buf = Vec::new();
        file.take(4097).read_to_end(&mut buf)?;
        ensure!(buf.len() <= 4096);
        let config: Config = serde_json::from_slice(&buf)?;
        Self::parse(&config.server_url, config.token)
    }

    fn parse(url: &str, token: String) -> Result<Self> {
        let port = url
            .strip_prefix("http://127.0.0.1:")
            .and_then(|s| s.strip_suffix("/mcp"))
            .filter(|p| p.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse::<u16>().ok())
            .filter(|p| *p != 0)
            .context("invalid loopback endpoint")?;
        ensure!(token.len() == 48 && token.bytes().all(|b| b.is_ascii_hexdigit()));
        Ok(Self { port, token })
    }
}

#[derive(Clone)]
pub struct Session {
    endpoint: std::sync::Arc<Endpoint>,
    id: HeaderValue,
    version: HeaderValue,
}

pub struct Reply {
    pub packet: Value,
    pub session: Option<Session>,
}

pub async fn post(
    path: &Path,
    line: Vec<u8>,
    id: Option<&Value>,
    init: bool,
    session: Option<Session>,
) -> Result<Reply> {
    let endpoint = Endpoint::load(path)?;
    let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, endpoint.port);
    let mut request = Request::post("/mcp")
        .header(HOST, addr.to_string())
        .header(CONTENT_TYPE, "application/json")
        .header(ACCEPT, "application/json, text/event-stream")
        .header(AUTHORIZATION, format!("Bearer {}", endpoint.token));
    if let Some(s) = session.filter(|s| !init && *s.endpoint == endpoint) {
        request = request
            .header("mcp-session-id", s.id)
            .header("mcp-protocol-version", s.version);
    }
    let request = request.body(Full::new(Bytes::from(line)))?;
    let socket = TcpStream::connect(addr).await?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(socket)).await?;
    // The HTTP driver belongs to the request future. Aborting that future
    // also closes the TCP socket, which cancels the DSH bridge's pending call.
    let exchange = async move {
        let response = sender.send_request(request).await?;
        ensure!(response.status().is_success());
        let Some(id) = id else {
            return Ok(Reply {
                packet: Value::Null,
                session: None,
            });
        };
        let session_id = response.headers().get("mcp-session-id").cloned();
        let body = Limited::new(response.into_body(), MAX_RESPONSE)
            .collect()
            .await
            .map_err(|_| anyhow::anyhow!("invalid HTTP body"))?
            .to_bytes();
        let packet: Value = serde_json::from_slice(&body)?;
        ensure!(packet["jsonrpc"] == "2.0" && packet.get("id") == Some(id));
        ensure!(packet.get("result").is_some() ^ packet.get("error").is_some());
        let session = match (
            init,
            session_id,
            packet["result"]["protocolVersion"].as_str(),
        ) {
            (true, Some(id), Some(version)) => Some(Session {
                endpoint: std::sync::Arc::new(endpoint),
                id,
                version: HeaderValue::from_str(version)?,
            }),
            _ => None,
        };
        Ok(Reply { packet, session })
    };
    tokio::pin!(exchange);
    tokio::select! {
        result = &mut exchange => result,
        closed = connection => {
            closed?;
            exchange.await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    #[test]
    fn only_valid_loopback_and_fixed_size_hex_credentials() {
        let url = "http://127.0.0.1:4567/mcp";
        let token = "a".repeat(48);
        assert!(Endpoint::parse(url, token.clone()).is_ok());
        for bad in [
            "http://localhost:4567/mcp",
            "http://127.0.0.1:0/mcp",
            "http://127.0.0.1:+9/mcp",
            "http://127.0.0.1:65536/mcp",
            "http://127.0.0.1:9@host/mcp",
            "http://127.0.0.1:9/mcp?secret",
            "https://127.0.0.1:1234/mcp",
            "http://127.0.0.1:9/other",
        ] {
            assert!(Endpoint::parse(bad, token.clone()).is_err());
        }
        for bad in ["b".repeat(47), "g".repeat(48), "a".repeat(49)] {
            assert!(Endpoint::parse(url, bad).is_err());
        }
    }

    #[test]
    fn endpoint_file_must_be_private_regular_and_not_a_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("endpoint.json");
        fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({
                "serverUrl":"http://127.0.0.1:1/mcp", "token":"a".repeat(48)
            }))
            .unwrap(),
        )
        .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(Endpoint::load(&path).is_ok());
        let link = dir.path().join("link");
        symlink(&path, &link).unwrap();
        assert!(Endpoint::load(&link).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(Endpoint::load(&path).is_err());
    }
}
