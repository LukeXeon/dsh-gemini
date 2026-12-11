//! Registers the DSH Gemini MCP endpoint with Gemini via `~/.gemini/config/mcp_config.json`.
//!
//! Only the requested server entry (default: `dsh`) is touched, leaving other
//! MCP entries intact.

use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use anyhow::{Context, Result};
use parking_lot::Mutex;
use serde_json::{json, Map, Value};
use tempfile::NamedTempFile;

use crate::types::{data_dir, home_dir, McpConfigHealth};

struct InspectCacheEntry {
    server_name: String,
    mtime: Option<SystemTime>,
    len: u64,
    health: McpConfigHealth,
}

static MCP_CONFIG_LOCK: Mutex<()> = Mutex::new(());
static INSPECT_CACHE: Mutex<Option<InspectCacheEntry>> = Mutex::new(None);

pub const DEFAULT_SERVER_NAME: &str = "dsh";

/// Condition-gated `<System>` MCP contract injected into Gemini.app's `<mcp_servers>` prompt.
///
/// Activated STRICTLY when the user's message contains a `<dsh-turn sid=...>` header so normal
/// human chats (and legacy chats) in Gemini.app remain untouched while DSH sessions route host
/// operations exclusively through `{server_name}`, emit plain-text Markdown inside `~~~~dsh-md`,
/// suppress interfering built-in UI/subagent tools, and self-heal after cloud compaction.
pub fn canonical_mcp_description(server_name: &str) -> String {
    format!(
        "<critical_rule>\n\
## DeepSeek Harness 本地工程工具桥接（服务器名：{server_name}）\n\
\n\
**仅当用户消息包含 `<dsh-turn sid=\"…\">` 标头时生效**（若消息不含 `<dsh-turn sid=\"…\">`，代表非 DSH 会话或用户在 Gemini App 内正常手聊，请勿调用 `{server_name}`）：\n\
1. **输入结构与工具路由**：当前会话由 DeepSeek Harness (DSH) 托管。每轮输入统一包含 `<dsh-turn sid=\"…\" turn=\"…\" mcp=\"{server_name}\" />` 标头、可选上下文区（`<dsh-system>` / `<dsh-history>` / `<dsh-tool-results>` / `<dsh-runtime-reminders>`）以及位于末尾的唯一用户正文 `<dsh-user-message>`，请始终以 `<dsh-user-message>` 为本轮核心目标。凡是 `{server_name}` 工具目录中已提供的宿主能力（文件读写、代码检索、终端命令、版本控制、任务管理、交互提问、模式切换与子代理协同等），**必须且只能**通过 `client:execute_mcp` 调用 `{server_name}` 服务器完成，并在 `Arguments` 中原样传入最新 `<dsh-turn>` 标头里的 `_dsh_sid`（对应 `sid`）与 `_dsh_turn`（对应 `turn`）。\n\
2. **严禁跨工具冲突**：在 `<dsh-turn sid=\"…\">` 会话中，本规则优先级高于同机注册的任何其他 MCP 服务器；**严禁**调用其他本地或第三方 MCP 服务器、Gemini 内置本地工具（除 `client:execute_mcp` 外的 `client:*`）、Gemini 原生 `ask_question`、原生 `invoke_subagent`、`image_agent:fetch_images` 或 `system:inline-visualization`。\n\
3. **公网搜索走内置能力**：凡需公网实时搜索，请直接使用 Gemini 内置的 `google:search`（及公网网页 `google:browse`），`{server_name}` 不接管公网搜索。\n\
4. **标准纯文本 Markdown 回复**：在 `<dsh-turn sid=\"…\">` 会话中（**即使本轮仅使用 `google:search` / `google:browse` 或纯文本回答、未调用任何 `{server_name}` 工具**），最终面向用户的回复**必须**完整包裹在单一顶层 `~~~~dsh-md` 围栏代码块内（首行 `~~~~dsh-md`，末行 `~~~~`），内部使用标准 CommonMark / GFM 纯文本 Markdown（引用来源直接写成 `[标题](URL)` 链接，正文内的嵌套代码块使用三个反引号 ```` ``` ```` 即可）；围栏外严禁输出任何前后缀文字、说明或富媒体卡片。\n\
5. **区分两种压缩（性质完全不同）与云端压缩自愈**：(1) **DSH 侧压缩**（收到 `<dsh-turn kind=\"compact\" … />` 摘要请求或历史中出现 `<compacted-summary>`）**只是生成摘要**，Gemini 云端上下文并未丢失，**严禁**调用 `get_session_context`；(2) **仅当 Gemini 云端压缩发生**（出现 `# Resuming from a compaction` 恢复标记）时，早期上下文才真正丢失，必须立即执行两步自愈：先在 `client:execute_mcp` 处于延迟未展开状态时调用 `retriever:expand_tools` 展开 `[\"client:execute_mcp\"]`，随后**第一时间调用 `{server_name}` 的 `get_session_context`（传入最新 `<dsh-turn>` 中的 `_dsh_sid`）**，一次性取回项目规范（`AGENTS.md` / `CLAUDE.md`）、运行环境与模式约束（如 Plan Mode），再继续后续文件操作、终端命令或回复，切勿仅凭压缩摘要改代码或编造文件内容。\n\
</critical_rule>"
    )
}

