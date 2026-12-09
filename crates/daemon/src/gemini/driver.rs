//! Operations on the Gemini UI. Everything here is synchronous and runs on the driver thread.

use std::cell::RefCell;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use objc2::runtime::ProtocolObject;
use objc2_app_kit::{NSPasteboard, NSPasteboardItem, NSPasteboardWriting};
use objc2_foundation::{NSArray, NSData, NSString};

use super::app;
use super::ax::{El, Tree};
use super::strings::GeminiStrings;
use super::ui::{self, ids, ChatPane, Row, Selectors, SidebarEntry};
use super::virtual_display::VirtualDisplayHandle;
use crate::types::{QuotaDetails, SendTurnOutcome};

const MAX_MODEL_CYCLE_STEPS: usize = 32;
/// Short-lived sidebar snapshot cache to avoid redundant full AX outline walks across tight
/// worker ticks and nested `selected_chat()` checks, while still keeping badges fresh.
const SIDEBAR_CACHE_TTL: Duration = Duration::from_millis(400);

pub struct Driver {
    pub app_path: Option<PathBuf>,
    pub sel: Option<Selectors>,
    pid: Option<i32>,
    app_el: Option<El>,
    sidebar_cache: RefCell<Option<(Instant, Vec<SidebarEntry>)>>,
}

fn sleep_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

/// Poll `f` every `step` until it returns Some or `timeout` elapses.
pub fn wait_for<T>(
    timeout: Duration,
    step: Duration,
    mut f: impl FnMut() -> Option<T>,
) -> Option<T> {
    let start = Instant::now();
    loop {
        if let Some(v) = f() {
            return Some(v);
        }
        if start.elapsed() >= timeout {
            return None;
        }
        std::thread::sleep(step);
    }
}

fn norm(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn composer_text_matches(cur: &str, want_norm: &str) -> bool {
    let cur_norm = norm(cur);
    if cur_norm == want_norm {
        return true;
    }
    if want_norm.is_empty() || cur_norm.is_empty() {
        return false;
    }
    let want_chars = want_norm.chars().count();
    let cur_chars = cur_norm.chars().count();
    let tol = (want_chars / 50).max(4);
    if cur_chars < want_chars.saturating_sub(tol) {
        return false;
    }
    if want_chars > 32 {
        let prefix: String = want_norm.chars().take(24).collect();
        cur_norm.starts_with(&prefix)
    } else {
        true
    }
}

fn image_uti(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "public.jpeg",
        "gif" => "com.compuserve.gif",
        "webp" => "org.webmproject.webp",
        _ => "public.png",
    }
}

impl Driver {
    pub fn new() -> Driver {
        Driver {
            app_path: app::app_path(),
            sel: None,
            pid: None,
            app_el: None,
            sidebar_cache: RefCell::new(None),
        }
    }

    pub fn invalidate_sidebar_cache(&self) {
        *self.sidebar_cache.borrow_mut() = None;
    }

    pub fn sel(&self) -> Result<&Selectors> {
        self.sel
            .as_ref()
            .ok_or_else(|| anyhow!("尚未识别 Gemini 的界面语言"))
    }

    /// (Re)attach to the running Gemini process. Returns false when it isn't running.
    pub fn attach(&mut self) -> bool {
        match app::pid() {
            Some(pid) => {
                if self.pid != Some(pid) {
                    self.pid = Some(pid);
                    self.app_el = Some(El::app(pid));
                    self.invalidate_sidebar_cache();
                }
                true
            }
            None => {
                self.pid = None;
                self.app_el = None;
                self.invalidate_sidebar_cache();
                false
            }
        }
    }

    pub fn app_el(&self) -> Result<&El> {
        self.app_el
            .as_ref()
            .ok_or_else(|| anyhow!("Gemini 没有运行"))
    }

    fn is_settings_win_node(&self, n: &super::ax::Node) -> bool {
        let t = n.title.trim();
        let id = n.id.trim();
        let settings_title = self
            .sel
            .as_ref()
            .map(|s| s.settings_window_title.as_str())
            .unwrap_or("Settings");
        let usage_title = self
            .sel
            .as_ref()
            .map(|s| s.settings_usage_limits.as_str())
            .unwrap_or("Usage limits");
        t == settings_title
            || t == usage_title
            || t.eq_ignore_ascii_case("settings")
            || t.eq_ignore_ascii_case("usage limits")
            || matches!(t, "设置" | "設定" | "用量限额" | "用量限制")
            || id.contains("Settings")
            || id.contains("settings")
    }

    pub fn main_window(&self) -> Option<El> {
        let app = self.app_el.as_ref()?;
        let mut prefix_fallback = None;
        let mut untitled = Vec::new();
        for w in app.windows() {
            let n = w.node();
            if n.subrole != "AXStandardWindow"
                || self.is_settings_win_node(&n)
                || app::is_auxiliary_window_node(&n)
            {
                continue;
            }
            if app::is_canonical_omnichat_title(&n.title) {
                return Some(w);
            }
            if prefix_fallback.is_none() && n.title.trim().starts_with("Gemini") {
                prefix_fallback = Some(w);
                continue;
            }
            untitled.push(w);
        }
        if prefix_fallback.is_some() {
            return prefix_fallback;
        }
        untitled.into_iter().find(|w| {
            let mut budget = 80;
            let shallow = w.tree(5, &mut budget, &|_| false);
            shallow
                .find(&|sn| {
                    sn.id == ids::SETTINGS_SIDEBAR_LIST
                        || sn.id == ids::SETTINGS_SEARCH_FIELD
                        || sn.id == ids::USAGE_LIMITS_NAV
                })
                .is_none()
        })
    }

    /// Identify the UI language. Prefers the system preference, verified against the live menu bar.
    pub fn load_selectors(&mut self) -> Result<()> {
        let app_path = self.app_path.clone().context("没有找到 Gemini.app")?;
        let menu_titles = self.menu_item_titles();
        let mut strings =
            GeminiStrings::detect(&app_path).context("无法读取 Gemini 的本地化字符串")?;
        let ok = strings
            .get("MENU_NEXT_MODEL")
            .map(|t| menu_titles.iter().any(|m| m == t))
            .unwrap_or(false);
        if !ok && !menu_titles.is_empty() {
            if let Some(s) =
                GeminiStrings::detect_by_observation(&app_path, "MENU_NEXT_MODEL", &menu_titles)
            {
                strings = s;
            }
        }
        log::info!("Gemini UI language: {}", strings.lang);
        self.sel = Some(Selectors::new(strings));
        Ok(())
    }

    fn menu_items(&self) -> Vec<(String, El)> {
        let mut out = Vec::new();
        let Some(app) = self.app_el.as_ref() else {
            return out;
        };
        let Some(bar) = app.el_attr("AXMenuBar") else {
            return out;
        };
        for top in bar.children() {
            for menu in top.children() {
                for item in menu.children() {
                    let t = item.str_attr("AXTitle").unwrap_or_default();
                    if !t.is_empty() {
                        out.push((t, item));
                    }
                }
            }
        }
        out
    }

    fn menu_item_titles(&self) -> Vec<String> {
        self.menu_items().into_iter().map(|(t, _)| t).collect()
    }

