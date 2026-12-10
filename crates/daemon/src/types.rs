use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

static CACHE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}

pub fn data_dir() -> PathBuf {
    home_dir().join(".dsh-gemini")
}

pub fn runtime_cache_path() -> PathBuf {
    data_dir().join("runtime_cache.json")
}

pub fn token_usage_path() -> PathBuf {
    data_dir().join("token_usage.json")
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub const RUNTIME_CACHE_SCHEMA_VERSION: u32 = 2;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCache {
    #[serde(default)]
    pub schema_version: u32,
    pub version: Option<String>,
    pub ui_language: Option<String>,
    #[serde(default)]
    pub models: Vec<String>,
    pub current_model: Option<String>,
    pub models_synced_at_ms: Option<i64>,
    pub account_tier: Option<String>,
    pub quota_details: Option<QuotaDetails>,
    #[serde(default)]
    pub saved_window_pos: Option<(f64, f64)>,
}

pub fn sanitize_loaded_runtime_cache(mut cache: RuntimeCache) -> RuntimeCache {
    if cache.schema_version != RUNTIME_CACHE_SCHEMA_VERSION {
        cache.models.clear();
        cache.current_model = None;
        cache.models_synced_at_ms = None;
    }
    cache
}

pub fn load_runtime_cache() -> RuntimeCache {
    let path = runtime_cache_path();
    let cache = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    sanitize_loaded_runtime_cache(cache)
}

fn write_atomic_private_file(path: &std::path::Path, bytes: &[u8]) {
    if let Some(parent) = path.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    let seq = CACHE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), seq));
    let written = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .and_then(|mut f| f.write_all(bytes))
            .is_ok()
    };
    if written {
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        if std::fs::rename(&tmp, path).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    } else {
        let _ = std::fs::remove_file(&tmp);
    }
}

pub fn save_runtime_cache(cache: &RuntimeCache) {
    let Ok(bytes) = serde_json::to_vec_pretty(cache) else {
        return;
    };
    write_atomic_private_file(&runtime_cache_path(), &bytes);
}

pub fn load_token_usage_file(path: &std::path::Path) -> Option<serde_json::Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.is_object().then_some(val)
}