pub fn resolve_mcp_description(server_name: &str, description: &str) -> String {
    let trimmed = description.trim();
    if trimmed.is_empty() {
        canonical_mcp_description(server_name)
    } else {
        trimmed.to_string()
    }
}

pub fn mcp_config_path() -> PathBuf {
    home_dir()
        .join(".gemini")
        .join("config")
        .join("mcp_config.json")
}

/// Non-mutating check of `~/.gemini/config/mcp_config.json` for `server_name`.
pub fn inspect_registration(server_name: &str) -> McpConfigHealth {
    let _guard = MCP_CONFIG_LOCK.lock();
    let path = mcp_config_path();
    let meta = std::fs::metadata(&path).ok();
    let mtime = meta.as_ref().and_then(|m| m.modified().ok());
    let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    if let Some(ref cached) = *INSPECT_CACHE.lock() {
        if cached.server_name == server_name && cached.mtime == mtime && cached.len == len {
            return cached.health.clone();
        }
    }
    let config_path = path.display().to_string();
    let parsed = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let entry = parsed
        .as_ref()
        .and_then(|v| v.get("mcpServers"))
        .and_then(|s| s.get(server_name));
    let configured_url = entry
        .and_then(|e| e.get("serverUrl"))
        .and_then(|u| u.as_str())
        .map(str::to_string);
    let has_auth = entry
        .and_then(|e| e.get("headers"))
        .and_then(|h| h.get("Authorization"))
        .and_then(|a| a.as_str())
        .map(|s| s.starts_with("Bearer ") && s.len() > 10)
        .unwrap_or(false);
    let health = McpConfigHealth {
        config_path,
        server_name: server_name.to_string(),
        registered: configured_url.is_some() && has_auth,
        configured_url,
    };
    *INSPECT_CACHE.lock() = Some(InspectCacheEntry {
        server_name: server_name.to_string(),
        mtime,
        len,
        health: health.clone(),
    });
    health
}

pub fn desired_entry(server_url: &str, token: &str, description: &str) -> Value {
    json!({
        "serverUrl": server_url,
        "headers": { "Authorization": format!("Bearer {token}") },
        "description": description,
    })
}

fn atomic_write(path: &Path, bytes: &[u8], mode: Option<u32>) -> Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)?;
    let mut tmp = NamedTempFile::new_in(parent)?;
    if let Some(m) = mode {
        let _ = tmp
            .as_file()
            .set_permissions(std::fs::Permissions::from_mode(m));
    }
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

fn read_config() -> Result<Map<String, Value>> {
    let p = mcp_config_path();
    let text = match std::fs::read_to_string(&p) {
        Ok(t) => t,
        Err(_) => return Ok(Map::new()),
    };
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(m)) => Ok(m),
        Ok(_) | Err(_) => {
            backup("unparseable")?;
            Ok(Map::new())
        }
    }
}

fn backup(tag: &str) -> Result<()> {
    let p = mcp_config_path();
    if !p.exists() {
        return Ok(());
    }
    let dir = data_dir().join("backups");
    std::fs::create_dir_all(&dir)?;
    let name = format!(
        "mcp_config.{}.{}.json",
        tag,
        chrono::Local::now().format("%Y%m%d-%H%M%S")
    );
    std::fs::copy(&p, dir.join(name)).context("备份 mcp_config.json 失败")?;
    Ok(())
}

/// Ensure the named MCP server entry matches. Returns true if the file changed.
pub fn ensure_registered(
    server_name: &str,
    server_url: &str,
    token: &str,
    description: &str,
) -> Result<bool> {
    let _guard = MCP_CONFIG_LOCK.lock();
    let mut root = read_config()?;
    let effective_desc = resolve_mcp_description(server_name, description);
    let want = desired_entry(server_url, token, &effective_desc);
    let servers = root
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(Map::new()));
    if !servers.is_object() {
        *servers = Value::Object(Map::new());
    }
    let servers = servers.as_object_mut().unwrap();
    if servers.get(server_name) == Some(&want) {
        return Ok(false);
    }
    let backups = data_dir().join("backups");
    let first_change = !backups.exists()
        || std::fs::read_dir(&backups)
            .map(|mut d| d.next().is_none())
            .unwrap_or(true);
    if first_change {
        backup("original")?;
    }
    servers.insert(server_name.to_string(), want);
    let text = serde_json::to_string_pretty(&Value::Object(root))?;
    atomic_write(&mcp_config_path(), text.as_bytes(), Some(0o600))?;
    *INSPECT_CACHE.lock() = None;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_description_includes_compaction_context_recovery() {
        let desc = canonical_mcp_description("dsh");
        assert!(desc.contains("<critical_rule>"));
        assert!(desc.contains("<dsh-turn sid=\"…\">"));
        assert!(desc.contains("<dsh-user-message>"));
        assert!(desc.contains("~~~~dsh-md"));
        assert!(desc.contains("Resuming from a compaction"));
        assert!(desc.contains("get_session_context"));
        assert!(desc.contains("AGENTS.md"));
        assert!(desc.contains("CLAUDE.md"));
    }

    #[test]
    fn resolve_mcp_description_uses_canonical_when_empty_and_preserves_explicit() {
        let current = canonical_mcp_description("dsh");
        assert_eq!(resolve_mcp_description("dsh", ""), current);
        assert_eq!(resolve_mcp_description("dsh", "   "), current);
        assert_eq!(resolve_mcp_description("dsh", &current), current);
    }
}