    pub fn press_menu(&self, title: &str) -> Result<()> {
        let _focus = app::FocusPreserver::capture_guarded();
        let item = self
            .menu_items()
            .into_iter()
            .find(|(t, _)| t == title)
            .map(|(_, e)| e)
            .ok_or_else(|| anyhow!("找不到菜单项“{title}”"))?;
        item.press()
            .map_err(|e| anyhow!("点击菜单项“{title}”失败（AX 错误 {e}）"))
    }

    /// Snapshot of the main window without transcript/sidebar rows.
    pub fn pane_tree(&self) -> Option<Tree> {
        let w = self.main_window()?;
        let mut budget = 900;
        Some(w.tree(30, &mut budget, &|n| {
            n.role == "AXRow" || n.role == "AXOutline"
        }))
    }

    pub fn pane(&self) -> Result<ChatPane> {
        let sel = self.sel()?;
        let t = self
            .pane_tree()
            .ok_or_else(|| anyhow!("找不到 Gemini 主窗口"))?;
        Ok(ui::parse_pane(sel, &t))
    }

    /// Locate the sidebar `AXOutline` and snapshot its conversation rows while pruning `AXTable`
    /// so long chat transcripts never exhaust the shallow search budget.
    fn sidebar_outline_tree(&self) -> Option<(El, El, Tree)> {
        let w = self.main_window()?;
        let mut budget = 800;
        let shallow = w.tree(10, &mut budget, &|n| {
            n.role == "AXOutline" || n.role == "AXTable" || n.role == "AXRow"
        });
        let outline = shallow.find(&|n| n.role == "AXOutline")?.el.clone();
        let mut full_budget = 4800;
        let full = outline.tree(8, &mut full_budget, &|_| false);
        Some((w, outline, full))
    }

    /// Always walks the live sidebar AX outline and refreshes the short-TTL cache.
    pub fn sidebar_fresh(&self) -> Vec<SidebarEntry> {
        let Some(sel) = self.sel.as_ref() else {
            return vec![];
        };
        let Some((_, _, full)) = self.sidebar_outline_tree() else {
            return vec![];
        };
        let entries = ui::parse_sidebar(sel, &full);
        if !entries.is_empty() {
            *self.sidebar_cache.borrow_mut() = Some((Instant::now(), entries.clone()));
        }
        entries
    }

    pub fn sidebar(&self) -> Vec<SidebarEntry> {
        if let Some((at, ref entries)) = *self.sidebar_cache.borrow() {
            if at.elapsed() < SIDEBAR_CACHE_TTL {
                return entries.clone();
            }
        }
        self.sidebar_fresh()
    }

    pub fn selected_chat(&self) -> Option<String> {
        self.sidebar()
            .into_iter()
            .find(|e| e.selected)
            .map(|e| e.chat_id)
    }

    fn selected_chat_fresh(&self) -> Option<String> {
        self.sidebar_fresh()
            .into_iter()
            .find(|e| e.selected)
            .map(|e| e.chat_id)
    }

    pub fn transcript_from(&self, pane: &ChatPane, n: usize) -> Result<Vec<Row>> {
        let trees = self.transcript_trees_from(pane, n);
        Ok(ui::parse_rows(self.sel()?, &trees))
    }

    fn transcript_trees_from(&self, pane: &ChatPane, n: usize) -> Vec<Tree> {
        let Some(table) = pane.transcript_table.as_ref() else {
            return vec![];
        };
        let rows: Vec<El> = table
            .children()
            .into_iter()
            .filter(|r| r.str_attr("AXRole").as_deref() == Some("AXRow"))
            .collect();
        let start = rows.len().saturating_sub(n);
        let mut trees = Vec::new();
        for r in &rows[start..] {
            let mut budget = 600;
            trees.push(r.tree(18, &mut budget, &|_| false));
        }
        trees
    }

    pub fn press_new_chat(&self) -> Result<()> {
        let _focus = app::FocusPreserver::capture_guarded();
        let sel = self.sel()?;
        let prev_selected = self.selected_chat();
        // Prefer the sidebar button (works while hidden); fall back to the File menu.
        let pane = self
            .pane_tree()
            .ok_or_else(|| anyhow!("找不到 Gemini 主窗口"))?;
        let btn = pane.find(&|n| n.role == "AXButton" && sel.new_chat.contains(&n.desc));
        match btn {
            Some(b) => {
                b.el.press()
                    .map_err(|e| anyhow!("点击“发起新对话”失败（AX 错误 {e}）"))?
            }
            None => self.press_menu(&sel.menu_new_chat)?,
        }
        // Wait until the window actually transitions out of any previously active/streaming chat
        // into the zero-state composer (`p.stop.is_none()`, `mode_task` & `input` mounted).
        wait_for(Duration::from_secs(25), Duration::from_millis(120), || {
            let p = self.pane().ok()?;
            let transitioned = prev_selected.is_none() || self.selected_chat() != prev_selected;
            (transitioned && p.stop.is_none() && p.mode_task.is_some() && p.input.is_some())
                .then_some(())
        })
        .ok_or_else(|| anyhow!("新对话界面没有出现（找不到“对话/任务”切换）。请确认 Gemini 已登录，且账号可以使用任务模式。"))
    }

    pub fn ensure_task_mode(&self) -> Result<()> {
        let _focus = app::FocusPreserver::capture_guarded();
        let pane = self.pane()?;
        let (btn, selected) = pane
            .mode_task
            .ok_or_else(|| anyhow!("找不到“任务”模式按钮，当前账号可能无法使用任务模式"))?;
        if selected {
            return Ok(());
        }
        btn.press()
            .map_err(|e| anyhow!("切换到任务模式失败（AX 错误 {e}）"))?;
        wait_for(Duration::from_secs(3), Duration::from_millis(100), || {
            self.pane()
                .ok()
                .and_then(|p| p.mode_task)
                .filter(|(_, s)| *s)
                .map(|_| ())
        })
        .ok_or_else(|| anyhow!("切换到任务模式后没有生效"))
    }

    /// Ensure Gemini is on a clean zero-state composer with Task Mode ("任务") selected.
    /// Reuses the current zero-state composer when empty; otherwise opens a new chat first.
    pub fn ensure_zero_state_task_mode(&self) -> Result<()> {
        if let Ok(p) = self.pane() {
            if p.stop.is_none() && p.input.is_some() {
                if matches!(p.mode_task, Some((_, true))) {
                    return Ok(());
                }
                if p.mode_task.is_some() && p.input_value.trim().is_empty() {
                    return self.ensure_task_mode();
                }
            }
        }
        self.press_new_chat()?;
        self.ensure_task_mode()
    }

    pub fn current_model(&self) -> Option<String> {
        self.pane().ok()?.model.map(|(_, m)| m)
    }

    pub fn select_model(&self, want: &str) -> Result<String> {
        let _focus = app::FocusPreserver::capture_guarded();
        let sel = self.sel()?;
        let mut cur = self
            .current_model()
            .ok_or_else(|| anyhow!("找不到模型选择器"))?;
        if cur == want {
            return Ok(cur);
        }
        let first = cur.clone();
        for _ in 0..MAX_MODEL_CYCLE_STEPS {
            self.press_menu(&sel.menu_next_model)?;
            let prev = cur.clone();
            cur = wait_for(
                Duration::from_millis(1500),
                Duration::from_millis(80),
                || self.current_model().filter(|m| *m != prev),
            )
            .unwrap_or_else(|| prev.clone());
            if cur == want {
                return Ok(cur);
            }
            if cur == first {
                break;
            }
        }
        bail!("Gemini 里没有名为“{want}”的模型（当前为“{cur}”）")
    }

