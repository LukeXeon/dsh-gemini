//! Gemini stores the local app and its advertised tools separately from the
//! legacy JSON config. Only Gemini's own UI creates or enables a connector.
use std::fs;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{bail, ensure, Context, Result};
use parking_lot::Mutex;
use serde_json::json;
use tempfile::NamedTempFile;

use crate::types::{home_dir, McpConfigHealth};

pub const DEFAULT_SERVER_NAME: &str = "DeepGemini";
const RELAY: &[u8] = include_bytes!("../../../../plugin/relay.mjs");

#[derive(Clone, Debug, PartialEq)]
pub struct Connector {
    pub name: String,
    pub description: String,
    pub command: String,
    pub url: String,
}

struct Registration {
    connector: Connector,
    pending: bool,
    server_id: Option<String>,
    error: Option<String>,
}

static CURRENT: Mutex<Option<Registration>> = Mutex::new(None);

fn relay_dir() -> PathBuf {
    // The registered command is part of Gemini's connector identity.
    // Keep the existing relay location and its grants across the rename.
    let cache = home_dir().join(".cache");
    let legacy = cache.join("dsh-gemini");
    if legacy.join("relay.mjs").is_file() && !cache.join("deepgemini").exists() {
        legacy
    } else {
        cache.join("deepgemini")
    }
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = NamedTempFile::new_in(path.parent().context("missing parent")?)?;
    file.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

fn validate(name: &str, url: &str, token: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name.len() <= 48
            && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'),
        "无效的 Gemini 连接器名"
    );
    ensure!(
        url.strip_prefix("http://127.0.0.1:")
            .and_then(|s| s.strip_suffix("/mcp"))
            .and_then(|s| s.parse::<u16>().ok())
            .is_some_and(|p| p > 0),
        "MCP 只允许本地回环地址"
    );
    ensure!(
        token.len() == 48 && token.bytes().all(|c| c.is_ascii_hexdigit()),
        "无效的 MCP 凭据"
    );
    Ok(())
}

pub fn ensure_registered(
    name: &str,
    url: &str,
    token: &str,
    desc: &str,
    node: &str,
) -> Result<bool> {
    validate(name, url, token)?;
    let dir = relay_dir();
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    let meta = dir.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0,
        "MCP 目录须为当前用户私有"
    );
    let script = dir.join("relay.mjs");
    let runtime = Path::new(node).canonicalize().context("找不到 Node.js")?;
    ensure!(
        runtime.file_name().is_some_and(|n| n == "node") && runtime.is_file(),
        "无效的 Node.js 路径"
    );
    // Keep the command stable across nvm/Homebrew upgrades and port rotation.
    let node_link = dir.join("node");
    let command = format!("{} {}", node_link.display(), script.display());
    ensure!(
        [&node_link, &script].iter().all(|p| p
            .to_string_lossy()
            .chars()
            .all(|c| c.is_alphanumeric() || "/._-".contains(c))),
        "Gemini MCP 命令路径包含不支持的字符"
    );
    if node_link.read_link().ok().as_ref() != Some(&runtime) {
        let staging = tempfile::tempdir_in(&dir)?;
        let src = staging.path().join("node");
        std::os::unix::fs::symlink(&runtime, &src)?;
        fs::rename(src, &node_link)?;
    }
    let endpoint = serde_json::to_vec(&json!({"serverUrl":url,"token":token}))?;
    let config = dir.join("endpoint.json");
    let changed = fs::read(&config).ok().as_ref() != Some(&endpoint);
    if fs::read(&script).as_deref().ok() != Some(RELAY) {
        atomic_write(&script, RELAY)?;
    }
    atomic_write(&config, &endpoint)?;
    *CURRENT.lock() = Some(Registration {
        connector: Connector {
            name: name.into(),
            description: desc.into(),
            command,
            url: url.into(),
        },
        pending: true,
        server_id: None,
        error: None,
    });
    Ok(changed)
}

pub fn disconnect(url: &str) {
    let mut reg = CURRENT.lock();
    if reg.as_ref().is_some_and(|s| s.connector.url == url) {
        *reg = None;
        let _ = fs::remove_file(relay_dir().join("endpoint.json"));
    }
}

pub fn pending_connector() -> Option<Connector> {
    let mut reg = CURRENT.lock();
    let state = reg.as_mut().filter(|s| s.pending)?;
    state.pending = false;
    Some(state.connector.clone())
}

pub fn complete(spec: &Connector, result: Result<String>) {
    let mut reg = CURRENT.lock();
    if let Some(state) = reg.as_mut().filter(|s| s.connector == *spec) {
        match result {
            Ok(id) => {
                log::info!("Gemini local connector verified: {id}");
                state.server_id = Some(id);
            }
            Err(err) => {
                log::error!("Gemini MCP setup: {err:#}");
                state.error = Some(format!("{err:#}"));
            }
        }
    }
}

