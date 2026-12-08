use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;

use anyhow::Context;
use serde::{Deserialize, Serialize};

pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}

pub fn data_dir() -> PathBuf {
    home_dir().join(".dsh-gemini")
}

pub fn daemon_token_path() -> PathBuf {
    data_dir().join("daemon.token")
}

/// Load or atomically generate a 24-byte hex bearer secret in `~/.dsh-gemini/daemon.token` (mode 0600).
pub fn ensure_daemon_token() -> anyhow::Result<String> {
    if let Ok(env_tok) = std::env::var("DSH_GEMINI_DAEMON_TOKEN") {
        let trimmed = env_tok.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }

    let dir = data_dir();
    std::fs::create_dir_all(&dir)?;
    let path = daemon_token_path();
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if trimmed.len() >= 16 {
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            return Ok(trimmed.to_string());
        }
    }

    let mut raw = [0u8; 24];
    let mut urandom = std::fs::File::open("/dev/urandom").context("open /dev/urandom")?;
    urandom.read_exact(&mut raw).context("read /dev/urandom")?;
    let mut token = String::with_capacity(48);
    for b in raw {
        use std::fmt::Write as _;
        let _ = write!(&mut token, "{b:02x}");
    }

    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    std::fs::write(&tmp, format!("{token}\n"))?;
    let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    std::fs::rename(&tmp, &path)?;
    Ok(token)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum DriverPhase {
    #[default]
    Starting,
    GeminiMissing,
    NeedsAccessibility,
    Launching,
    NeedsLogin,
    Ready,
    Busy,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum QuotaState {
    #[default]
    Ok,
    Low,
    Exhausted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfTestItem {
    pub name: String,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GeminiStatus {
    pub phase: DriverPhase,
    pub message: Option<String>,
    pub installed: bool,
    pub running: bool,
    pub hidden: bool,
    pub show_window: bool,
    pub keep_hidden: bool,
    pub virtual_display: bool,
    pub ax_trusted: bool,
    pub version: Option<String>,
    pub ui_language: Option<String>,
    pub task_mode_available: Option<bool>,
    pub models: Vec<String>,
    pub current_model: Option<String>,
    pub quota: QuotaState,
    pub selftest: Vec<SelfTestItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnRequest {
    pub turn_id: Option<i64>,
    pub chat_id: Option<String>,
    pub text: String,
    #[serde(default)]
    pub images: Vec<String>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterMcpRequest {
    pub server_name: Option<String>,
    pub server_url: String,
    pub token: String,
    pub description: String,
    #[serde(default = "default_true")]
    pub restart_if_changed: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterMcpResponse {
    pub changed: bool,
    pub restarted: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRequest {
    pub show: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PressCardRequest {
    pub card_key: String,
    pub button_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum StreamEvent {
    Started {
        chat_id: String,
        turn_id: i64,
    },
    Observation {
        chat_id: String,
        turn_id: i64,
        running: bool,
        user_seen: bool,
        summary: Option<String>,
        heading: Option<String>,
        steps: Vec<String>,
        markdown: String,
        finished: bool,
        waiting_input: bool,
        stopped: bool,
        card: Option<ConfirmCardEvent>,
    },
    Done {
        chat_id: String,
        turn_id: i64,
        reason: String,
        markdown: String,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmCardEvent {
    pub key: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_display: Option<String>,
    pub details: String,
    pub buttons: Vec<ConfirmButtonEvent>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmButtonEvent {
    pub id: String,
    pub title: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_event_fields_are_camel_case() {
        let s = serde_json::to_value(StreamEvent::Started {
            chat_id: "c_1".into(),
            turn_id: 7,
        })
        .unwrap();
        assert_eq!(s["type"], "started");
        assert_eq!(s["chatId"], "c_1");
        assert_eq!(s["turnId"], 7);
        assert!(s.get("chat_id").is_none());

        let o = serde_json::to_value(StreamEvent::Observation {
            chat_id: "c_1".into(),
            turn_id: 7,
            running: true,
            user_seen: true,
            summary: None,
            heading: None,
            steps: vec![],
            markdown: "hi".into(),
            finished: false,
            waiting_input: false,
            stopped: false,
            card: None,
        })
        .unwrap();
        assert_eq!(o["type"], "observation");
        assert_eq!(o["chatId"], "c_1");
        assert_eq!(o["turnId"], 7);
        assert_eq!(o["userSeen"], true);
        assert_eq!(o["waitingInput"], false);
        assert!(o.get("user_seen").is_none());
        assert!(o.get("waiting_input").is_none());

        let d = serde_json::to_value(StreamEvent::Done {
            chat_id: "c_1".into(),
            turn_id: 7,
            reason: "completed".into(),
            markdown: "ok".into(),
        })
        .unwrap();
        assert_eq!(d["type"], "done");
        assert_eq!(d["chatId"], "c_1");
        assert_eq!(d["turnId"], 7);
    }
}