    /// Cycle through the model list in task mode and return canonical base Task Mode model names,
    /// leaving selection parked on a valid base Task Mode model.
    pub fn list_models(&self) -> Result<Vec<String>> {
        let _focus = app::FocusPreserver::capture_guarded();
        let sel = self.sel()?;
        let first = self
            .current_model()
            .ok_or_else(|| anyhow!("找不到模型选择器"))?;
        let mut raw = vec![first.clone()];
        let mut cur = first.clone();
        for _ in 0..MAX_MODEL_CYCLE_STEPS {
            self.press_menu(&sel.menu_next_model)?;
            let prev = cur.clone();
            cur = match wait_for(
                Duration::from_millis(1500),
                Duration::from_millis(80),
                || self.current_model().filter(|m| *m != prev),
            ) {
                Some(m) => m,
                None => break,
            };
            if cur == first {
                break;
            }
            if !raw.contains(&cur) {
                raw.push(cur.clone());
            }
        }
        let models = sel.normalize_task_models(&raw);
        let desired = if models.contains(&first) {
            Some(first.as_str())
        } else {
            sel.thinking_variant_base(&first, &models)
                .or_else(|| models.first().map(String::as_str))
        };
        if let Some(want) = desired {
            if cur != want {
                let _ = self.select_model(want);
            }
        }
        Ok(models)
    }

    fn find_paste_menu_item(&self) -> Option<El> {
        let app = self.app_el.as_ref()?;
        let bar = app.el_attr("AXMenuBar")?;
        let mut by_title = None;
        for top in bar.children() {
            for menu in top.children() {
                for item in menu.children() {
                    let cmd = item.str_attr("AXMenuItemCmdChar").unwrap_or_default();
                    let mods = item
                        .num_attr("AXMenuItemCmdModifiers")
                        .map(|n| n as i64)
                        .unwrap_or(-1);
                    if cmd.eq_ignore_ascii_case("v") && mods == 0 {
                        return Some(item);
                    }
                    if by_title.is_none() {
                        let t = item.str_attr("AXTitle").unwrap_or_default();
                        if matches!(t.as_str(), "Paste" | "粘贴" | "貼上") {
                            by_title = Some(item);
                        }
                    }
                }
            }
        }
        by_title
    }

    /// Best-effort: paste local image files into Gemini's composer via NSPasteboard + Edit->Paste
    /// (falling back to targeted `CGEventPostToPid` Cmd+V when the menu item is unavailable),
    /// restoring the user's previous clipboard contents afterwards.
    fn paste_images(&self, input: &El, images: &[PathBuf], cancel: Option<&AtomicBool>) {
        if images.is_empty() {
            return;
        }
        let focus = app::FocusPreserver::capture_guarded();
        let paste_item = self.find_paste_menu_item();
        let pb = NSPasteboard::generalPasteboard();
        // Snapshot current pasteboard items so we can restore them afterwards if untouched by user.
        let backup: Vec<Vec<(String, Vec<u8>)>> = pb
            .pasteboardItems()
            .map(|items| {
                items
                    .iter()
                    .map(|item| {
                        item.types()
                            .iter()
                            .filter_map(|ty| {
                                let data = item.dataForType(&ty)?;
                                Some((ty.to_string(), data.to_vec()))
                            })
                            .collect()
                    })
                    .collect()
            })
            .unwrap_or_default();

        let mut expected_change_count = pb.changeCount();
        for path in images {
            if cancel.map(|c| c.load(Ordering::Acquire)).unwrap_or(false) {
                break;
            }
            let Ok(bytes) = std::fs::read(path) else {
                log::warn!("读取待粘贴图片失败：{}", path.display());
                continue;
            };
            let uti = image_uti(path);
            pb.clearContents();
            let ns_type = NSString::from_str(uti);
            let ns_data = NSData::with_bytes(&bytes);
            pb.setData_forType(Some(&ns_data), &ns_type);
            expected_change_count = pb.changeCount();
            // Skip redundant `AXFocused = true` when the composer already holds internal focus
            // so AppKit/SwiftUI does not trigger an unnecessary `makeKeyAndOrderFront`.
            if input.bool_attr("AXFocused") != Some(true) {
                let _ = input.set_bool("AXFocused", true);
                focus.restore_settled(Duration::from_millis(60));
            }
            let pasted = if let Some(ref item) = paste_item {
                match item.press() {
                    Ok(()) => true,
                    Err(e) => {
                        log::debug!(
                            "Edit->Paste AXPress 失败（AX 错误 {e}），回退到 CGEventPostToPid Cmd+V：{}",
                            path.display()
                        );
                        self.pid
                            .or_else(app::pid)
                            .map(|p| super::skylight::post_cmd_v_to_pid(p).is_ok())
                            .unwrap_or(false)
                    }
                }
            } else {
                self.pid
                    .or_else(app::pid)
                    .map(|p| super::skylight::post_cmd_v_to_pid(p).is_ok())
                    .unwrap_or(false)
            };
            if !pasted {
                log::warn!("粘贴图片到 Gemini 失败：{}", path.display());
            } else {
                focus.restore_settled(Duration::from_millis(75));
                sleep_ms(275);
            }
        }

        // Only restore previous clipboard contents if the user didn't copy something new meanwhile.
        if pb.changeCount() == expected_change_count {
            pb.clearContents();
            if !backup.is_empty() {
                let mut restored: Vec<
                    objc2::rc::Retained<ProtocolObject<dyn NSPasteboardWriting>>,
                > = Vec::with_capacity(backup.len());
                for entries in backup {
                    if entries.is_empty() {
                        continue;
                    }
                    let item = NSPasteboardItem::new();
                    for (ty, bytes) in entries {
                        let ns_type = NSString::from_str(&ty);
                        let ns_data = NSData::with_bytes(&bytes);
                        let _ = item.setData_forType(&ns_data, &ns_type);
                    }
                    restored.push(ProtocolObject::from_retained(item));
                }
                if !restored.is_empty() {
                    let arr = NSArray::from_retained_slice(&restored);
                    let _ = pb.writeObjects(&arr);
                }
            }
        }
    }

    /// Clicks `stop_button` directly on the currently displayed chat pane if present.
    /// Used when a newly submitted turn is cancelled before its sidebar `chat_id` is even known.
    pub fn stop_current_pane(&self) -> bool {
        let _focus = app::FocusPreserver::capture_guarded();
        if let Ok(p) = self.pane() {
            if let Some(b) = p.stop {
                return b.press().is_ok();
            }
        }
        false
    }

