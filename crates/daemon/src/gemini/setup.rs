//! Registers the DSH Gemini MCP endpoint with Gemini via `~/.gemini/config/mcp_config.json`.
//!
//! Only the requested server entry (default: `dsh`) is touched, leaving other
//! MCP entries intact.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde_json::{json, Map, Value};

use crate::types::{data_dir, home_dir, McpConfigHealth};

pub const DEFAULT_SERVER_NAME: &str = "dsh";
pub const DEFAULT_MCP_DESCRIPTION: &str = "DeepSeek Harness (DSH) local coding tools bridge. Use these tools for all local file operations, code search, and shell commands; pass _dsh_sid from the [DSH sid=...] message header.";

pub fn mcp_config_path() -> PathBuf {
    home_dir()
        .join(".gemini")
        .join("config")
        .join("mcp_config.json")
}

/// Resolves the `dsh-gemini-mcp` stdio shim binary distributed alongside `dsh-gemini-daemon`.
fn resolved_bundle_shim_path() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join("dsh-gemini-mcp");
            if sibling.exists() {
                return sibling;
            }
        }
    }
    PathBuf::from("/Applications/DSH Gemini.app/Contents/MacOS/dsh-gemini-mcp")
}

/// Ensures a space-free symlink at `~/.dsh-gemini/bin/dsh-gemini-mcp` pointing to the
/// bundled `dsh-gemini-mcp` binary inside `DSH Gemini.app`, and returns that path.
///
/// Gemini.app invokes MCP `command` entries through a shell without quoting spaces, so
/// pointing directly to `/Applications/DSH Gemini.app/...` splits on whitespace (exit 127).
pub fn default_mcp_command() -> PathBuf {
    let target = resolved_bundle_shim_path();
    let link_dir = data_dir().join("bin");
    let link_path = link_dir.join("dsh-gemini-mcp");
    if std::fs::create_dir_all(&link_dir).is_ok() {
        let already_ok = std::fs::read_link(&link_path)
            .map(|existing| existing == target)
            .unwrap_or(false);
        if already_ok {
            return link_path;
        }
        let _ = std::fs::remove_file(&link_path);
        if std::os::unix::fs::symlink(&target, &link_path).is_ok() {
            return link_path;
        }
    }
    target
}

/// Non-mutating check of `~/.gemini/config/mcp_config.json` for `server_name`.
pub fn inspect_registration(server_name: &str) -> McpConfigHealth {
    let path = mcp_config_path();
    let config_path = path.display().to_string();
    let parsed = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let entry = parsed
        .as_ref()
        .and_then(|v| v.get("mcpServers"))
        .and_then(|s| s.get(server_name));
    let configured_command = entry
        .and_then(|e| e.get("command"))
        .and_then(|c| c.as_str())
        .filter(|c| !c.trim().is_empty())
        .map(str::to_string);
    let registered = configured_command
        .as_deref()
        .map(|cmd| Path::new(cmd).exists())
        .unwrap_or(false);
    McpConfigHealth {
        config_path,
        server_name: server_name.to_string(),
        registered,
        configured_command,
    }
}

pub fn desired_entry(command: &str, description: &str) -> Value {
    json!({
        "command": command,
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
pub fn ensure_registered(server_name: &str, command: &str, description: &str) -> Result<bool> {
    let mut root = read_config()?;
    let want = desired_entry(command, description);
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
