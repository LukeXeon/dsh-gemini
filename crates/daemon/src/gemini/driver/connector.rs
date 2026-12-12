use super::*;
use crate::gemini::ax::Node;
use crate::gemini::setup::Connector;

const NAME: &str = "custom_mcp_local_name_text_field";
const DESC: &str = "custom_mcp_local_description_text_field";
const COMMAND: &str = "custom_mcp_local_command_text_field";
const FULL_ACCESS: &str = "custom_mcp_allow_full_file_access_toggle";
const NEXT: &str = "custom_mcp_url_next_button";
const CONSENT: &str = "custom_mcp_local_consent_checkbox";
const ACCEPT: &str = "custom_mcp_local_consent_allow_button";

fn matches(n: &Node, label: &str) -> bool {
    [n.title.trim(), n.desc.trim(), n.value.trim(), n.help.trim()].contains(&label)
}

fn press(el: &El, what: &str) -> Result<()> {
    el.press()
        .map_err(|err| anyhow!("无法点击 {what} (AX {err})"))
}

fn checked(node: &Node) -> bool {
    node.selected || matches!(node.value.as_str(), "1" | "true" | "on")
}

fn local_fields(spec: &Connector) -> [(&'static str, &str); 3] {
    [
        (NAME, &spec.name),
        (DESC, &spec.description),
        (COMMAND, &spec.command),
    ]
}

/// Return the exact toggle to press, or None if full access is already on.
/// Recheck the local command on every snapshot, including after SwiftUI redraws.
fn access_toggle<'a>(form: &'a Tree, spec: &Connector) -> Result<Option<&'a El>> {
    for (id, expected) in local_fields(spec) {
        anyhow::ensure!(
            form.by_id(id)
                .is_some_and(|t| t.node.value.trim() == expected.trim()),
            "Gemini 未保留 {id}"
        );
    }
    let toggle = form.by_id(FULL_ACCESS).context("缺少完整文件访问开关")?;
    if checked(&toggle.node) {
        return Ok(None);
    }
    anyhow::ensure!(
        toggle.node.enabled && matches!(toggle.node.value.as_str(), "0" | "false" | "off"),
        "无法确认完整文件访问开关状态"
    );
    Ok(Some(&toggle.el))
}

impl Driver {
    // Registration runs as one idle driver operation. Quota windows and the
    // generic popup dismissor must not run between staging and consent.
    pub fn ensure_connector(&self, spec: &Connector) -> Result<String> {
        let _focus = app::FocusPreserver::capture_guarded();
        let existing = spec.installed()?.map(|installed| {
            // Preserve existing IDs and grants. This Gemini build only offers
            // the access switch on creation, not when reconnecting an app.
            if !installed.full_file_access {
                log::warn!(
                    "Gemini 本地连接器 {} 当前仅有受限文件访问权限，需重新添加才能更新权限",
                    installed.id
                );
            }
            installed.id
        });
        let mark = crate::types::data_dir().join("connector-id");
        if let Some(ref id) = existing {
            if std::fs::read_to_string(&mark).ok().as_ref() == Some(id) {
                return Ok(id.clone());
            }
        }
        let was = self.selected_chat_fresh();
        let result = self.configure_connector(spec, existing);
        if let Err(ref err) = result {
            log::warn!("Gemini setup stage failed: {err:#}");
            // Never record AX values, arguments or conversation text.
            let _ = self.connector_tree(true, &|n| {
                if (n.id.starts_with("custom_mcp_")
                    || n.id.starts_with("gemini_sidebar_rail")
                    || n.id.contains("customize")
                    || n.id.contains("sidebar_more"))
                    && n.id.len() < 80
                {
                    log::info!("MCP setup: {} {}", n.role, n.id);
                }
                false
            });
        }
        if result.is_ok() || self.pane().is_ok_and(|p| p.input.is_none()) {
            if let Some(cid) = was {
                let _ = self.open_chat(&cid);
            }
            if self.pane().is_ok_and(|p| p.input.is_none()) {
                let _ = self.press_menu(&self.sel()?.menu_new_chat);
            }
        }
        let id = result?;
        std::fs::create_dir_all(crate::types::data_dir())?;
        std::fs::write(mark, &id)?;
        Ok(id)
    }