    /// Put `text` (and optional `images`) in the composer and submit it.
    ///
    /// Returns `Ok(false)` if `cancel` fired BEFORE `send.press()` was clicked (cleaning any draft
    /// text from the composer so Gemini never receives it), or `Ok(true)` once `send.press()`
    /// succeeded (invoking `on_submitted` immediately at the hardware click boundary).
    pub fn type_and_send_cancellable(
        &self,
        text: &str,
        images: &[PathBuf],
        cancel: &AtomicBool,
        on_submitted: &mut dyn FnMut(),
    ) -> Result<bool> {
        if cancel.load(Ordering::Acquire) {
            return Ok(false);
        }
        let focus = app::FocusPreserver::capture_guarded();
        // Allow up to 600ms for SwiftUI to unmount `stop_button` after switching from another active session.
        let pane = wait_for(
            Duration::from_millis(600),
            Duration::from_millis(80),
            || {
                if cancel.load(Ordering::Acquire) {
                    return self.pane().ok();
                }
                self.pane()
                    .ok()
                    .filter(|p| p.stop.is_none() && p.input.is_some())
            },
        )
        .or_else(|| self.pane().ok())
        .ok_or_else(|| anyhow!("找不到 Gemini 主窗口"))?;
        if cancel.load(Ordering::Acquire) {
            return Ok(false);
        }
        let input = pane
            .input
            .ok_or_else(|| anyhow!("找不到 Gemini 的输入框"))?;
        if pane.stop.is_some() {
            bail!("Gemini 正在回答当前会话的上一条消息，无法发送");
        }
        if !images.is_empty() {
            self.paste_images(&input, images, Some(cancel));
            if cancel.load(Ordering::Acquire) {
                let _ = input.set_str("AXValue", "");
                return Ok(false);
            }
        }
        // Avoid setting `AXFocused = true` for plain-text background sends so AppKit/IME never
        // nudges foreground focus or triggers `OmnichatWindow.makeKeyAndOrderFront`; fall back to
        // `AXFocused` only if direct `AXValue` assignment genuinely failed.
        if input.set_str("AXValue", text).is_err() {
            let _ = input.set_bool("AXFocused", true);
            focus.restore_settled(Duration::from_millis(75));
            input
                .set_str("AXValue", text)
                .map_err(|e| anyhow!("写入输入框失败（AX 错误 {e}）"))?;
        }
        if cancel.load(Ordering::Acquire) {
            let _ = input.set_str("AXValue", "");
            return Ok(false);
        }
        let want = norm(text);
        let matches_want = || -> Option<()> {
            let cur = input.str_attr("AXValue")?;
            composer_text_matches(&cur, &want).then_some(())
        };
        // Give SwiftUI's text binding up to 650ms to digest large DSH prompts before falling back to `AXFocused`.
        if wait_for(
            Duration::from_millis(650),
            Duration::from_millis(50),
            matches_want,
        )
        .is_none()
        {
            if cancel.load(Ordering::Acquire) {
                let _ = input.set_str("AXValue", "");
                return Ok(false);
            }
            let _ = input.set_bool("AXFocused", true);
            focus.restore_settled(Duration::from_millis(75));
            let _ = input.set_str("AXValue", text);
            wait_for(Duration::from_secs(3), Duration::from_millis(60), || {
                if cancel.load(Ordering::Acquire) {
                    return Some(());
                }
                focus.restore_if_stolen();
                matches_want()
            })
            .ok_or_else(|| anyhow!("输入框内容没有更新"))?;
        }
        if cancel.load(Ordering::Acquire) {
            let _ = input.set_str("AXValue", "");
            return Ok(false);
        }
        let send_wait = if images.is_empty() {
            Duration::from_secs(4)
        } else {
            Duration::from_secs(15)
        };
        let mut cancelled_before_press = false;
        let send = wait_for(send_wait, Duration::from_millis(80), || {
            if cancel.load(Ordering::Acquire) {
                cancelled_before_press = true;
                return None;
            }
            self.pane()
                .ok()?
                .send
                .filter(|(_, enabled)| *enabled)
                .map(|(e, _)| e)
        });
        if cancelled_before_press || cancel.load(Ordering::Acquire) {
            let _ = input.set_str("AXValue", "");
            return Ok(false);
        }
        let send = send.ok_or_else(|| anyhow!("发送按钮不可用"))?;
        send.press()
            .map_err(|e| anyhow!("点击发送失败（AX 错误 {e}）"))?;
        focus.restore_if_stolen();
        on_submitted();

        // Accepted once the composer clears or the stop button appears.
        // If cancelled right after clicking Send, click `stop_button` as soon as it mounts.
        let post_start = Instant::now();
        loop {
            if let Ok(p) = self.pane() {
                if cancel.load(Ordering::Acquire) {
                    if let Some(stop_btn) = p.stop {
                        let _ = stop_btn.press();
                        return Ok(true);
                    }
                    if p.input_value.trim().is_empty()
                        && post_start.elapsed() >= Duration::from_millis(900)
                    {
                        return Ok(true);
                    }
                } else if p.stop.is_some() || p.input_value.trim().is_empty() {
                    return Ok(true);
                }
            }
            if post_start.elapsed() >= Duration::from_secs(8) {
                bail!("消息似乎没有发出去（输入框没有清空）");
            }
            sleep_ms(90);
        }
    }

    /// Start a new task-mode chat with `text`, supporting pre-send cancellation and
    /// immediate active-pane stop + sidebar `chat_id` harvesting when cancelled right after Send.
    pub fn new_task_cancellable(
        &self,
        text: &str,
        images: &[PathBuf],
        model: Option<&str>,
        cancel: &AtomicBool,
        on_submitted: &mut dyn FnMut(),
    ) -> Result<SendTurnOutcome> {
        if cancel.load(Ordering::Acquire) {
            return Ok(SendTurnOutcome {
                submitted: false,
                chat_id: None,
                stopped: true,
            });
        }
        let before: HashSet<String> = self
            .sidebar_fresh()
            .into_iter()
            .map(|e| e.chat_id)
            .collect();
        self.press_new_chat()?;
        self.invalidate_sidebar_cache();
        if cancel.load(Ordering::Acquire) {
            return Ok(SendTurnOutcome {
                submitted: false,
                chat_id: None,
                stopped: true,
            });
        }
        self.ensure_task_mode()?;
        if cancel.load(Ordering::Acquire) {
            return Ok(SendTurnOutcome {
                submitted: false,
                chat_id: None,
                stopped: true,
            });
        }
        if let Some(m) = model {
            self.select_model(m)?;
        }
        if cancel.load(Ordering::Acquire) {
            return Ok(SendTurnOutcome {
                submitted: false,
                chat_id: None,
                stopped: true,
            });
        }
        let submitted = self.type_and_send_cancellable(text, images, cancel, on_submitted)?;
        if !submitted {
            return Ok(SendTurnOutcome {
                submitted: false,
                chat_id: None,
                stopped: true,
            });
        }

        let find_new_chat_id = || -> Option<String> {
            let entries = self.sidebar_fresh();
            entries
                .iter()
                .find(|e| e.selected && !before.contains(&e.chat_id))
                .or_else(|| entries.iter().find(|e| !before.contains(&e.chat_id)))
                .map(|e| e.chat_id.clone())
        };

        let wait_start = Instant::now();
        loop {
            if cancel.load(Ordering::Acquire) {
                // Stop generation immediately on the active pane without waiting for sidebar sync.
                let mut pane_stopped = self.stop_current_pane();
                let harvest_start = Instant::now();
                while harvest_start.elapsed() < Duration::from_millis(3500) {
                    if !pane_stopped {
                        pane_stopped = self.stop_current_pane();
                    }
                    if let Some(cid) = find_new_chat_id() {
                        let _ = self.stop(&cid);
                        return Ok(SendTurnOutcome {
                            submitted: true,
                            chat_id: Some(cid),
                            stopped: true,
                        });
                    }
                    sleep_ms(160);
                }
                let _ = self.stop_current_pane();
                return Ok(SendTurnOutcome {
                    submitted: true,
                    chat_id: find_new_chat_id(),
                    stopped: true,
                });
            }

            if let Some(cid) = find_new_chat_id() {
                if cancel.load(Ordering::Acquire) {
                    let _ = self.stop(&cid);
                    return Ok(SendTurnOutcome {
                        submitted: true,
                        chat_id: Some(cid),
                        stopped: true,
                    });
                }
                return Ok(SendTurnOutcome {
                    submitted: true,
                    chat_id: Some(cid),
                    stopped: false,
                });
            }

            if wait_start.elapsed() >= Duration::from_secs(20) {
                bail!("消息已发送，但没有在 Gemini 侧栏里找到新对话");
            }
            sleep_ms(200);
        }
    }

