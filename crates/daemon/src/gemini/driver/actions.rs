use super::*;

impl Driver {
    pub fn stop(&self, chat_id: &str) -> Result<()> {
        let _focus = app::FocusPreserver::capture_guarded();
        self.open_chat(chat_id)?;
        let pane = self.pane()?;
        let Some(stop_btn) = pane.stop else {
            return Ok(());
        };
        stop_btn
            .press()
            .map_err(|e| anyhow!("点击停止失败（AX 错误 {e}）"))?;
        if wait_for(
            Duration::from_millis(500),
            Duration::from_millis(75),
            || self.pane().ok().filter(|p| p.stop.is_none()).map(|_| ()),
        )
        .is_some()
        {
            return Ok(());
        }
        if let Ok(Some(retry_btn)) = self.pane().map(|p| p.stop) {
            let _ = retry_btn.press();
            let _ = wait_for(
                Duration::from_millis(700),
                Duration::from_millis(75),
                || self.pane().ok().filter(|p| p.stop.is_none()).map(|_| ()),
            );
        }
        Ok(())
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
        self.dismiss_lingering_popups();
        let sel = self.sel()?;
        let app_el = self.app_el()?.clone();
        if self.sidebar_outline_tree().is_none() {
            self.ensure_sidebar_ready();
        }
        let (mut w, mut outline_el, mut full) = self
            .sidebar_outline_tree()
            .ok_or_else(|| anyhow!("找不到 Gemini 侧栏"))?;
        if Self::find_sidebar_row_button(&full, chat_id).is_none() {
            self.ensure_sidebar_ready();
            if let Some(refreshed) = self.sidebar_outline_tree() {
                w = refreshed.0;
                outline_el = refreshed.1;
                full = refreshed.2;
            }
        }
        let btn_tree = Self::find_sidebar_row_button(&full, chat_id)
            .ok_or_else(|| anyhow!("侧栏里找不到这个对话（可能已删除）"))?;
        let id = btn_tree.node.id.clone();
        let mut btn = btn_tree.el.clone();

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
        sleep_ms(90);
        if let Some((_, fresh_outline, fresh_full)) = self.sidebar_outline_tree() {
            outline_el = fresh_outline;
            if let Some(fresh_btn) = Self::find_sidebar_row_button(&fresh_full, chat_id) {
                btn = fresh_btn.el.clone();
                chain[0] = btn.clone();
            }
        }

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
            let outline_rect = outline_el
                .point_attr("AXPosition")
                .zip(outline_el.size_attr("AXSize"));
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
                let inside_outline = outline_rect
                    .map(|((ox, oy), (ow, oh))| {
                        cx >= ox && cx <= ox + ow && cy >= oy && cy <= oy + oh
                    })
                    .unwrap_or(true);
                if inside_outline {
                    if let Some(gpid) = self.pid.or_else(app::pid) {
                        if let Err(e) =
                            crate::gemini::skylight::post_mouse_click_to_pid(gpid, cx, cy, true)
                        {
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
        }

        let Some(item) = item else {
            self.dismiss_lingering_popups();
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
        if let Err(e) = press_res {
            self.dismiss_lingering_popups();
            return Err(e);
        }

        let confirm = wait_for(Duration::from_secs(3), Duration::from_millis(100), || {
            // Check AXSheet attached to main window first.
            if let Some(w) = self.main_window() {
                let mut budget = 400;
                let t = w.tree(8, &mut budget, &|n| {
                    n.role == "AXRow" || n.role == "AXOutline" || n.role == "AXScrollArea"
                });
                if let Some(sheet) = t.find(&|n| n.role == "AXSheet") {
                    if let Some(b) = sheet.by_id(ids::SHEET_CONFIRM).or_else(|| {
                        sheet.find(&|n| {
                            n.role == "AXButton"
                                && (is_delete_title(&n.title) || is_delete_title(&n.desc))
                        })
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
                if let Some(b) = wt.by_id(ids::SHEET_CONFIRM).or_else(|| {
                    wt.find(&|n| {
                        n.role == "AXButton"
                            && (is_delete_title(&n.title) || is_delete_title(&n.desc))
                    })
                }) {
                    return Some(b.el.clone());
                }
            }
            None
        });
        let Some(confirm) = confirm else {
            self.dismiss_lingering_popups();
            bail!("没有出现删除确认框");
        };
        if let Err(e) = confirm.press() {
            self.dismiss_lingering_popups();
            bail!("确认删除失败（AX 错误 {e}）");
        }
        self.invalidate_sidebar_cache();
        focus.restore_if_stolen();
        if wait_for(Duration::from_secs(4), Duration::from_millis(150), || {
            (!self.sidebar_fresh().iter().any(|e| e.chat_id == chat_id)).then_some(())
        })
        .is_none()
        {
            self.dismiss_lingering_popups();
            bail!("删除后对话仍在侧栏中");
        }
        Ok(())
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

    pub(super) fn find_settings_menu_item(&self) -> Option<El> {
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
                                    crate::gemini::skylight::post_mouse_click_to_pid(
                                        gpid, cx, cy, false,
                                    )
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

            // If Usage Limits initially failed with `USAGE_LIMITS_ERROR`, click `Retry` / `Reload` once automatically.
            if let Some((ref tree, ref q)) = snapshot {
                if q.error.is_some() {
                    if let Some(retry_btn) = tree.find(&|n| {
                        n.role == "AXButton"
                            && (n.title.trim() == sel.usage_retry
                                || n.desc.trim() == sel.usage_retry
                                || n.help.trim() == sel.usage_retry
                                || n.help == sel.usage_reload
                                || n.desc == sel.usage_reload
                                || n.title == sel.usage_reload
                                || matches!(
                                    n.title.trim(),
                                    "Retry" | "重试" | "Reload" | "重新加载"
                                ))
                    }) {
                        if retry_btn.el.press().is_ok() {
                            if let Some(recovered) = wait_for(
                                Duration::from_millis(1800),
                                Duration::from_millis(120),
                                || {
                                    let mut b = 1500;
                                    let t = sw.tree(24, &mut b, &|_| false);
                                    let fq = ui::parse_usage_limits(sel, &t);
                                    (fq.error.is_none()
                                        && (!fq.pools.is_empty() || fq.credits_remaining.is_some()))
                                    .then_some((t, fq))
                                },
                            ) {
                                snapshot = Some(recovered);
                            }
                        }
                    }
                }
            }

            // When reusing the persistently parked SettingsWindow (or if cached RPC data is minutes old),
            // press the pure-AX `Reload` button so figures refresh without closing/reopening the window.
            if let Some((ref tree, ref q)) = snapshot {
                let is_just_now =
                    q.source_updated_text.as_deref() == Some(sel.usage_updated_just_now.as_str());
                let should_reload = q.error.is_none()
                    && ((already_open && !is_just_now)
                        || q.source_updated_text
                            .as_deref()
                            .map(|s| sel.usage_updated_min_ago.is_match(s))
                            .unwrap_or(false));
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
                                    (just_now
                                        && (!fq.pools.is_empty() || fq.credits_remaining.is_some()))
                                    .then_some((t, fq))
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
