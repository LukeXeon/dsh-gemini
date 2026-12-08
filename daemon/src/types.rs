use std::path::PathBuf;

use serde::{Deserialize, Serialize};

pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}

pub fn data_dir() -> PathBuf {
    home_dir().join(".dsh-gemini")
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
#[serde(tag = "type", rename_all = "camelCase")]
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
    pub details: String,
    pub buttons: Vec<ConfirmButtonEvent>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmButtonEvent {
    pub id: String,
    pub title: String,
}