    /// Show `chat_id` in the main window.
    pub fn open_chat(&self, chat_id: &str) -> Result<()> {
        let focus = app::FocusPreserver::capture_guarded();
        if self.selected_chat().as_deref() == Some(chat_id) {
            return Ok(());
        }
        // Clicking the sidebar row via pure AX is fastest and never triggers URL-handler
        // `OmnichatWindow.makeKeyAndOrderFront` mouse-screen relocation.
        let mut switched = false;
        if let Some((_, _, full)) = self.sidebar_outline_tree() {
            let id = format!("{}{}", ids::SIDEBAR_ROW_PREFIX, chat_id);
            if let Some(btn) = full.by_id(&id) {
                if btn.el.press().is_ok() {
                    switched = wait_for(
                        Duration::from_millis(260),
                        Duration::from_millis(45),
                        || (self.selected_chat_fresh().as_deref() == Some(chat_id)).then_some(()),
                    )
                    .is_some();
                }
                if !switched {
                    let _ = btn.el.perform("AXScrollToVisible");
                    let mut cur = btn.el.parent();
                    for _ in 0..6 {
                        let Some(p) = cur else { break };
                        let role = p.str_attr("AXRole").unwrap_or_default();
                        if role == "AXRow" || role == "AXCell" {
                            let _ = p.perform("AXScrollToVisible");
                            let _ = p.set_bool("AXSelected", true);
                            let _ = p.press();
                            break;
                        }
                        if role == "AXOutline" || role == "AXWindow" {
                            break;
                        }
                        cur = p.parent();
                    }
                    let _ = btn.el.press();
                    switched = wait_for(
                        Duration::from_millis(320),
                        Duration::from_millis(50),
                        || (self.selected_chat_fresh().as_deref() == Some(chat_id)).then_some(()),
                    )
                    .is_some();
                }
            }
        }
        if !switched {
            app::open_url_background(&format!("googlegemini://conversation/{chat_id}"))
                .map_err(|e| anyhow!(e))?;
        }
        focus.restore_if_stolen();
        if !switched {
            wait_for(Duration::from_secs(8), Duration::from_millis(120), || {
                focus.restore_if_stolen();
                (self.selected_chat_fresh().as_deref() == Some(chat_id)).then_some(())
            })
            .ok_or_else(|| anyhow!("无法在 Gemini 中打开对话 {chat_id}"))?;
        }
        self.invalidate_sidebar_cache();
        // Let the transcript render.
        sleep_ms(250);
        Ok(())
    }

    pub fn send_in_chat_cancellable(
        &self,
        chat_id: &str,
        text: &str,
        images: &[PathBuf],
        model: Option<&str>,
        cancel: &AtomicBool,
        on_submitted: &mut dyn FnMut(),
    ) -> Result<SendTurnOutcome> {
        if cancel.load(Ordering::Acquire) {
            return Ok(SendTurnOutcome {
                submitted: false,
                chat_id: Some(chat_id.to_string()),
                stopped: true,
            });
        }
        self.open_chat(chat_id)?;
        if cancel.load(Ordering::Acquire) {
            return Ok(SendTurnOutcome {
                submitted: false,
                chat_id: Some(chat_id.to_string()),
                stopped: true,
            });
        }
        if let Some(m) = model {
            if self.current_model().as_deref() != Some(m) {
                // Model switching inside an existing chat is best effort.
                let _ = self.select_model(m);
            }
        }
        if cancel.load(Ordering::Acquire) {
            return Ok(SendTurnOutcome {
                submitted: false,
                chat_id: Some(chat_id.to_string()),
                stopped: true,
            });
        }
        let submitted = self.type_and_send_cancellable(text, images, cancel, on_submitted)?;
        if !submitted {
            return Ok(SendTurnOutcome {
                submitted: false,
                chat_id: Some(chat_id.to_string()),
                stopped: true,
            });
        }
        if cancel.load(Ordering::Acquire) {
            let _ = self.stop(chat_id);
            return Ok(SendTurnOutcome {
                submitted: true,
                chat_id: Some(chat_id.to_string()),
                stopped: true,
            });
        }
        Ok(SendTurnOutcome {
            submitted: true,
            chat_id: Some(chat_id.to_string()),
            stopped: false,
        })
    }

    pub fn stop(&self, chat_id: &str) -> Result<()> {
        let _focus = app::FocusPreserver::capture_guarded();
        self.open_chat(chat_id)?;
        let pane = self.pane()?;
        match pane.stop {
            Some(b) => b
                .press()
                .map_err(|e| anyhow!("点击停止失败（AX 错误 {e}）")),
            None => Ok(()),
        }
    }

    /// Press a button on the confirmation card whose key matches `card_key` (or the only card).
    pub fn press_card(&self, chat_id: &str, card_key: &str, button_id: &str) -> Result<()> {
        let _focus = app::FocusPreserver::capture_guarded();
        self.open_chat(chat_id)?;
        let sel = self.sel()?;
        let pane = self.pane()?;
        // The card lives in the last assistant row; the final row is usually the disclaimer.
        let trees = self.transcript_trees_from(&pane, 3);
        for t in trees.iter().rev() {
            let groups = t.all(&|n| n.role == "AXGroup");
            for g in groups {
                let has_btn = g.find(&|n| n.id == button_id).is_some();
                if !has_btn {
                    continue;
                }
                if let Some(card) = ui::parse_card(sel, g) {
                    if card_key.is_empty() || card.key() == card_key {
                        let b = g.by_id(button_id).unwrap();
                        return b
                            .el
                            .press()
                            .map_err(|e| anyhow!("点击确认卡按钮失败（AX 错误 {e}）"));
                    }
                }
            }
        }
        bail!("确认卡已经不存在（可能已被处理或已超时）")
    }