    fn connector_tree(&self, side: bool, find: &dyn Fn(&Node) -> bool) -> Option<Tree> {
        let app = self.app_el().ok()?;
        let mut wins = app.windows();
        if let Some(focused) = app.el_attr("AXFocusedWindow") {
            if !wins.contains(&focused) {
                wins.insert(0, focused);
            }
        }
        for sheet in wins
            .iter()
            .flat_map(|w| w.els_attr("AXSheets"))
            .collect::<Vec<_>>()
        {
            if !wins.contains(&sheet) {
                wins.insert(0, sheet);
            }
        }
        for w in wins {
            let mut budget = 1500;
            let tree = w.tree(24, &mut budget, &|n| {
                n.role == "AXTable"
                    || ui::is_sidebar_row_id(&n.id)
                    || (!side && (n.role == "AXOutline" || n.id == ids::SHARED_SIDEBAR_LIST))
            });
            if tree.find(find).is_some() {
                return Some(tree);
            }
        }
        None
    }

    fn connector_wait(&self, what: &str, find: impl Fn(&Node) -> bool) -> Result<Tree> {
        wait_for(Duration::from_secs(9), Duration::from_millis(140), || {
            self.connector_tree(false, &find)
        })
        .ok_or_else(|| anyhow!("Gemini 连接器缺少 {what}"))
    }

    fn open_connectors(&self) -> Result<()> {
        let strings = &self.sel()?.strings;
        let customize = strings.t("JANUS_SIDEBAR_CUSTOMIZE_TITLE", "Customize");
        let more = strings.t("SIDEBAR_MORE_TITLE", "More");
        let tab = strings.t("CUSTOMIZE_CATEGORY_CONNECTORS", "Connectors");
        let add = strings.t("JANUS_CUSTOMIZE_CREATE_CUSTOM_APP_BUTTON_TITLE", "Custom");
        let row = |n: &Node| {
            matches!(
                n.role.as_str(),
                "AXButton" | "AXMenuButton" | "AXMenuItem" | "AXRadioButton"
            )
        };
        let is_add = |n: &Node| {
            n.id == format!("tab_stop_{add}") || n.id == "customize_connectors_reset_mcp_button"
        };
        let is_tab = |n: &Node| row(n) && matches(n, &tab);
        let is_back = |n: &Node| n.id.starts_with("tab_stop_back_header_");
        let nav = |n: &Node| is_tab(n) || is_back(n) || is_add(n);
        if self.connector_tree(false, &nav).is_none() {
            self.ensure_sidebar_ready();
            let direct = |n: &Node| row(n) && matches(n, &customize);
            let open = |n: &Node| row(n) && matches(n, &more);
            let side = self
                .connector_tree(true, &|n| direct(n) || open(n))
                .context("Gemini 边栏没有自定义或更多入口")?;
            if let Some(btn) = side.find(&direct) {
                let _ = btn.el.press();
            } else {
                let btn = side.find(&open).context("没有更多入口")?;
                btn.el.set_timeout(0.35);
                let _ = btn.el.press();
                sleep_ms(150);
                let item = wait_for(Duration::from_secs(5), Duration::from_millis(120), || {
                    let t = self.connector_tree(true, &|n| direct(n) || nav(n))?;
                    if t.find(&nav).is_some() {
                        return Some(None);
                    }
                    t.find(&direct).map(|n| Some(n.el.clone()))
                })
                .context("更多菜单中找不到自定义")?;
                // The popover may be invalidated by successful navigation
                // before AXPress returns. Verify the destination below.
                if let Some(item) = item {
                    let _ = item.press();
                }
            }
        }
        let mut tree = self.connector_wait("自定义页", nav)?;
        if let Some(back) = tree.find(&is_back) {
            press(&back.el, "返回")?;
            tree = self.connector_wait("关联应用页签", |n| is_add(n) || is_tab(n))?;
        }
        if tree.find(&is_add).is_none() {
            let btn = tree.find(&is_tab).context("未找到关联应用")?;
            let _ = btn.el.press();
        }
        self.connector_wait("连接器列表", is_add)?;
        Ok(())
    }

