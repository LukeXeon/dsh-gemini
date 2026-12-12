//! Operations on the Gemini UI. Everything here is synchronous and runs on the driver thread.

use std::cell::RefCell;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};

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

fn wait_for_cancellable<T>(
    timeout: Duration,
    step: Duration,
    cancel: &AtomicBool,
    mut f: impl FnMut() -> Option<T>,
) -> Option<Option<T>> {
    wait_for(timeout, step, || {
        if cancel.load(Ordering::Acquire) {
            return Some(None);
        }
        f().map(Some)
    })
}

fn norm(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn levenshtein_within(a: &str, b: &str, max_dist: usize) -> bool {
    strsim::levenshtein(a, b) <= max_dist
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
    if want_chars > 32 {
        let tol = (want_chars / 50).max(4);
        if cur_chars < want_chars.saturating_sub(tol) {
            return false;
        }
        let prefix: String = want_norm.chars().take(24).collect();
        cur_norm.starts_with(&prefix)
    } else {
        if want_chars < 6 {
            return false;
        }
        let short_tol = (want_chars / 10).clamp(1, 2);
        levenshtein_within(&cur_norm, want_norm, short_tol)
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

pub(super) fn should_restore_clipboard(
    wrote_clipboard: bool,
    user_modified_clipboard: bool,
    current_change_count: isize,
    expected_change_count: isize,
) -> bool {
    wrote_clipboard && !user_modified_clipboard && current_change_count == expected_change_count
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

    pub(super) fn is_settings_win_node(&self, n: &super::ax::Node) -> bool {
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

    pub(super) fn menu_items(&self) -> Vec<(String, El)> {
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

    pub(super) fn menu_item_titles(&self) -> Vec<String> {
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
        let mut budget = 1600;
        Some(w.tree(30, &mut budget, &|n| {
            n.role == "AXRow"
                || n.role == "AXOutline"
                || n.role == "AXTable"
                || n.id == ids::SHARED_SIDEBAR_LIST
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
    pub(super) fn sidebar_outline_tree(&self) -> Option<(El, El, Tree)> {
        let w = self.main_window()?;
        let mut budget = 1200;
        let shallow = w.tree(16, &mut budget, &|n| {
            n.role == "AXOutline"
                || n.id == ids::SHARED_SIDEBAR_LIST
                || n.role == "AXTable"
                || n.role == "AXRow"
        });
        let outline = shallow
            .find(&|n| n.role == "AXOutline" || n.id == ids::SHARED_SIDEBAR_LIST)?
            .el
            .clone();
        let mut full_budget = 6000;
        let full = outline.tree(10, &mut full_budget, &|n| ui::is_sidebar_row_id(&n.id));
        Some((w, outline, full))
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

    fn clear_composer_draft(&self, input: &El, clear_attachments: bool) {
        let _ = input.set_str("AXValue", "");
        if clear_attachments {
            self.clear_composer_attachments();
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
        let was_zero_state = pane.mode_task.is_some() && Self::pane_has_no_transcript_rows(&pane);
        let mut input = pane
            .input
            .ok_or_else(|| anyhow!("找不到 Gemini 的输入框"))?;
        if pane.stop.is_some() {
            bail!("Gemini 正在回答当前会话的上一条消息，无法发送");
        }
        if !images.is_empty() {
            if let Err(e) = self.paste_images(&input, images, Some(cancel)) {
                self.clear_composer_attachments();
                return Err(e);
            }
            if let Some(refreshed) = self.pane().ok().and_then(|p| p.input) {
                input = refreshed;
            }
            if cancel.load(Ordering::Acquire) {
                self.clear_composer_draft(&input, true);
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
            self.clear_composer_draft(&input, !images.is_empty());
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
                self.clear_composer_draft(&input, !images.is_empty());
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
            self.clear_composer_draft(&input, !images.is_empty());
            return Ok(false);
        }
        let send_wait = if images.is_empty() {
            Duration::from_secs(4)
        } else {
            Duration::from_secs(15)
        };
        let send = wait_for_cancellable(send_wait, Duration::from_millis(80), cancel, || {
            self.pane()
                .ok()?
                .send
                .filter(|(_, enabled)| *enabled)
                .map(|(e, _)| e)
        });
        if cancel.load(Ordering::Acquire) || matches!(send, Some(None)) {
            self.clear_composer_draft(&input, !images.is_empty());
            return Ok(false);
        }
        let send = send.flatten().ok_or_else(|| anyhow!("发送按钮不可用"))?;
        send.press()
            .map_err(|e| anyhow!("点击发送失败（AX 错误 {e}）"))?;
        focus.restore_if_stolen();

        let mut notified_submitted = false;
        let mut mark_submitted = || {
            if !notified_submitted {
                notified_submitted = true;
                on_submitted();
            }
        };

        let post_start = Instant::now();
        let mut retried_press = false;
        loop {
            if let Ok(p) = self.pane() {
                let accepted = ui::is_composer_submission_accepted(
                    p.input.is_some(),
                    &p.input_value,
                    p.stop.is_some(),
                    was_zero_state,
                    p.mode_task.is_some(),
                );
                if cancel.load(Ordering::Acquire) {
                    if let Some(stop_btn) = p.stop {
                        mark_submitted();
                        let _ = stop_btn.press();
                        return Ok(true);
                    }
                    if accepted && post_start.elapsed() >= Duration::from_millis(700) {
                        mark_submitted();
                        return Ok(true);
                    }
                    if p.input.is_some() && !p.input_value.trim().is_empty() {
                        let confirm_start = Instant::now();
                        while confirm_start.elapsed() < Duration::from_millis(650) {
                            sleep_ms(65);
                            if let Ok(cp) = self.pane() {
                                if let Some(stop_btn) = cp.stop {
                                    mark_submitted();
                                    let _ = stop_btn.press();
                                    return Ok(true);
                                }
                                let cp_accepted = ui::is_composer_submission_accepted(
                                    cp.input.is_some(),
                                    &cp.input_value,
                                    false,
                                    was_zero_state,
                                    cp.mode_task.is_some(),
                                );
                                if cp_accepted {
                                    mark_submitted();
                                    let _ = self.stop_current_pane();
                                    return Ok(true);
                                }
                            }
                        }
                        if let Some(ref inp) = self.pane().ok().and_then(|cp| cp.input).or(p.input)
                        {
                            self.clear_composer_draft(inp, !images.is_empty());
                        }
                        return Ok(false);
                    }
                } else if accepted {
                    mark_submitted();
                    return Ok(true);
                } else if !retried_press
                    && post_start.elapsed() >= Duration::from_millis(1600)
                    && p.input.is_some()
                {
                    retried_press = true;
                    self.dismiss_lingering_popups();
                    if let Some(ref inp) = p.input {
                        let _ = inp.set_bool("AXFocused", true);
                        focus.restore_settled(Duration::from_millis(60));
                        if !composer_text_matches(&p.input_value, &want) {
                            let _ = inp.set_str("AXValue", text);
                        }
                    }
                    if let Some((retry_send, true)) = self.pane().ok().and_then(|rp| rp.send) {
                        let _ = retry_send.press();
                        focus.restore_if_stolen();
                    }
                }
            }
            if post_start.elapsed() >= Duration::from_secs(8) {
                bail!("消息似乎没有发出去（输入框没有清空）");
            }
            sleep_ms(90);
        }
    }
}

impl Default for Driver {
    fn default() -> Self {
        Self::new()
    }
}

mod actions;
mod connector;
mod paste;
mod sidebar;
#[cfg(test)]
mod tests;
