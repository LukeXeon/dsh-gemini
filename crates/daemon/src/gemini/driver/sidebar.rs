use super::*;

pub(crate) fn is_valid_chat_id(chat_id: &str) -> bool {
    !chat_id.is_empty()
        && chat_id.chars().all(|c| {
            !c.is_whitespace()
                && !c.is_control()
                && !matches!(c, '/' | '\\' | '?' | '#' | '&' | '%' | ':')
        })
}

impl Driver {
    pub fn has_visible_sidebar(&self) -> bool {
        self.sidebar_outline_tree().is_some()
    }

    pub(super) fn find_sidebar_row_button<'a>(tree: &'a Tree, chat_id: &str) -> Option<&'a Tree> {
        let legacy_id = format!("{}{}", ids::SIDEBAR_ROW_PREFIX, chat_id);
        if let Some(b) = tree.by_id(&legacy_id) {
            return Some(b);
        }
        let shared_id = format!("{}{}", ids::SHARED_SIDEBAR_ROW_PREFIX, chat_id);
        tree.by_id(&shared_id)
    }

    /// Best-effort dismissal of any lingering context `AXMenu`, floating SwiftUI popup menu window,
    /// or leftover modal confirmation `AXSheet` so subsequent turns and clicks are never blocked.
    pub fn dismiss_lingering_popups(&self) {
        let Ok(app_el) = self.app_el() else {
            return;
        };
        let mut had_menu = false;
        if let Some(w) = self.main_window() {
            for child in w.children() {
                let role = child.str_attr("AXRole").unwrap_or_default();
                if role == "AXMenu" {
                    had_menu = true;
                    let _ = child.perform("AXCancel");
                } else if role == "AXSheet" {
                    let mut b = 240;
                    let st = child.tree(6, &mut b, &|_| false);
                    let cancel_btn = st.by_id(ids::SHEET_CANCEL).or_else(|| {
                        st.find(&|n| {
                            n.role == "AXButton"
                                && (n.subrole == "AXCancelButton"
                                    || self.sel.as_ref().is_some_and(|sel| {
                                        sel.alert_cancel_labels.iter().any(|lbl| {
                                            n.title.trim() == lbl || n.desc.trim() == lbl
                                        })
                                    }))
                        })
                    });
                    if let Some(btn) = cancel_btn {
                        let _ = btn.el.press();
                        sleep_ms(60);
                    } else {
                        let _ = child.perform("AXCancel");
                    }
                }
            }
        }
        for child in app_el.children() {
            if child.str_attr("AXRole").as_deref() == Some("AXMenu") {
                had_menu = true;
                let _ = child.perform("AXCancel");
            }
        }
        for win in app_el.windows() {
            let subrole = win.str_attr("AXSubrole").unwrap_or_default();
            if subrole == "AXStandardWindow" {
                continue;
            }
            let mut b = 120;
            let wt = win.tree(4, &mut b, &|_| false);
            if wt
                .find(&|n| n.role == "AXMenu" || n.role == "AXMenuItem")
                .is_some()
            {
                had_menu = true;
                let _ = win.perform("AXCancel");
                if let Some(m) = wt.find(&|n| n.role == "AXMenu") {
                    let _ = m.el.perform("AXCancel");
                }
            } else if let Some(cancel_btn) = wt.by_id(ids::SHEET_CANCEL).or_else(|| {
                wt.find(&|n| {
                    n.role == "AXButton"
                        && (n.subrole == "AXCancelButton"
                            || self.sel.as_ref().is_some_and(|sel| {
                                sel.alert_cancel_labels
                                    .iter()
                                    .any(|lbl| n.title.trim() == lbl || n.desc.trim() == lbl)
                            }))
                })
            }) {
                let _ = cancel_btn.el.press();
            }
        }
        if had_menu {
            if let Some(gpid) = self.pid.or_else(app::pid) {
                let _ = crate::gemini::skylight::post_escape_to_pid(gpid);
            }
            sleep_ms(40);
        }
    }

    /// Scroll the sidebar container back to the top so virtualized top conversation rows mount.
    pub fn scroll_sidebar_to_top(&self) {
        let Some((_, outline_el, full)) = self.sidebar_outline_tree() else {
            return;
        };
        let mut cur = Some(outline_el.clone());
        for _ in 0..5 {
            let Some(el) = cur else { break };
            if el.str_attr("AXRole").as_deref() == Some("AXScrollArea") {
                if let Some(sb) = el.el_attr("AXVerticalScrollBar").or_else(|| {
                    el.children().into_iter().find(|c| {
                        c.str_attr("AXRole").as_deref() == Some("AXScrollBar")
                            && c.str_attr("AXOrientation").as_deref()
                                != Some("AXHorizontalOrientation")
                    })
                }) {
                    if sb.num_attr("AXValue").unwrap_or(0.0) > 0.01 {
                        let _ = sb.set_num("AXValue", 0.0);
                        sleep_ms(60);
                    }
                }
                break;
            }
            cur = el.parent();
        }
        if let Some(sel) = self.sel.as_ref() {
            if let Some(hdr) = full.find(&|n| {
                sel.sidebar_chats_section_titles
                    .iter()
                    .any(|t| n.title.trim() == t || n.desc.trim() == t || n.value.trim() == t)
            }) {
                let _ = hdr.el.perform("AXScrollToVisible");
            } else if let Some(first_row) = full.kids.first() {
                let _ = first_row.el.perform("AXScrollToVisible");
            }
        }
        self.invalidate_sidebar_cache();
    }

    /// Automatically heal sidebar visibility, active task-state filter, collapsed "Chats" section,
    /// and scroll virtualization offset so newly created conversations always materialize in AX.
    pub fn ensure_sidebar_ready(&self) {
        let _focus = app::FocusPreserver::capture_guarded();
        let Some(sel) = self.sel.as_ref() else {
            return;
        };
        if self.sidebar_outline_tree().is_none() {
            let mut toggled = false;
            if let Some(w) = self.main_window() {
                let mut b = 700;
                let t = w.tree(10, &mut b, &|n| n.role == "AXTable" || n.role == "AXRow");
                if let Some(btn) = t.find(&|n| {
                    n.role == "AXButton"
                        && (sel.sidebar_toggle_labels.iter().any(|lbl| {
                            n.desc.trim() == lbl || n.title.trim() == lbl || n.help.trim() == lbl
                        }) || n.id.to_ascii_lowercase().contains("togglesidebar"))
                }) {
                    toggled = btn.el.press().is_ok();
                }
            }
            if !toggled {
                toggled = self.press_menu(&sel.menu_toggle_sidebar).is_ok();
            }
            if toggled {
                let _ = wait_for(
                    Duration::from_millis(1200),
                    Duration::from_millis(80),
                    || self.sidebar_outline_tree().map(|_| ()),
                );
                self.invalidate_sidebar_cache();
            }
        }

        let Some((w, outline_el, full)) = self.sidebar_outline_tree() else {
            return;
        };

        let filter_btn = full.find(&|n| {
            let is_filter_id = n.id == ids::SIDEBAR_TASK_FILTER_MENU
                || n.id.starts_with(ids::SHARED_SIDEBAR_FILTER_PREFIX);
            if let Some(caps) = sel.sidebar_task_filter_pattern.captures(&n.desc) {
                let cur = caps[1]
                    .trim()
                    .trim_matches(|c| c == '“' || c == '”' || c == '"');
                return !sel.sidebar_task_filter_all.iter().any(|a| a == cur);
            }
            if is_filter_id && !n.value.trim().is_empty() {
                let cur = n.value.trim();
                return !sel.sidebar_task_filter_all.iter().any(|a| a == cur);
            }
            false
        });
        if let Some(fb) = filter_btn {
            let _menu_guard = app::begin_menu_interaction();
            if fb.el.press().is_ok() {
                let all_item = wait_for(
                    Duration::from_millis(450),
                    Duration::from_millis(50),
                    || {
                        let app_el = self.app_el().ok()?;
                        for root in [&fb.el, &outline_el, &w, app_el] {
                            let mut b = 120;
                            let mt =
                                root.tree(4, &mut b, &|n| n.role == "AXTable" || n.role == "AXRow");
                            if let Some(mi) = mt.find(&|n| {
                                n.role == "AXMenuItem"
                                    && sel
                                        .sidebar_task_filter_all
                                        .iter()
                                        .any(|a| n.title.trim() == a || n.desc.trim() == a)
                            }) {
                                return Some(mi.el.clone());
                            }
                        }
                        for win in app_el.windows() {
                            if win.str_attr("AXSubrole").as_deref() == Some("AXStandardWindow") {
                                continue;
                            }
                            let mut b = 100;
                            let wt = win.tree(4, &mut b, &|_| false);
                            if let Some(mi) = wt.find(&|n| {
                                n.role == "AXMenuItem"
                                    && sel
                                        .sidebar_task_filter_all
                                        .iter()
                                        .any(|a| n.title.trim() == a || n.desc.trim() == a)
                            }) {
                                return Some(mi.el.clone());
                            }
                        }
                        None
                    },
                );
                if let Some(mi) = all_item {
                    let _ = mi.press();
                    sleep_ms(100);
                } else {
                    self.dismiss_lingering_popups();
                }
                self.invalidate_sidebar_cache();
            }
        }

        if let Some((_, _, refreshed)) = self.sidebar_outline_tree() {
            if let Some(collapsed_hdr) = refreshed.find(&|n| {
                let matches_title = sel.sidebar_chats_section_titles.iter().any(|t| {
                    n.title.trim() == t
                        || n.desc.trim() == t
                        || n.desc.starts_with(&format!("{t},"))
                        || n.desc.starts_with(&format!("{t}，"))
                });
                let is_collapsed = sel.sidebar_section_collapsed_values.iter().any(|cv| {
                    n.value.trim().eq_ignore_ascii_case(cv) || n.desc.ends_with(cv.as_str())
                });
                matches_title && is_collapsed
            }) {
                if collapsed_hdr.el.press().is_err() {
                    let _ = collapsed_hdr.el.perform("AXShowMenu");
                }
                sleep_ms(100);
                self.invalidate_sidebar_cache();
            }
        }

        self.scroll_sidebar_to_top();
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

    pub(super) fn selected_chat_fresh(&self) -> Option<String> {
        self.sidebar_fresh()
            .into_iter()
            .find(|e| e.selected)
            .map(|e| e.chat_id)
    }

    pub fn transcript_from(&self, pane: &ChatPane, n: usize) -> Result<Vec<Row>> {
        self.transcript_from_with_raw_count(pane, n)
            .map(|(rows, _)| rows)
    }

    /// Parse the last `n` `AXRow`s of `pane`'s transcript table and also return the total
    /// raw `AXRow` count in the table so callers can widen `n` until the target row or table head.
    pub fn transcript_from_with_raw_count(
        &self,
        pane: &ChatPane,
        n: usize,
    ) -> Result<(Vec<Row>, usize)> {
        let (trees, total_raw) = self.transcript_trees_from_with_count(pane, n);
        Ok((ui::parse_rows(self.sel()?, &trees), total_raw))
    }

    pub(super) fn transcript_trees_from(&self, pane: &ChatPane, n: usize) -> Vec<Tree> {
        self.transcript_trees_from_with_count(pane, n).0
    }

    pub(super) fn transcript_trees_from_with_count(
        &self,
        pane: &ChatPane,
        n: usize,
    ) -> (Vec<Tree>, usize) {
        let Some(table) = pane.transcript_table.as_ref() else {
            return (vec![], 0);
        };
        let rows: Vec<El> = table
            .children()
            .into_iter()
            .filter(|r| r.str_attr("AXRole").as_deref() == Some("AXRow"))
            .collect();
        let total_raw = rows.len();
        let start = total_raw.saturating_sub(n);
        let mut trees = Vec::new();
        for r in &rows[start..] {
            let mut budget = 2000;
            trees.push(r.tree(24, &mut budget, &|_| false));
        }
        (trees, total_raw)
    }

    pub(super) fn pane_has_no_transcript_rows(pane: &ChatPane) -> bool {
        pane.transcript_table
            .as_ref()
            .map(|tbl| {
                tbl.children()
                    .into_iter()
                    .all(|c| c.str_attr("AXRole").as_deref() != Some("AXRow"))
            })
            .unwrap_or(true)
    }

    pub fn press_new_chat(&self) -> Result<()> {
        let _focus = app::FocusPreserver::capture_guarded();
        self.dismiss_lingering_popups();
        let sel = self.sel()?;
        let prev_selected = self.selected_chat_fresh();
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
        // into an empty zero-state composer (`p.stop.is_none()`, `mode_task` & `input` mounted,
        // and zero transcript rows).
        let mut zero_pane = wait_for(Duration::from_secs(25), Duration::from_millis(120), || {
            let p = self.pane().ok()?;
            let cur_selected = self.selected_chat_fresh();
            let transitioned = prev_selected.is_none() || cur_selected != prev_selected;
            let empty_transcript = Self::pane_has_no_transcript_rows(&p);
            (transitioned
                && empty_transcript
                && p.stop.is_none()
                && p.mode_task.is_some()
                && p.input.is_some())
            .then_some(p)
        })
        .ok_or_else(|| anyhow!("新对话界面没有出现（找不到“对话/任务”切换）。请确认 Gemini 已登录，且账号可以使用任务模式。"))?;

        if zero_pane.temporary_chat {
            if let Some(ref exit_btn) = zero_pane.exit_temporary_chat_btn {
                let _ = exit_btn.press();
            } else {
                let _ = self.press_menu(&sel.menu_new_chat);
            }
            sleep_ms(120);
            if let Ok(p2) = self.pane() {
                zero_pane = p2;
            }
        }
        if !zero_pane.input_value.trim().is_empty() {
            if let Some(ref inp) = zero_pane.input {
                let _ = inp.set_str("AXValue", "");
            }
        }
        Ok(())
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
        // The normal case is an already populated sidebar. Keep its pre-send
        // snapshot, and reserve full filter/scroll repair for an empty outline
        // or failed ID discovery. Do not open a second empty chat.
        let mut entries = self.sidebar_fresh();
        if entries.is_empty() {
            self.ensure_sidebar_ready();
            entries = self.sidebar_fresh();
        }
        let mut before: HashSet<String> = entries.into_iter().map(|e| e.chat_id).collect();
        if !self.pane().is_ok_and(|p| {
            p.mode_task.is_some()
                && p.input.is_some()
                && p.input_value.is_empty()
                && p.composer_attachments == 0
                && p.stop.is_none()
                && !p.temporary_chat
                && Self::pane_has_no_transcript_rows(&p)
        }) {
            self.press_new_chat()?;
            self.invalidate_sidebar_cache();
            before.extend(self.sidebar_fresh().into_iter().map(|e| e.chat_id));
        }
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

        let want_prefix: String = norm(text).chars().take(32).collect();
        let find_new_chat_id = || -> Option<String> {
            let entries = self.sidebar_fresh();
            match_new_chat_id(&entries, &before, &want_prefix)
        };

        let wait_start = Instant::now();
        let mut healed_sidebar_once = false;
        let mut reloaded_chats_once = false;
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

            if !healed_sidebar_once && wait_start.elapsed() >= Duration::from_millis(1400) {
                healed_sidebar_once = true;
                self.ensure_sidebar_ready();
                if let Ok(p) = self.pane() {
                    match decide_sidebar_heal_action(
                        cancel.load(Ordering::Acquire),
                        p.mode_task.is_some(),
                        p.stop.is_some(),
                        &p.input_value,
                    ) {
                        SidebarHealAction::RetrySend => {
                            if let Some(ref inp) = p.input {
                                let _ = inp.set_bool("AXFocused", true);
                            }
                            if cancel.load(Ordering::Acquire) {
                                if let Some(ref inp) = p.input {
                                    let _ = inp.set_str("AXValue", "");
                                }
                                return Ok(SendTurnOutcome {
                                    submitted: false,
                                    chat_id: None,
                                    stopped: true,
                                });
                            }
                            if let Some((sbtn, true)) = p.send {
                                let _ = sbtn.press();
                            }
                        }
                        SidebarHealAction::ClearDraftAndCancel => {
                            if let Some(ref inp) = p.input {
                                let _ = inp.set_str("AXValue", "");
                            }
                            return Ok(SendTurnOutcome {
                                submitted: false,
                                chat_id: None,
                                stopped: true,
                            });
                        }
                        SidebarHealAction::Noop => {}
                    }
                }
            } else if !reloaded_chats_once && wait_start.elapsed() >= Duration::from_millis(4500) {
                reloaded_chats_once = true;
                if let Some(sel) = self.sel.as_ref() {
                    let _ = self.press_menu(&sel.menu_reload_chats);
                }
                self.ensure_sidebar_ready();
            }

            if wait_start.elapsed() >= Duration::from_secs(12) {
                if self.pane().ok().is_some_and(|p| p.stop.is_some()) {
                    let _ = self.stop_current_pane();
                }
                bail!("消息已发送，但没有在 Gemini 侧栏里找到新对话");
            }
            sleep_ms(200);
        }
    }

    /// Show `chat_id` in the main window.
    pub fn open_chat(&self, chat_id: &str) -> Result<()> {
        if !is_valid_chat_id(chat_id) {
            bail!("无效的对话 ID：{chat_id:?}");
        }
        let focus = app::FocusPreserver::capture_guarded();
        if self.selected_chat().as_deref() == Some(chat_id) {
            return Ok(());
        }
        // Clicking the sidebar row via pure AX is fastest and never triggers URL-handler
        // `OmnichatWindow.makeKeyAndOrderFront` mouse-screen relocation.
        let mut switched = false;
        if let Some((_, _, full)) = self.sidebar_outline_tree() {
            if let Some(btn) = Self::find_sidebar_row_button(&full, chat_id) {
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
        // The selected-chat check above already repopulated the sidebar
        // cache. Invalidate it only if a subsequent mutation warrants it.
        // Wait briefly for the switched chat's transcript table to finish mounting
        // (especially after returning from a zero-state New Chat left by model sync).
        sleep_ms(120);
        let _ = wait_for(
            Duration::from_millis(1200),
            Duration::from_millis(80),
            || {
                let p = self.pane().ok()?;
                (p.transcript_table.is_some()
                    && (!Self::pane_has_no_transcript_rows(&p) || p.mode_task.is_none()))
                .then_some(())
            },
        );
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SidebarHealAction {
    RetrySend,
    ClearDraftAndCancel,
    Noop,
}

fn decide_sidebar_heal_action(
    cancelled: bool,
    has_mode_task: bool,
    has_stop: bool,
    input_value: &str,
) -> SidebarHealAction {
    if !has_mode_task || has_stop || input_value.trim().is_empty() {
        return SidebarHealAction::Noop;
    }
    if cancelled {
        SidebarHealAction::ClearDraftAndCancel
    } else {
        SidebarHealAction::RetrySend
    }
}

fn match_new_chat_id(
    entries: &[SidebarEntry],
    before: &HashSet<String>,
    want_prefix: &str,
) -> Option<String> {
    if let Some(sel_new) = entries
        .iter()
        .find(|e| e.selected && !before.contains(&e.chat_id))
    {
        return Some(sel_new.chat_id.clone());
    }
    entries
        .iter()
        .enumerate()
        .find(|(idx, e)| {
            if before.contains(&e.chat_id) {
                return false;
            }
            let in_progress = matches!(e.badge, Some(ui::Badge::InProgress));
            if *idx == 0 && in_progress {
                return true;
            }
            let nt = norm(&e.title);
            e.title.trim_start().starts_with("<dsh-turn ")
                || in_progress
                || (!want_prefix.is_empty() && nt.starts_with(want_prefix))
        })
        .map(|(_, e)| e.chat_id.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_chat_id_rejects_url_injection_and_whitespace() {
        assert!(is_valid_chat_id("c_123"));
        assert!(is_valid_chat_id("550e8400-e29b-41d4-a716-446655440000"));
        assert!(is_valid_chat_id("chat.abc_123-XYZ"));

        assert!(!is_valid_chat_id(""));
        assert!(!is_valid_chat_id("   "));
        assert!(!is_valid_chat_id("chat 123"));
        assert!(!is_valid_chat_id("chat\n123"));
        assert!(!is_valid_chat_id("../other"));
        assert!(!is_valid_chat_id("chat/123"));
        assert!(!is_valid_chat_id("chat?foo=1"));
        assert!(!is_valid_chat_id("chat#frag"));
        assert!(!is_valid_chat_id("chat%2f123"));

        let d = Driver::new();
        assert!(d.open_chat("bad/id?x=1").is_err());
    }

    #[test]
    fn sidebar_heal_respects_cancel_and_clears_draft_instead_of_resending() {
        assert_eq!(
            decide_sidebar_heal_action(false, true, false, "hello draft"),
            SidebarHealAction::RetrySend
        );
        assert_eq!(
            decide_sidebar_heal_action(true, true, false, "hello draft"),
            SidebarHealAction::ClearDraftAndCancel
        );
        assert_eq!(
            decide_sidebar_heal_action(true, true, true, "hello draft"),
            SidebarHealAction::Noop
        );
        assert_eq!(
            decide_sidebar_heal_action(false, true, false, "   "),
            SidebarHealAction::Noop
        );
        assert_eq!(
            decide_sidebar_heal_action(false, false, false, "hello draft"),
            SidebarHealAction::Noop
        );
    }

    #[test]
    fn match_new_chat_id_rejects_unrelated_unselected_entries_even_without_old_selection() {
        let before = HashSet::from(["old_1".to_string()]);
        let mk = |id: &str, title: &str, badge: Option<ui::Badge>, selected: bool| SidebarEntry {
            chat_id: id.into(),
            title: title.into(),
            badge,
            badge_text: None,
            selected,
        };

        // Unselected unrelated old/lazy-loaded row at index 0 must NOT match.
        let entries = vec![
            mk("stale_loaded", "Old archived topic", None, false),
            mk("old_1", "Previous", None, false),
        ];
        assert_eq!(match_new_chat_id(&entries, &before, "hello world"), None);

        // Selected new entry matches immediately regardless of title.
        let entries_sel = vec![
            mk("new_sel", "Untitled", None, true),
            mk("old_1", "Previous", None, false),
        ];
        assert_eq!(
            match_new_chat_id(&entries_sel, &before, "hello world").as_deref(),
            Some("new_sel")
        );

        // Unselected new entry with InProgress badge matches.
        let entries_ip = vec![
            mk("new_ip", "New task", Some(ui::Badge::InProgress), false),
            mk("old_1", "Previous", None, true),
        ];
        assert_eq!(
            match_new_chat_id(&entries_ip, &before, "hello world").as_deref(),
            Some("new_ip")
        );

        // Unselected new entry matching `<dsh-turn ` or prompt prefix matches (legacy `[DSH ` does not).
        let entries_dsh = vec![
            mk("old_1", "Previous", None, true),
            mk("legacy_dsh", "[DSH sid=0] old", None, false),
            mk(
                "new_dsh",
                "<dsh-turn sid=\"1\" turn=\"a\" mcp=\"dsh\" /> hi",
                None,
                false,
            ),
        ];
        assert_eq!(
            match_new_chat_id(&entries_dsh, &before, "other").as_deref(),
            Some("new_dsh")
        );
        let entries_prefix = vec![
            mk("old_1", "Previous", None, true),
            mk("new_pref", "hello world from user", None, false),
        ];
        assert_eq!(
            match_new_chat_id(&entries_prefix, &before, "hello world").as_deref(),
            Some("new_pref")
        );
    }
}