    pub fn delete_chat(&self, chat_id: &str, vdisp: Option<&VirtualDisplayHandle>) -> Result<()> {
        let focus = app::FocusPreserver::capture_guarded();
        let sel = self.sel()?;
        let app_el = self.app_el()?.clone();
        let (w, outline_el, full) = self
            .sidebar_outline_tree()
            .ok_or_else(|| anyhow!("找不到 Gemini 侧栏"))?;
        let id = format!("{}{}", ids::SIDEBAR_ROW_PREFIX, chat_id);
        let btn = full
            .by_id(&id)
            .ok_or_else(|| anyhow!("侧栏里找不到这个对话（可能已删除）"))?
            .el
            .clone();

        // Collect the full ancestor chain from `btn` up through intermediate SwiftUI hosting views
        // (`AXGroup`, `AXCell`) to `AXRow`, plus any sibling `AXMenuButton` / `AXShowMenu` target
        // inside `AXRow`, so pure-AX `AXShowMenu` succeeds without WindowServer HID clicks.
        let mut chain: Vec<El> = vec![btn.clone()];
        let mut row_el: Option<El> = None;
        {
            let mut cur = btn.parent();
            for _ in 0..6 {
                let Some(p) = cur else { break };
                let role = p.str_attr("AXRole").unwrap_or_default();
                if role == "AXOutline" || role == "AXWindow" || role == "AXScrollArea" {
                    break;
                }
                if role == "AXRow" {
                    row_el = Some(p.clone());
                    chain.push(p);
                    break;
                }
                chain.push(p.clone());
                cur = p.parent();
            }
        }
        if let Some(ref row) = row_el {
            let _ = row.perform("AXScrollToVisible");
            let mut row_budget = 60;
            let row_tree = row.tree(4, &mut row_budget, &|_| false);
            for extra in row_tree.all(&|n| {
                n.id != id
                    && (n.role == "AXMenuButton" || (n.role == "AXButton" && !n.id.is_empty()))
            }) {
                chain.push(extra.el.clone());
            }
        }
        let _ = btn.perform("AXScrollToVisible");

        let is_delete_title = |title: &str| -> bool {
            let clean = title
                .trim()
                .trim_end_matches('…')
                .trim_end_matches("...")
                .trim();
            let want = sel
                .menu_delete
                .trim()
                .trim_end_matches('…')
                .trim_end_matches("...")
                .trim();
            !clean.is_empty()
                && (clean == want || clean.eq_ignore_ascii_case("delete") || clean == "删除")
        };

        let find_delete_menu_item = || -> Option<El> {
            // 1. Direct subtree of the button or its enclosing ancestors/AXRow.
            for target in &chain {
                let mut budget = 60;
                let t = target.tree(3, &mut budget, &|_| false);
                if let Some(m) = t.find(&|n| n.role == "AXMenuItem" && is_delete_title(&n.title)) {
                    return Some(m.el.clone());
                }
            }
            // 2. Context AXMenu attached to outline, main window, or top-level AXApplication.
            for root in [&outline_el, &w, &app_el] {
                for child in root.children() {
                    let role = child.str_attr("AXRole").unwrap_or_default();
                    if role == "AXMenu" {
                        let mut b = 80;
                        let mt = child.tree(3, &mut b, &|_| false);
                        if let Some(m) =
                            mt.find(&|n| n.role == "AXMenuItem" && is_delete_title(&n.title))
                        {
                            return Some(m.el.clone());
                        }
                    }
                }
            }
            // 3. Floating/popover AXWindow owned by the application (SwiftUI menu window).
            for win in app_el.windows() {
                let subrole = win.str_attr("AXSubrole").unwrap_or_default();
                if subrole == "AXStandardWindow" {
                    continue;
                }
                let mut b = 80;
                let wt = win.tree(4, &mut b, &|_| false);
                if let Some(m) = wt.find(&|n| n.role == "AXMenuItem" && is_delete_title(&n.title)) {
                    return Some(m.el.clone());
                }
            }
            None
        };

        let trigger_ax_menu = |el: &El| {
            // AXShowMenu blocks until the menu closes; a short timeout lets us reach the menu.
            el.set_timeout(0.28);
            let _ = el.perform("AXShowMenu");
            el.set_timeout(1.5);
        };

        let menu_guard = app::begin_menu_interaction();
        let mut used_hid_click = false;

        // Strategy A: Pure-AX `AXShowMenu` on elements in `chain` that explicitly advertise `AXShowMenu`.
        let mut item: Option<El> = None;
        let mut tried_indices = Vec::new();
        for (idx, cand) in chain.iter().enumerate() {
            if cand.actions().iter().any(|a| a == "AXShowMenu") {
                tried_indices.push(idx);
                trigger_ax_menu(cand);
                item = wait_for(
                    Duration::from_millis(320),
                    Duration::from_millis(50),
                    &find_delete_menu_item,
                );
                if item.is_some() {
                    break;
                }
            }
        }

        // Strategy B: Pure-AX `AXShowMenu` on remaining chain elements (`btn`, `AXCell`, `AXRow`).
        if item.is_none() {
            for (idx, cand) in chain.iter().enumerate() {
                if tried_indices.contains(&idx) {
                    continue;
                }
                trigger_ax_menu(cand);
                item = wait_for(
                    Duration::from_millis(320),
                    Duration::from_millis(50),
                    &find_delete_menu_item,
                );
                if item.is_some() {
                    break;
                }
            }
        }

        // Strategy C: Targeted `CGEventPostToPid` right-click first (bypasses WindowServer HID
        // activation), falling back to virtual-display HID right-click only if AppKit's context
        // menu requires global WindowServer hit-testing. Hold `menu_guard` until `"Delete"` is
        // pressed so AppKit doesn't dismiss the popup menu mid-click, then restore user focus immediately.
        if item.is_none() {
            let pos_sz = btn
                .point_attr("AXPosition")
                .zip(btn.size_attr("AXSize"))
                .or_else(|| {
                    row_el
                        .as_ref()
                        .and_then(|r| r.point_attr("AXPosition").zip(r.size_attr("AXSize")))
                });
            if let Some(((x, y), (w_px, h_px))) = pos_sz {
                let cx = x + (w_px / 2.0).max(4.0);
                let cy = y + (h_px / 2.0).max(4.0);
                if let Some(gpid) = self.pid.or_else(app::pid) {
                    if let Err(e) = super::skylight::post_mouse_click_to_pid(gpid, cx, cy, true) {
                        log::debug!("targeted PID right-click fallback failed: {e}");
                    } else {
                        item = wait_for(
                            Duration::from_millis(380),
                            Duration::from_millis(50),
                            &find_delete_menu_item,
                        );
                    }
                }
                if item.is_none() {
                    if let Some(vd) = vdisp.filter(|v| v.is_active()) {
                        if let Err(e) = vd.right_click_global(cx, cy) {
                            log::debug!("virtual display right-click fallback failed: {e}");
                        } else {
                            used_hid_click = true;
                            item = wait_for(
                                Duration::from_millis(1000),
                                Duration::from_millis(60),
                                &find_delete_menu_item,
                            );
                        }
                    }
                }
            }
        }

        let Some(item) = item else {
            // Best-effort close any stray menu so it doesn't linger in Gemini.
            for root in [&btn, &outline_el, &w, &app_el] {
                for child in root.children() {
                    if child.str_attr("AXRole").as_deref() == Some("AXMenu") {
                        let _ = child.perform("AXCancel");
                    }
                }
            }
            drop(menu_guard);
            if used_hid_click {
                focus.restore_settled(Duration::from_millis(80));
            } else {
                focus.restore_if_stolen();
            }
            bail!("没有出现对话的右键菜单");
        };
        let press_res = item
            .press()
            .map_err(|e| anyhow!("点击“删除”失败（AX 错误 {e}）"));
        drop(menu_guard);
        if used_hid_click {
            focus.restore_settled(Duration::from_millis(80));
        } else {
            focus.restore_if_stolen();
        }
        press_res?;

        let confirm = wait_for(Duration::from_secs(3), Duration::from_millis(100), || {
            // Check AXSheet attached to main window first.
            if let Some(w) = self.main_window() {
                let mut budget = 400;
                let t = w.tree(8, &mut budget, &|n| {
                    n.role == "AXRow" || n.role == "AXOutline" || n.role == "AXScrollArea"
                });
                if let Some(sheet) = t.find(&|n| n.role == "AXSheet") {
                    if let Some(b) = sheet.by_id(ids::SHEET_CONFIRM).or_else(|| {
                        sheet.find(&|n| n.role == "AXButton" && is_delete_title(&n.title))
                    }) {
                        return Some(b.el.clone());
                    }
                }
            }
            // Fallback: modal AXDialog / AXSystemDialog window owned by the app.
            for win in app_el.windows() {
                let subrole = win.str_attr("AXSubrole").unwrap_or_default();
                if subrole == "AXStandardWindow" {
                    continue;
                }
                let mut budget = 200;
                let wt = win.tree(6, &mut budget, &|_| false);
                if let Some(b) = wt
                    .by_id(ids::SHEET_CONFIRM)
                    .or_else(|| wt.find(&|n| n.role == "AXButton" && is_delete_title(&n.title)))
                {
                    return Some(b.el.clone());
                }
            }
            None
        })
        .ok_or_else(|| anyhow!("没有出现删除确认框"))?;
        confirm
            .press()
            .map_err(|e| anyhow!("确认删除失败（AX 错误 {e}）"))?;
        self.invalidate_sidebar_cache();
        focus.restore_if_stolen();
        wait_for(Duration::from_secs(4), Duration::from_millis(150), || {
            (!self.sidebar_fresh().iter().any(|e| e.chat_id == chat_id)).then_some(())
        })
        .ok_or_else(|| anyhow!("删除后对话仍在侧栏中"))
    }

