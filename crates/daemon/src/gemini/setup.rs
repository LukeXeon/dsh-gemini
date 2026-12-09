//! Registers the DSH Gemini MCP endpoint with Gemini via `~/.gemini/config/mcp_config.json`.
//!
//! Only the requested server entry (default: `dsh`) is touched, leaving other
//! MCP entries intact.

use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use anyhow::{Context, Result};
use parking_lot::Mutex;
use serde_json::{json, Map, Value};

use crate::types::{data_dir, home_dir, McpConfigHealth};

struct InspectCacheEntry {
    server_name: String,
    mtime: Option<SystemTime>,
    len: u64,
    health: McpConfigHealth,
}

static ATOMIC_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);
static MCP_CONFIG_LOCK: Mutex<()> = Mutex::new(());
static INSPECT_CACHE: Mutex<Option<InspectCacheEntry>> = Mutex::new(None);

pub const DEFAULT_SERVER_NAME: &str = "dsh";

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
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let seq = ATOMIC_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), seq));
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut opts = std::fs::OpenOptions::new();
        opts.create(true).write(true).truncate(true);
        if let Some(m) = mode {
            opts.mode(m);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        if let Some(m) = mode {
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(m));
        }
    }
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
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
    let want = desired_entry(server_url, token, description);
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