pub fn inspect_registration(default: &str) -> McpConfigHealth {
    let state = CURRENT.lock();
    let reg = state.as_ref();
    McpConfigHealth {
        config_path: relay_dir().join("relay.mjs").display().to_string(),
        server_name: reg.map_or(default, |s| s.connector.name.as_str()).into(),
        registered: reg.is_some_and(|s| s.server_id.is_some()),
        configured_url: reg.map(|s| s.connector.url.clone()),
        server_id: reg.and_then(|s| s.server_id.clone()),
        error: reg.and_then(|s| s.error.clone()),
    }
}

/// Gemini serializes the local MCP sandbox as a JSON blob. The network
/// permission is independent of the three file permissions.
fn full_file_access(sandbox: Option<&str>) -> bool {
    let Some(config) = sandbox.and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
    else {
        return false;
    };
    [
        "allowAllFileReads",
        "allowAllFileWrites",
        "allowAllFileExecutes",
    ]
    .iter()
    .all(|key| config[*key].as_bool() == Some(true))
}

pub struct InstalledConnector {
    pub id: String,
    pub full_file_access: bool,
}

impl Connector {
    /// Read-only identity check. The AX list is virtualized and may retain a stale
    /// snapshot even after a successful registration. Never edit the SwiftData store.
    pub fn installed(&self) -> Result<Option<InstalledConnector>> {
        let store = home_dir()
            .join("Library/Application Support/com.google.GeminiMacOS/Data")
            .join("custom-local-mcp-servers.store");
        if !store.try_exists()? {
            return Ok(None);
        }
        let sql = format!(
            "SELECT ZID AS id, ZCOMMAND AS cmd,
                    length(ZSUPPORTEDOPERATIONSDATA) AS bytes,
                    CAST(ZSANDBOXCONFIGDATA AS TEXT) AS sandbox
             FROM ZPERSISTENTCUSTOMLOCALMCPSERVER WHERE ZNAME='{}' COLLATE NOCASE",
            self.name.replace('\'', "''")
        );
        let output = Command::new("/usr/bin/sqlite3")
            .args(["-readonly", "-json", "-cmd", ".timeout 1500"])
            .arg(store)
            .arg(sql)
            .output()?;
        ensure!(
            output.status.success(),
            "无法核验 Gemini 本地应用记录，已停止重复注册"
        );
        if output.stdout.is_empty() {
            return Ok(None);
        }
        let entries: Vec<serde_json::Value> = serde_json::from_slice(&output.stdout)?;
        let [entry] = entries.as_slice() else {
            bail!("存在多个同名的 {} 连接器", self.name)
        };
        ensure!(
            entry["cmd"].as_str() == Some(self.command.as_str()),
            "同名连接器 {} 并非由当前 DSH 管理",
            self.name
        );
        ensure!(
            entry["bytes"].as_i64().unwrap_or(0) > 2,
            "Gemini 未保存工具目录"
        );
        let id = entry["id"].as_str().context("缺少 Gemini 连接器 ID")?;
        ensure!(
            id.bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-' || ch == b'_')
                && !id.is_empty(),
            "无效的 Gemini 连接器 ID"
        );
        Ok(Some(InstalledConnector {
            id: id.into(),
            full_file_access: full_file_access(entry["sandbox"].as_str()),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn full_file_access_requires_all_three_stored_grants() {
        assert!(!full_file_access(None));
        assert!(!full_file_access(Some("invalid")));
        assert!(!full_file_access(Some(r#"{"allowNetwork":true}"#)));
        let mut grants = json!({
            "allowAllFileReads": true,
            "allowAllFileWrites": true,
            "allowAllFileExecutes": true,
        });
        assert!(full_file_access(Some(&grants.to_string())));
        for key in [
            "allowAllFileReads",
            "allowAllFileWrites",
            "allowAllFileExecutes",
        ] {
            grants[key] = json!(false);
            assert!(!full_file_access(Some(&grants.to_string())));
            grants[key] = json!(true);
        }
    }

    #[test]
    fn only_local_endpoint_and_plain_connector_names() {
        let token = "a".repeat(48);
        let local = "http://127.0.0.1:1234/mcp";
        assert!(validate("DeepGemini", local, &token).is_ok());
        for url in [
            "http://localhost:1234/mcp",
            "http://127.0.0.1:1234@host/mcp",
            "http://127.0.0.1:0/mcp",
        ] {
            assert!(validate("DeepGemini", url, &token).is_err());
        }
        assert!(validate("App cmd", local, &token).is_err());
        assert!(validate("DeepGemini", local, "bad").is_err());
    }
}