    /// Read-only inspection of the last assistant rows in `pane` to detect any pending confirmation card.
    pub fn active_card_from(&self, pane: &ChatPane) -> Option<ui::Card> {
        let _ = self.sel.as_ref()?;
        let rows = self.transcript_from(pane, 3).ok()?;
        rows.into_iter().rev().find_map(|r| match r {
            Row::Assistant(a) => a.card,
            Row::User(_) | Row::UsageLimit => None,
        })
    }

    /// True when `pane` or the end of its transcript shows Gemini's usage-limit banner.
    pub fn usage_limit_shown(&self, pane: &ChatPane) -> bool {
        pane.quota_exhausted
            || self
                .transcript_from(pane, 3)
                .is_ok_and(|rows| rows.iter().any(|r| matches!(r, Row::UsageLimit)))
    }

    fn find_settings_menu_item(&self) -> Option<El> {
        let app = self.app_el.as_ref()?;
        let bar = app.el_attr("AXMenuBar")?;
        let want_title = self
            .sel
            .as_ref()
            .map(|s| s.menu_settings.as_str())
            .unwrap_or("Settings…");
        let mut by_title = None;
        for top in bar.children() {
            for menu in top.children() {
                for item in menu.children() {
                    let cmd = item.str_attr("AXMenuItemCmdChar").unwrap_or_default();
                    let mods = item
                        .num_attr("AXMenuItemCmdModifiers")
                        .map(|n| n as i64)
                        .unwrap_or(-1);
                    if cmd == "," && mods == 0 {
                        return Some(item);
                    }
                    if by_title.is_none() {
                        let t = item.str_attr("AXTitle").unwrap_or_default();
                        if t == want_title
                            || matches!(
                                t.as_str(),
                                "Settings…" | "Settings..." | "设置…" | "设置..."
                            )
                        {
                            by_title = Some(item);
                        }
                    }
                }
            }
        }
        by_title
    }

    pub fn settings_window(&self) -> Option<El> {
        let app = self.app_el.as_ref()?;
        for w in app.windows() {
            let n = w.node();
            if n.subrole != "AXStandardWindow" {
                continue;
            }
            if self.is_settings_win_node(&n) {
                return Some(w);
            }
            let t = n.title.trim();
            if !t.starts_with("Gemini") {
                let mut budget = 140;
                let shallow = w.tree(6, &mut budget, &|_| false);
                if shallow
                    .find(&|sn| {
                        sn.id == ids::SETTINGS_SIDEBAR_LIST
                            || sn.id == ids::SETTINGS_SEARCH_FIELD
                            || sn.id == ids::USAGE_LIMITS_NAV
                    })
                    .is_some()
                {
                    return Some(w);
                }
            }
        }
        None
    }

    pub fn close_settings_window(&self) {
        let _focus = app::FocusPreserver::capture_guarded();
        if let Some(sw) = self.settings_window() {
            if let Some(close_btn) = sw.el_attr("AXCloseButton") {
                let _ = close_btn.press();
            }
        }
    }

