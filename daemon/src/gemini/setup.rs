//! Registers the DSH Gemini MCP endpoint with Gemini via `~/.gemini/config/mcp_config.json`.
//!
//! Only the requested server entry (default: `dsh`) is touched, leaving `gcode` and other
//! MCP entries intact.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde_json::{json, Map, Value};

use crate::types::{data_dir, home_dir};

pub const DEFAULT_SERVER_NAME: &str = "dsh";

pub fn mcp_config_path() -> PathBuf {
    home_dir().join(".gemini").join("config").join("mcp_config.json")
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
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    if let Some(m) = mode {
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(m));
    }
    std::fs::rename(&tmp, path)?;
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
    Ok(true)
}