    fn configure_connector(&self, spec: &Connector, existing: Option<String>) -> Result<String> {
        let strings = &self.sel()?.strings;
        let is_consent = |n: &Node| n.id == CONSENT;
        let creating = existing.is_none();
        let mut existing = existing;
        let staged_here = self.connector_tree(false, &is_consent).is_none();
        if staged_here {
            self.open_connectors()?;
            if let Some(ref id) = existing {
                let row_id = format!("tab_stop_item_row_{id}");
                let section = self.connector_wait("自定义应用", |n| {
                    n.id == "customize_connectors_reset_mcp_button"
                })?;
                if section.by_id(&row_id).is_none() {
                    let reset = section
                        .by_id("customize_connectors_reset_mcp_button")
                        .context("找不到自定义分区")?;
                    let _ = reset.el.perform("AXScrollToVisible");
                    let mut cur = reset.el.parent();
                    for _ in 0..10 {
                        let Some(el) = cur else { break };
                        if el.str_attr("AXRole").as_deref() == Some("AXScrollArea") {
                            if let Some(sb) = el.el_attr("AXVerticalScrollBar") {
                                let _ = sb.set_num("AXValue", 1.0);
                            }
                            break;
                        }
                        cur = el.parent();
                    }
                }
                let details =
                    self.connector_wait("已安装的 DSH 连接器", |n| n.id == row_id)?;
                press(&details.by_id(&row_id).unwrap().el, "DSH 连接器")?;
                let tree = self.connector_wait("关联状态", |n| {
                    matches!(
                        n.id.as_str(),
                        "CustomizeAppDetails.ConnectButton"
                            | "CustomizeAppDetails.DisconnectButton"
                    )
                })?;
                if tree.by_id("CustomizeAppDetails.DisconnectButton").is_some() {
                    return Ok(id.clone());
                }
                press(
                    &tree.by_id("CustomizeAppDetails.ConnectButton").unwrap().el,
                    "关联",
                )?;
                let next = self.connector_wait("关联结果", |n| {
                    is_consent(n) || n.id == "CustomizeAppDetails.DisconnectButton"
                })?;
                if next.by_id(CONSENT).is_none() {
                    return Ok(id.clone());
                }
            } else {
                let add = format!(
                    "tab_stop_{}",
                    strings.t("JANUS_CUSTOMIZE_CREATE_CUSTOM_APP_BUTTON_TITLE", "Custom")
                );
                let tree = self.connector_wait("添加自定义应用", |n| n.id == add)?;
                let _ = tree.by_id(&add).unwrap().el.press();
                let form = self.connector_wait("本地 MCP 表单", |n| n.id == COMMAND)?;
                for (id, value) in local_fields(spec) {
                    let el = &form.by_id(id).context("本地 MCP 字段缺失")?.el;
                    // In a background SwiftUI sheet AXValue can change without
                    // committing the bound model until the field has focus.
                    let _ = el.set_bool("AXFocused", true);
                    sleep_ms(90);
                    el.set_str("AXValue", value)
                        .map_err(|e| anyhow!("写入 {id} 失败 (AX {e})"))?;
                }
                let _ = form
                    .by_id(NAME)
                    .context("缺少连接器名称")?
                    .el
                    .set_bool("AXFocused", true);
                sleep_ms(300);
                let form =
                    self.connector_wait("本地 MCP 权限设置", |n| n.id == FULL_ACCESS)?;
                if let Some(toggle) = access_toggle(&form, spec)? {
                    press(toggle, "授予完整文件访问权限")?;
                }
                // The sheet may replace its controls while committing the change.
                let next = wait_for(Duration::from_secs(9), Duration::from_millis(140), || {
                    let ready = self.connector_tree(false, &|n| n.id == NEXT && n.enabled)?;
                    match access_toggle(&ready, spec) {
                        Ok(None) => ready.by_id(NEXT).map(|t| Ok(t.el.clone())),
                        Ok(Some(_)) => None,
                        Err(e) => Some(Err(e)),
                    }
                })
                .context("Gemini 未启用完整文件访问或验证按钮不可用")??;
                log::info!("Gemini MCP form validated, requesting tool discovery");
                press(&next, "验证本地 MCP")?;
            }
        }
        let consent = self.connector_wait("本地 MCP 安全确认", is_consent)?;
        log::info!("Gemini MCP local consent panel detected");
        let identity = |n: &Node| {
            [&n.desc, &n.title, &n.value]
                .iter()
                .any(|v| v.split_whitespace().next() == Some(spec.name.as_str()))
        };
        anyhow::ensure!(
            consent.find(&identity).is_some(),
            "关联目标与 DSH 名称不一致"
        );
        // A modal left behind by a prior attempt must also match the stored command.
        if existing.is_none() {
            existing = spec.installed()?.map(|app| app.id);
        }
        anyhow::ensure!(
            staged_here || existing.is_some(),
            "未能核验已有确认窗口的来源"
        );
        let toggle = consent.by_id(CONSENT).unwrap();
        if !checked(&toggle.node) {
            press(&toggle.el, "同意关联 DSH")?;
            sleep_ms(180);
        }
        let verified =
            self.connector_wait("已勾选 DSH 确认框", |n| is_consent(n) && checked(n))?;
        anyhow::ensure!(verified.find(&identity).is_some(), "关联目标已变化");
        press(
            &verified.by_id(ACCEPT).context("没有关联按钮")?.el,
            "关联 DSH",
        )?;
        log::info!("Gemini MCP sent consent, verifying registration");
        wait_for(Duration::from_secs(15), Duration::from_millis(200), || {
            if self.connector_tree(false, &is_consent).is_some() {
                return None;
            }
            let app = spec.installed().ok().flatten()?;
            if creating && !app.full_file_access {
                return None;
            }
            existing
                .as_ref()
                .is_none_or(|old| *old == app.id)
                .then_some(app.id)
        })
        .context("Gemini 未确认本地应用、工具目录或完整文件访问权限")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form() -> (Connector, Tree) {
        let spec = Connector {
            name: "TestBridge".into(),
            command: "/example/node /example/relay.mjs".into(),
            description: "Test bridge".into(),
            url: "http://127.0.0.1:1234/mcp".into(),
        };
        let el = El::app(std::process::id() as i32);
        let field = |id: &str, value: &str| Tree {
            el: el.clone(),
            kids: Vec::new(),
            node: Node {
                id: id.into(),
                value: value.into(),
                enabled: true,
                ..Default::default()
            },
        };
        let mut root = field("form", "");
        root.kids = local_fields(&spec)
            .into_iter()
            .map(|(id, v)| field(id, v))
            .collect();
        root.kids.push(field(FULL_ACCESS, "0"));
        (spec, root)
    }

    #[test]
    fn full_access_is_enabled_once_and_never_toggled_off() {
        let (spec, mut form) = form();
        assert!(access_toggle(&form, &spec).unwrap().is_some());
        for value in ["1", "true", "on"] {
            form.kids.last_mut().unwrap().node.value = value.into();
            assert!(access_toggle(&form, &spec).unwrap().is_none());
        }
        let toggle = &mut form.kids.last_mut().unwrap().node;
        toggle.value.clear();
        toggle.selected = true;
        assert!(access_toggle(&form, &spec).unwrap().is_none());
    }

    #[test]
    fn no_access_grant_for_unverified_form_or_unknown_toggle_state() {
        let (spec, mut form) = form();
        for id in [NAME, DESC, COMMAND] {
            let mut other = form.clone();
            other
                .kids
                .iter_mut()
                .find(|t| t.node.id == id)
                .unwrap()
                .node
                .value = "unrelated".into();
            assert!(access_toggle(&other, &spec).is_err());
        }
        form.kids.last_mut().unwrap().node.enabled = false;
        assert!(access_toggle(&form, &spec).is_err());
        let toggle = &mut form.kids.last_mut().unwrap().node;
        toggle.enabled = true;
        toggle.value.clear();
        assert!(access_toggle(&form, &spec).is_err());
        form.kids.pop();
        assert!(access_toggle(&form, &spec).is_err());
    }
}