    /// Silently read 5-hour & weekly quota pools + remaining credits from Gemini's `SettingsWindow`.
    /// When `park_offscreen` is true, `SettingsWindow` is kept persistently parked on the virtual
    /// display on the `Usage limits` view so subsequent refreshes only invoke pure-AX `AXPress` on
    /// the `Reload` button — zero window opens, zero clicks, and zero focus steals.
    pub fn read_usage_limits(
        &self,
        vdisp: Option<&VirtualDisplayHandle>,
        park_offscreen: bool,
    ) -> Result<QuotaDetails> {
        let focus = app::FocusPreserver::capture(park_offscreen);
        let sel = self.sel()?;
        let already_open = self.settings_window().is_some();

        if !already_open {
            let mut triggered = false;
            if let Ok(p) = self.pane() {
                if let Some(btn) = p.usage_settings_btn {
                    triggered = btn.press().is_ok();
                    focus.restore_if_stolen();
                }
            }
            if triggered {
                let appeared = wait_for(
                    Duration::from_millis(450),
                    Duration::from_millis(10),
                    || {
                        let win = self.settings_window()?;
                        if park_offscreen {
                            app::park_auxiliary_window(&win, vdisp);
                            focus.restore_if_stolen();
                        }
                        Some(win)
                    },
                );
                if appeared.is_none() {
                    triggered = false;
                }
            }
            if !triggered {
                let item = self
                    .find_settings_menu_item()
                    .ok_or_else(|| anyhow!("找不到 Gemini 的“设置…”菜单项"))?;
                item.press()
                    .map_err(|e| anyhow!("打开 Gemini 设置窗口失败（AX 错误 {e}）"))?;
                focus.restore_if_stolen();
            }
        }

        let sw = wait_for(
            Duration::from_millis(2800),
            Duration::from_millis(10),
            || {
                let win = self.settings_window()?;
                if park_offscreen {
                    app::park_auxiliary_window(&win, vdisp);
                    focus.restore_if_stolen();
                }
                Some(win)
            },
        )
        .ok_or_else(|| anyhow!("Gemini 设置窗口未出现"))?;

        if !already_open && park_offscreen {
            focus.restore_settled(Duration::from_millis(80));
        }

        let is_usage_win_title = |raw_title: &str, target_label: &str| -> bool {
            let t = raw_title.trim();
            !t.is_empty()
                && (t.eq_ignore_ascii_case(target_label)
                    || t.eq_ignore_ascii_case("usage limits")
                    || matches!(t, "用量限额" | "用量限制"))
        };

        let result = (|| -> Result<QuotaDetails> {
            let mut budget = 1400;
            let initial_tree = sw.tree(24, &mut budget, &|_| false);
            let target_label = sel.settings_usage_limits.as_str();
            if !is_usage_win_title(&initial_tree.node.title, target_label)
                && !ui::is_usage_limits_view_loaded(sel, &initial_tree)
            {
                let nav_node = initial_tree.by_id(ids::USAGE_LIMITS_NAV).or_else(|| {
                    initial_tree.find(&|n| {
                        n.id == ids::USAGE_LIMITS_NAV
                            || n.title.trim() == target_label
                            || n.desc.trim() == target_label
                            || n.value.trim() == target_label
                            || n.title.trim().eq_ignore_ascii_case("usage limits")
                            || n.value.trim().eq_ignore_ascii_case("usage limits")
                            || n.value.trim() == "用量限额"
                    })
                });

                if let Some(nav) = nav_node {
                    let _ = nav.el.set_bool("AXSelected", true);
                    let _ = nav.el.press();
                    let mut cur = nav.el.parent();
                    let mut row_el = None;
                    for _ in 0..5 {
                        let Some(p) = cur else { break };
                        let role = p.str_attr("AXRole").unwrap_or_default();
                        if role == "AXButton" {
                            let _ = p.press();
                        } else if role == "AXRow" || role == "AXCell" {
                            let _ = p.set_bool("AXSelected", true);
                            let _ = p.press();
                            if row_el.is_none() {
                                row_el = Some(p.clone());
                            }
                        }
                        cur = p.parent();
                    }

                    // Check both `SettingsWindow` navigationTitle (`AXTitle` flips to `"Usage limits"` /
                    // `"用量限额"` immediately upon tab switch even while the quota RPC is still loading)
                    // and detail view contents before ever resorting to a virtual-display mouse click.
                    let switched = wait_for(
                        Duration::from_millis(950),
                        Duration::from_millis(60),
                        || {
                            let mut b = 1400;
                            let t = sw.tree(24, &mut b, &|_| false);
                            (is_usage_win_title(&t.node.title, target_label)
                                || ui::is_usage_limits_view_loaded(sel, &t))
                            .then_some(())
                        },
                    )
                    .is_some();

                    if !switched && park_offscreen {
                        let anchor = row_el.as_ref().unwrap_or(&nav.el);
                        if let Some(((x, y), (w_px, h_px))) = anchor
                            .point_attr("AXPosition")
                            .zip(anchor.size_attr("AXSize"))
                        {
                            let cx = x + (w_px / 2.0).max(6.0);
                            let cy = y + (h_px / 2.0).max(6.0);
                            let mut pid_switched = false;
                            if self
                                .pid
                                .or_else(app::pid)
                                .map(|gpid| {
                                    super::skylight::post_mouse_click_to_pid(gpid, cx, cy, false)
                                        .is_ok()
                                })
                                .unwrap_or(false)
                            {
                                pid_switched = wait_for(
                                    Duration::from_millis(450),
                                    Duration::from_millis(60),
                                    || {
                                        let mut b = 1400;
                                        let t = sw.tree(24, &mut b, &|_| false);
                                        (is_usage_win_title(&t.node.title, target_label)
                                            || ui::is_usage_limits_view_loaded(sel, &t))
                                        .then_some(())
                                    },
                                )
                                .is_some();
                                focus.restore_if_stolen();
                            }
                            if !pid_switched {
                                if let Some(vd) = vdisp.filter(|v| v.is_active()) {
                                    let _ = vd.left_click_global(cx, cy);
                                    focus.restore_settled(Duration::from_millis(90));
                                }
                            }
                        }
                    }
                }
            }

            let mut snapshot = wait_for(
                Duration::from_millis(3600),
                Duration::from_millis(120),
                || {
                    if park_offscreen {
                        app::park_auxiliary_window(&sw, vdisp);
                    }
                    let mut b = 1500;
                    let t = sw.tree(24, &mut b, &|_| false);
                    let q = ui::parse_usage_limits(sel, &t);
                    (!q.pools.is_empty() || q.credits_remaining.is_some() || q.error.is_some())
                        .then_some((t, q))
                },
            );

            // When reusing the persistently parked SettingsWindow (or if cached RPC data is minutes old),
            // press the pure-AX `Reload` button so figures refresh without closing/reopening the window.
            if let Some((ref tree, ref q)) = snapshot {
                let is_just_now =
                    q.source_updated_text.as_deref() == Some(sel.usage_updated_just_now.as_str());
                let should_reload = (already_open && !is_just_now)
                    || q.source_updated_text
                        .as_deref()
                        .map(|s| sel.usage_updated_min_ago.is_match(s))
                        .unwrap_or(false);
                if should_reload {
                    if let Some(reload_btn) = tree.find(&|n| {
                        n.role == "AXButton"
                            && (n.help == sel.usage_reload
                                || n.desc == sel.usage_reload
                                || n.title == sel.usage_reload)
                    }) {
                        if reload_btn.el.press().is_ok() {
                            if let Some(fresh) = wait_for(
                                Duration::from_millis(1400),
                                Duration::from_millis(110),
                                || {
                                    let mut b = 1500;
                                    let t = sw.tree(24, &mut b, &|_| false);
                                    let fq = ui::parse_usage_limits(sel, &t);
                                    let just_now = fq.source_updated_text.as_deref()
                                        == Some(sel.usage_updated_just_now.as_str());
                                    (just_now && !fq.pools.is_empty()).then_some((t, fq))
                                },
                            ) {
                                snapshot = Some(fresh);
                            }
                        }
                    }
                }
            }

            match snapshot {
                Some((_, q)) => Ok(q),
                None => bail!("未能从 Gemini 用量限额页面读取到额度数据"),
            }
        })();

        if park_offscreen && result.is_ok() {
            // Keep SettingsWindow parked on the virtual display so future quota slices never
            // re-trigger Gemini's window-open foreground activation.
            app::park_auxiliary_window(&sw, vdisp);
            focus.restore_if_stolen();
        } else if !already_open || result.is_err() {
            self.close_settings_window();
        }
        result
    }
}

impl Default for Driver {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn composer_text_matches_tolerates_minor_normalization_on_large_dsh_prompts() {
        let header = "[DSH sid=session-123 turn=abc] ";
        let body = "x".repeat(5000);
        let full = format!("{header}{body}");
        let want = norm(&full);

        // Exact match passes.
        assert!(composer_text_matches(&full, &want));

        // Large prompt with 12 control/whitespace chars stripped by NSTextView still passes
        // without triggering unnecessary `AXFocused = true` fallback.
        let slightly_shorter = format!("{header}{}", "x".repeat(4988));
        assert!(composer_text_matches(&slightly_shorter, &want));

        // Different prompt with wrong prefix or stale draft is rejected.
        let wrong_prefix = format!("[DSH sid=other turn=999] {}", "x".repeat(5000));
        assert!(!composer_text_matches(&wrong_prefix, &want));

        // Empty or truncated draft is rejected.
        assert!(!composer_text_matches("", &want));
        assert!(!composer_text_matches(&format!("{header}short"), &want));
    }
}