pub fn save_token_usage_file(path: &std::path::Path, val: &serde_json::Value) {
    let Ok(bytes) = serde_json::to_vec_pretty(val) else {
        return;
    };
    write_atomic_private_file(path, &bytes);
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuotaPoolKind {
    FiveHour,
    Weekly,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPool {
    pub kind: QuotaPoolKind,
    pub title: String,
    pub percent_used: u8,
    pub percent_remaining: u8,
    pub reset_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QuotaDetails {
    #[serde(default)]
    pub pools: Vec<QuotaPool>,
    pub credits_remaining: Option<i64>,
    pub credits_text: Option<String>,
    pub source_updated_text: Option<String>,
    pub synced_at_ms: i64,
    pub error: Option<String>,
}

/// Error text for a turn that Gemini cannot run because the task-mode usage limit is reached,
/// naming the reset time of every exhausted pool known from `details`. The plugin maps the
/// `额度已用完` phrase to DSH's `QUOTA` failure code.
pub fn quota_exhausted_message(details: Option<&QuotaDetails>) -> String {
    let mut resets: Vec<String> = details
        .map(|d| {
            d.pools
                .iter()
                .filter(|p| p.percent_used >= 100)
                .filter_map(|p| p.reset_text.as_ref().map(|r| format!("{} {}", p.title, r)))
                .collect()
        })
        .unwrap_or_default();
    if let Some(d) = details {
        if d.credits_remaining.is_some_and(|c| c <= 0) {
            resets.push(
                d.credits_text
                    .clone()
                    .unwrap_or_else(|| "剩余点数：0".to_string()),
            );
        }
    }
    if resets.is_empty() {
        "Gemini 任务模式额度已用完（已达到当前用量限额），请等额度重置后再试".into()
    } else {
        format!(
            "Gemini 任务模式额度已用完（已达到当前用量限额；{}），请等额度重置后再试",
            resets.join("；")
        )
    }
}

/// Error text when Gemini shows its Task Mode upgrade upsell banner rather than a resettable usage-limit banner.
pub fn upgrade_required_message(details: Option<&QuotaDetails>, quota: QuotaState) -> String {
    if quota == QuotaState::Exhausted {
        quota_exhausted_message(details)
    } else {
        "当前 Gemini 账号套餐无法继续分配任务（任务模式额度不足或需要升级套餐）".into()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSummary {
    pub chat_id: String,
    pub title: String,
    pub badge: Option<String>,
    pub badge_text: Option<String>,
    pub selected: bool,
    pub watched: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveCardSnapshot {
    pub chat_id: String,
    pub chat_title: Option<String>,
    pub key: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_display: Option<String>,
    pub details: String,
    pub buttons: Vec<ConfirmButtonEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigHealth {
    pub config_path: String,
    pub server_name: String,
    pub registered: bool,
    pub configured_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfTestItem {
    pub name: String,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AxSchedulerStatus {
    pub mode: String,
    pub slice_quantum_ms: u64,
    pub active_sessions: usize,
    #[serde(default)]
    pub active_chat_ids: Vec<String>,
    pub current_slice: String,
    pub pending_cleanup: usize,
    pub completed_slices: u64,
}

impl Default for AxSchedulerStatus {
    fn default() -> Self {
        Self {
            mode: "timeSlicedRoundRobin".to_string(),
            slice_quantum_ms: 950,
            active_sessions: 0,
            active_chat_ids: Vec::new(),
            current_slice: "idle".to_string(),
            pending_cleanup: 0,
            completed_slices: 0,
        }
    }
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
    #[serde(default)]
    pub account_tier: Option<String>,
    #[serde(default)]
    pub quota_details: Option<QuotaDetails>,
    #[serde(default)]
    pub chats: Vec<ChatSummary>,
    #[serde(default)]
    pub active_card: Option<ActiveCardSnapshot>,
    #[serde(default)]
    pub mcp_config: Option<McpConfigHealth>,
    #[serde(default)]
    pub scheduler: AxSchedulerStatus,
    #[serde(default)]
    pub models_synced_at_ms: Option<i64>,
    #[serde(default)]
    pub chats_synced_at_ms: Option<i64>,
    #[serde(default)]
    pub health_synced_at_ms: Option<i64>,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnOutcome {
    pub submitted: bool,
    pub chat_id: Option<String>,
    pub stopped: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectModelRequest {
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum StreamEvent {
    Submitted {
        turn_id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        chat_id: Option<String>,
    },
    Started {
        chat_id: String,
        turn_id: i64,
    },
    Observation {
        chat_id: String,
        turn_id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        chat_title: Option<String>,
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
        #[serde(skip_serializing_if = "Option::is_none")]
        chat_title: Option<String>,
        reason: String,
        markdown: String,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmCardEvent {
    pub key: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_display: Option<String>,
    pub details: String,
    pub buttons: Vec<ConfirmButtonEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
        let sub_new = serde_json::to_value(StreamEvent::Submitted {
            turn_id: 7,
            chat_id: None,
        })
        .unwrap();
        assert_eq!(sub_new["type"], "submitted");
        assert_eq!(sub_new["turnId"], 7);
        assert!(sub_new.get("chatId").is_none());

        let sub_reuse = serde_json::to_value(StreamEvent::Submitted {
            turn_id: 8,
            chat_id: Some("c_1".into()),
        })
        .unwrap();
        assert_eq!(sub_reuse["type"], "submitted");
        assert_eq!(sub_reuse["turnId"], 8);
        assert_eq!(sub_reuse["chatId"], "c_1");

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
            chat_title: Some("提交代码改造进度核查".into()),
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
        assert_eq!(o["chatTitle"], "提交代码改造进度核查");
        assert_eq!(o["userSeen"], true);
        assert_eq!(o["waitingInput"], false);
        assert!(o.get("user_seen").is_none());
        assert!(o.get("waiting_input").is_none());

        let d = serde_json::to_value(StreamEvent::Done {
            chat_id: "c_1".into(),
            turn_id: 7,
            chat_title: None,
            reason: "completed".into(),
            markdown: "ok".into(),
        })
        .unwrap();
        assert_eq!(d["type"], "done");
        assert_eq!(d["chatId"], "c_1");
        assert_eq!(d["turnId"], 7);
        assert!(d.get("chatTitle").is_none());
    }

    #[test]
    fn quota_details_and_status_serialize_camel_case() {
        let q = QuotaDetails {
            pools: vec![
                QuotaPool {
                    kind: QuotaPoolKind::FiveHour,
                    title: "5 小时限额".into(),
                    percent_used: 24,
                    percent_remaining: 76,
                    reset_text: Some("重置时间：07:00".into()),
                },
                QuotaPool {
                    kind: QuotaPoolKind::Weekly,
                    title: "每周限额".into(),
                    percent_used: 41,
                    percent_remaining: 59,
                    reset_text: Some("重置时间：周一 08:00".into()),
                },
            ],
            credits_remaining: Some(250),
            credits_text: Some("剩余点数：250".into()),
            source_updated_text: Some("更新时间：刚刚".into()),
            synced_at_ms: 1_700_000_000_000,
            error: None,
        };
        let v = serde_json::to_value(&q).unwrap();
        assert_eq!(v["pools"][0]["kind"], "fiveHour");
        assert_eq!(v["pools"][0]["percentUsed"], 24);
        assert_eq!(v["pools"][0]["percentRemaining"], 76);
        assert_eq!(v["pools"][1]["kind"], "weekly");
        assert_eq!(v["creditsRemaining"], 250);
    }

    #[test]
    fn quota_exhausted_message_names_reset_time_of_exhausted_pools_only() {
        let pool = |kind, title: &str, used, reset: &str| QuotaPool {
            kind,
            title: title.into(),
            percent_used: used,
            percent_remaining: 100 - used,
            reset_text: Some(reset.into()),
        };
        let q = QuotaDetails {
            pools: vec![
                pool(
                    QuotaPoolKind::FiveHour,
                    "5 小时限额",
                    100,
                    "重置时间：07:00",
                ),
                pool(
                    QuotaPoolKind::Weekly,
                    "每周限额",
                    41,
                    "重置时间：周一 08:00",
                ),
            ],
            ..Default::default()
        };
        assert_eq!(
            quota_exhausted_message(Some(&q)),
            "Gemini 任务模式额度已用完（已达到当前用量限额；5 小时限额 重置时间：07:00），请等额度重置后再试"
        );
        assert_eq!(
            quota_exhausted_message(None),
            "Gemini 任务模式额度已用完（已达到当前用量限额），请等额度重置后再试"
        );
    }
}
