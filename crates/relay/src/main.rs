//! Native MCP stdio server launched by Gemini. stdout is JSON-RPC only.
mod transport;

use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio::task::{AbortHandle, JoinSet};
use tokio::time::timeout;

const MAX_FRAME: usize = 16 * 1024 * 1024;
const MAX_IN_FLIGHT: usize = 64;
const UNAVAILABLE: &str = "DSH bridge unavailable. Check DeepGemini connection before retrying.";

enum Frame {
    Message(Vec<u8>),
    TooLarge,
}

fn read_frame(input: &mut impl BufRead, limit: usize) -> io::Result<Option<Frame>> {
    let mut line = Vec::new();
    let mut too_large = false;
    loop {
        let buf = input.fill_buf()?;
        if buf.is_empty() {
            if line.is_empty() && !too_large {
                return Ok(None);
            }
            break;
        }
        let newline = buf.iter().position(|&b| b == b'\n');
        let len = newline.unwrap_or(buf.len());
        if line.len() + len > limit {
            too_large = true;
        } else if !too_large {
            line.extend_from_slice(&buf[..len]);
        }
        input.consume(len + usize::from(newline.is_some()));
        if newline.is_some() {
            break;
        }
    }
    Ok(Some(if too_large {
        Frame::TooLarge
    } else {
        Frame::Message(line)
    }))
}

fn write_packet(packet: &Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, packet)?;
    out.write_all(b"\n")?;
    out.flush()
}

fn fail(id: &Value, code: i32, message: &str) -> io::Result<()> {
    write_packet(&json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}))
}

struct Completed {
    id: Option<Value>,
    initialize: bool,
    reply: Option<transport::Reply>,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let endpoint = Arc::new(std::env::current_exe()?.with_file_name("endpoint.json"));
    // A detached reader lets cancellation close pending HTTP sockets even
    // while Gemini keeps stdin open without sending any more messages.
    let (tx, mut input) = mpsc::channel(2);
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        while let Ok(Some(frame)) = read_frame(&mut stdin, MAX_FRAME) {
            if tx.blocking_send(frame).is_err() {
                break;
            }
        }
    });
    let mut requests: HashMap<Value, AbortHandle> = HashMap::new();
    let mut tasks = JoinSet::<Completed>::new();
    let mut session = None;
    loop {
        let frame = tokio::select! {
            biased;
            Some(result) = tasks.join_next_with_id(), if !tasks.is_empty() => {
                let (task, completed) = match result {
                    Ok(done) => done,
                    Err(err) if err.is_cancelled() => continue,
                    Err(err) => return Err(io::Error::other(err)),
                };
                let Some(id) = completed.id else { continue };
                // A cancelled ID can be reused before its previous task is reaped.
                if requests.get(&id).is_none_or(|handle| handle.id() != task) {
                    continue;
                }
                requests.remove(&id);
                if let Some(reply) = completed.reply {
                    if completed.initialize {
                        session = reply.session;
                    }
                    write_packet(&reply.packet)?;
                } else {
                    fail(&id, -32001, UNAVAILABLE)?;
                }
                continue;
            }
            frame = input.recv() => match frame {
                Some(Frame::Message(bytes)) => bytes,
                Some(Frame::TooLarge) => {
                    fail(&Value::Null, -32600, "Request too large")?;
                    continue;
                }
                None => break,
            }
        };
        if frame.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let Ok(message) = serde_json::from_slice::<Value>(&frame) else {
            fail(&Value::Null, -32700, "Invalid JSON")?;
            continue;
        };
        let id = message.get("id").filter(|v| !v.is_null());
        let method = message["method"].as_str().unwrap_or_default();
        if message["jsonrpc"] != "2.0"
            || method.is_empty()
            || id.is_some_and(|v| !v.is_string() && !v.is_number())
        {
            fail(&Value::Null, -32600, "Invalid request")?;
            continue;
        }
        if method == "notifications/cancelled" {
            if let Some(handle) = requests.remove(&message["params"]["requestId"]) {
                handle.abort();
            }
            continue;
        }
        if id.is_none() && method != "notifications/initialized" {
            continue;
        }
        if let Some(id) = id {
            if requests.contains_key(id) {
                fail(id, -32600, "Duplicate request id")?;
                continue;
            }
        }
        if tasks.len() >= MAX_IN_FLIGHT {
            if let Some(id) = id {
                fail(id, -32000, "Too many pending requests")?;
            }
            continue;
        }
        let initialize = method == "initialize";
        let limit = Duration::from_secs(if method == "tools/call" { 300 } else { 10 });
        let job_id = id.cloned();
        let path = endpoint.clone();
        let headers = session.clone();
        let handle = tasks.spawn(async move {
            let reply = timeout(
                limit,
                transport::post(&path, frame, job_id.as_ref(), initialize, headers),
            )
            .await
            .ok()
            .and_then(Result::ok);
            Completed {
                id: job_id,
                initialize,
                reply,
            }
        });
        if let Some(id) = id {
            requests.insert(id.clone(), handle);
        }
    }
    tasks.shutdown().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_frames_are_drained_to_the_next_newline() {
        let mut input = io::BufReader::with_capacity(2, &b"abcde\nabcdef\nx\r\nlast"[..]);
        assert!(
            matches!(read_frame(&mut input, 5).unwrap(), Some(Frame::Message(line)) if line == b"abcde")
        );
        assert!(matches!(
            read_frame(&mut input, 5).unwrap(),
            Some(Frame::TooLarge)
        ));
        assert!(
            matches!(read_frame(&mut input, 5).unwrap(), Some(Frame::Message(line)) if line == b"x\r")
        );
        assert!(
            matches!(read_frame(&mut input, 5).unwrap(), Some(Frame::Message(line)) if line == b"last")
        );
        assert!(read_frame(&mut input, 5).unwrap().is_none());
    }
}
