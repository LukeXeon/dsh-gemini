use super::*;

impl Worker {
    pub(super) fn is_window_shown(&self) -> bool {
        self.window_ctrl.desired_show.load(Ordering::Acquire)
    }

    pub(super) fn should_hide(&self) -> bool {
        self.keep_hidden && !self.is_window_shown()
    }

    pub(super) fn finish_slice(&mut self, label: impl Into<String>) {
        self.completed_slices = self.completed_slices.saturating_add(1);
        self.current_slice_label = label.into();
    }

    pub(super) fn sync_scheduler_status(&mut self) {
        self.watch_order
            .retain(|cid| self.watches.contains_key(cid));
        let pending_cleanup = self
            .cleanup_job
            .as_ref()
            .map(|j| j.queue.len())
            .unwrap_or(0);
        if self.watches.is_empty()
            && pending_cleanup == 0
            && self.ready
            && self.current_slice_label.starts_with("observe:")
        {
            self.current_slice_label = "idle".into();
        }
        self.status.scheduler = AxSchedulerStatus {
            mode: "timeSlicedRoundRobin".into(),
            slice_quantum_ms: OBSERVE_SLICE_QUANTUM.as_millis() as u64,
            active_sessions: self.watch_order.len(),
            active_chat_ids: self.watch_order.iter().cloned().collect(),
            current_slice: self.current_slice_label.clone(),
            pending_cleanup,
            completed_slices: self.completed_slices,
        };
    }

    pub(super) fn persist_cache(&mut self) {
        self.cache.version = self.status.version.clone();
        self.cache.ui_language = self.status.ui_language.clone();
        self.cache.models = self.status.models.clone();
        self.cache.current_model = self.status.current_model.clone();
        self.cache.models_synced_at_ms = self.status.models_synced_at_ms;
        self.cache.account_tier = self.status.account_tier.clone();
        self.cache.quota_details = self.status.quota_details.clone();
        self.cache.saved_window_pos = *self.saved_window_pos.lock();
        save_runtime_cache(&self.cache);
    }

    pub(super) fn normalize_observed_task_model(&self, raw_model: &str) -> Option<String> {
        let trimmed = raw_model.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Some(sel) = self.d.sel.as_ref() {
            if sel.is_auto_model(trimmed) {
                return None;
            }
            if self.status.models.iter().any(|m| m == trimmed) {
                return Some(trimmed.to_string());
            }
            if let Some(base) = sel.thinking_variant_base(trimmed, &self.status.models) {
                return Some(base.to_string());
            }
        }
        Some(trimmed.to_string())
    }

    pub(super) fn resolve_requested_task_model(&self, requested: &str) -> Option<String> {
        let trimmed = requested.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Some(sel) = self.d.sel.as_ref() {
            if sel.is_auto_model(trimmed) {
                log::warn!(
                    "ignoring non-Task-Mode Auto model request '{trimmed}'; using current Task Mode model"
                );
                return None;
            }
            if self.status.models.iter().any(|m| m == trimmed) {
                return Some(trimmed.to_string());
            }
            if let Some(base) = sel.thinking_variant_base(trimmed, &self.status.models) {
                log::warn!(
                    "normalizing thinking-level model request '{trimmed}' to Task Mode base model '{base}'"
                );
                return Some(base.to_string());
            }
        }
        Some(trimmed.to_string())
    }

    pub(super) fn sync_hide_guard(&mut self) {
        let hide = self.should_hide();
        self.hide_guard.store(hide, Ordering::Release);
        app::set_background_guard_active(hide);
        // Keep AppObserver attached for Gemini's PID lifetime when `keep_hidden` is enabled;
        // toggling show/hide only flips `hide_guard` atomically with zero thread/AX IPC churn.
        if !self.keep_hidden {
            self.observer = None;
            return;
        }
        let Some(pid) = app::pid() else {
            self.observer = None;
            return;
        };
        if self.observer.as_ref().map(|o| o.pid()) == Some(pid) {
            return;
        }
        let guard = self.hide_guard.clone();
        let saved = self.saved_window_pos.clone();
        let vd = self.vdisp.clone();
        self.observer = ax::AppObserver::start(pid, move |notif| {
            if !guard.load(Ordering::Acquire) || app::is_menu_interaction_in_flight() {
                return;
            }
            let park_if_escaped = || {
                if vd.is_active() {
                    if !app::is_on_virtual_display(&vd) {
                        app::park_on_virtual_display(&vd, &saved);
                    }
                } else if !app::is_hidden() {
                    app::park_and_hide(&saved);
                }
            };

            if matches!(notif, "AXWindowMoved" | "AXWindowResized") {
                // `OmnichatWindow.makeKeyAndOrderFront` relocates the window onto the mouse's
                // physical display via `setFrame:display:`. Snap it back onto the virtual display
                // immediately; if already inside `vd`, do nothing (avoiding self-trigger loops).
                park_if_escaped();
                let _ = app::restore_focus_if_gemini_active(None);
                return;
            }

            // `AXApplicationActivated` arrives via Mach IPC faster than AppKit updates
            // `NSWorkspace.frontmostApplication()`, so restore focus unconditionally instead of
            // letting a stale frontmost check drop the event.
            let activated = notif == "AXApplicationActivated";
            if activated {
                let _ = app::force_restore_focus(None);
            } else {
                let _ = app::restore_focus_if_gemini_active(None);
            }
            if vd.is_active() {
                app::park_on_virtual_display(&vd, &saved);
            } else {
                app::park_and_hide(&saved);
            }
            // `OmnichatWindow.makeKeyAndOrderFront` often executes its `NSAnimationContext`
            // `setFrame:display:` jump onto the user's cursor screen a few milliseconds AFTER
            // `AXApplicationActivated` / `AXWindowCreated` fires. Poll briefly so both focus and
            // virtual-display placement are re-enforced right after AppKit settles.
            for _ in 0..3 {
                std::thread::sleep(Duration::from_millis(18));
                if !guard.load(Ordering::Acquire) || app::is_menu_interaction_in_flight() {
                    return;
                }
                park_if_escaped();
                let _ = app::restore_focus_if_gemini_active(None);
            }
        });
    }

    pub(super) fn park_and_hide_if_needed(&mut self) {
        {
            let _op = self.window_ctrl.op_lock.lock();
            if !self.should_hide() {
                self.hide_guard.store(false, Ordering::Release);
                app::set_background_guard_active(false);
                return;
            }
            if self.vdisp.is_active() {
                app::park_on_virtual_display(&self.vdisp, &self.saved_window_pos);
            } else {
                app::park_and_hide(&self.saved_window_pos);
            }
        }
        self.sync_hide_guard();
    }

    pub(super) fn is_currently_hidden(&self) -> bool {
        if self.vdisp.is_active() {
            app::is_on_virtual_display(&self.vdisp)
        } else {
            app::is_hidden()
        }
    }

    pub(super) fn delete_chat_guarded(&mut self, chat_id: &str) -> Result<(), String> {
        let restore_cid = self
            .watch_order
            .iter()
            .find(|c| c.as_str() != chat_id)
            .cloned();
        let res = if self.vdisp.is_active() {
            if self.should_hide() {
                app::park_on_virtual_display(&self.vdisp, &self.saved_window_pos);
            }
            let mut r = self
                .d
                .delete_chat(chat_id, Some(&self.vdisp))
                .map_err(|e| e.to_string());
            if let Err(ref e) = r {
                if !e.contains("侧栏里找不到这个对话") {
                    std::thread::sleep(Duration::from_millis(180));
                    r = self
                        .d
                        .delete_chat(chat_id, Some(&self.vdisp))
                        .map_err(|e| e.to_string());
                }
            }
            r
        } else {
            let was_guarded = self.should_hide();
            self.hide_guard.store(false, Ordering::Release);
            app::set_background_guard_active(false);
            let mut res = self.d.delete_chat(chat_id, None).map_err(|e| e.to_string());
            if let Err(ref e) = res {
                if was_guarded && !e.contains("侧栏里找不到这个对话") {
                    log::warn!("delete_chat({chat_id}) failed while parked ({e}); retrying with restored window position");
                    app::restore_to_primary_display(None, &self.saved_window_pos);
                    std::thread::sleep(Duration::from_millis(80));
                    res = self.d.delete_chat(chat_id, None).map_err(|e| e.to_string());
                }
            }
            self.park_and_hide_if_needed();
            res
        };
        if let Some(rcid) = restore_cid {
            let _ = self.d.open_chat(&rcid);
        }
        res
    }

    pub(super) fn compute_quota_state(&self, pane_exhausted: bool, pane_low: bool) -> QuotaState {
        derive_quota_state(self.status.quota_details.as_ref(), pane_exhausted, pane_low)
    }

    pub(super) fn emit_status(&mut self) {
        self.status.running = app::is_running();
        self.status.virtual_display = self.vdisp.is_active();
        self.status.show_window = self.is_window_shown();
        self.status.hidden = self.status.running && self.is_currently_hidden();
        self.sync_scheduler_status();
        let _ = self.tx.send(Event::Status(Box::new(self.status.clone())));
    }

    pub(super) fn set_phase(&mut self, phase: DriverPhase, message: Option<String>) {
        let changed = self.status.phase != phase || self.status.message != message;
        self.status.phase = phase;
        self.status.message = message;
        if changed {
            self.emit_status();
        }
    }

    pub(super) fn run(mut self) {
        self.status.installed = self.d.app_path.is_some();
        self.status.version = self.d.app_path.as_deref().and_then(app::version);
        self.emit_status();
        loop {
            let should_exit = objc2::rc::autoreleasepool(|_| {
                if !self.ready {
                    self.bootstrap();
                    if !self.ready
                        && self.last_status_refresh.elapsed() >= PASSIVE_SYNC_INTERVAL
                        && self.refresh_passive_snapshot()
                    {
                        self.emit_status();
                    }
                }
                let has_cleanup = self.cleanup_job.is_some();
                let timeout = if !self.ready {
                    Duration::from_millis(1000)
                } else if has_cleanup {
                    Duration::from_millis(40)
                } else if !self.watches.is_empty() {
                    match self.unchanged_obs_ticks {
                        0..=1 => Duration::from_millis(250),
                        2..=4 => Duration::from_millis(450),
                        _ => Duration::from_millis(700),
                    }
                } else {
                    Duration::from_millis(1200)
                };

                let mut cmds = VecDeque::new();
                match self.rx.recv_timeout(timeout) {
                    Ok(cmd) => {
                        cmds.push_back(cmd);
                        while let Ok(c) = self.rx.try_recv() {
                            cmds.push_back(c);
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => return true,
                }

                if let Some(shutdown) = prioritize_shutdown_and_reject_pending(&mut cmds) {
                    return self.handle(shutdown);
                }

                while let Some(cmd) = pop_highest_priority_cmd(&mut cmds) {
                    self.unchanged_obs_ticks = 0;
                    if self.handle(cmd) {
                        return true;
                    }
                    while let Ok(c) = self.rx.try_recv() {
                        cmds.push_back(c);
                    }
                    if let Some(shutdown) = prioritize_shutdown_and_reject_pending(&mut cmds) {
                        return self.handle(shutdown);
                    }
                    // Leave the last tick to the end of this batch. Running it
                    // twice can switch away before the card reply arrives.
                    if !cmds.is_empty()
                        && self.ready
                        && !self.watches.is_empty()
                        && self.last_obs_tick.elapsed() >= Duration::from_millis(450)
                    {
                        self.tick();
                    }
                }

                if self.ready {
                    self.tick();
                }
                if self.cache.saved_window_pos != *self.saved_window_pos.lock() {
                    self.persist_cache();
                }
                false
            });
            if should_exit {
                return;
            }
        }
    }

    pub(super) fn tick(&mut self) {
        self.last_obs_tick = Instant::now();
        if self.should_hide() {
            let _ = app::restore_focus_if_gemini_active(None);
        }
        if !self.d.attach() {
            self.observer = None;
            self.ready = false;
            self.missing_input_since = None;
            self.models_loaded = false;
            self.d.sel = None;
            self.watches.clear();
            self.watch_order.clear();
            if let Some(job) = self.cleanup_job.take() {
                let _ = job.reply.send(Ok(job.deleted));
            }
            self.status.active_card = None;
            let _ = self.tx.send(Event::DriverReset {
                reason: "Gemini 已意外退出，正在重新启动".into(),
            });
            self.set_phase(
                DriverPhase::Launching,
                Some("Gemini 已退出，正在重新启动…".into()),
            );
            return;
        }
        self.sync_hide_guard();
        if self.should_hide() && !self.is_currently_hidden() {
            self.park_and_hide_if_needed();
        }

        // Periodic passive health & sidebar snapshot (~40ms, runs in both idle and active modes).
        if self.last_status_refresh.elapsed() >= PASSIVE_SYNC_INTERVAL {
            let prev_model = self.status.current_model.clone();
            let prev_quota = self.status.quota;
            let prev_card = self.status.active_card.clone();
            let changed = self.refresh_passive_snapshot();
            if !self.ready {
                return;
            }
            if changed
                || self.status.current_model != prev_model
                || self.status.quota != prev_quota
                || self.status.active_card != prev_card
            {
                self.emit_status();
            }
        }

        if self.watches.is_empty() {
            self.idle_since.get_or_insert_with(Instant::now);
            if let Some(spec) = setup::pending_connector() {
                self.set_phase(
                    DriverPhase::Busy,
                    Some("正在核验 Gemini 本地连接器…".into()),
                );
                let result = self.d.ensure_connector(&spec);
                setup::complete(&spec, result);
                self.status.mcp_config = Some(setup::inspect_registration(&spec.name));
                self.park_and_hide_if_needed();
                self.set_phase(DriverPhase::Ready, None);
                self.emit_status();
                return;
            }
            self.maybe_run_idle_background_slices();
            return;
        }

        // Active multi-session scheduling:
        self.idle_since = None;
        self.quota_dirty = true;

        let mut entries = self.d.sidebar();
        // One extra in-place observation lets the API stabilize final Markdown
        // without a costly round trip through every other chat. Urgent card
        // preemption still wins. Never keep a slot for a third observation.
        let settle = self
            .watch_order
            .front()
            .and_then(|id| self.watches.get_mut(id))
            .is_some_and(|w| std::mem::take(&mut w.recheck_final));
        let slice_elapsed = if settle {
            Duration::ZERO
        } else {
            self.slice_started_at.elapsed()
        };
        let Some((target_cid, rotated)) = pick_round_robin_chat(
            &mut self.watch_order,
            &mut self.watches,
            &entries,
            slice_elapsed,
            OBSERVE_SLICE_QUANTUM,
        ) else {
            return;
        };

        let quantum_boundary = rotated || slice_elapsed >= OBSERVE_SLICE_QUANTUM;
        if quantum_boundary {
            self.slice_started_at = Instant::now();
            // Never open Settings over an active turn or an approval.
            if self.step_cleanup_slice() {
                let fresh = self.d.sidebar_fresh();
                if !fresh.is_empty() {
                    entries = fresh;
                }
            }
        }

        let displayed = entries
            .iter()
            .find(|e| e.selected)
            .map(|e| e.chat_id.as_str());
        let on_target = if displayed == Some(target_cid.as_str()) {
            true
        } else if self.d.open_chat(&target_cid).is_ok() {
            // `open_chat` already refreshed the sidebar cache via `selected_chat_fresh()`.
            let cached = self.d.sidebar();
            if !cached.is_empty() {
                entries = cached;
            }
            true
        } else {
            false
        };

        if on_target {
            self.finish_slice(format!("observe:{target_cid}"));
            self.observe(&target_cid, &entries);
            if rotated {
                self.emit_status();
            }
        } else if let Some(w) = self.watches.get_mut(&target_cid) {
            let age = w.since.elapsed();
            if should_log_watch_stall(age, w.last_stall_warn) {
                w.last_stall_warn = Some(Instant::now());
                let cur_displayed = entries
                    .iter()
                    .find(|e| e.selected)
                    .map(|e| e.chat_id.as_str());
                log::warn!(
                    "watch stall (chat={target_cid}, turn={}): failed to switch to target chat (displayed={cur_displayed:?}, age={:.1}s)",
                    w.turn_id,
                    age.as_secs_f32()
                );
            }
            if entries
                .iter()
                .find(|e| e.chat_id == target_cid)
                .is_some_and(|e| matches!(e.badge, Some(Badge::NeedsAttention)))
            {
                w.last_attention_preempt = Some(Instant::now());
            }
        }
    }

    pub(super) fn observe(&mut self, chat_id: &str, entries: &[SidebarEntry]) {
        let Some(w) = self.watches.get(chat_id) else {
            return;
        };
        let expect = w.expect.clone();
        let turn_id = w.turn_id;
        let prior_user_rows = w.prior_user_rows;
        let prior_raw_rows = w.prior_raw_rows;
        let watch_age = w.since.elapsed();
        let last_stall_warn = w.last_stall_warn;
        let pane = match self.d.pane() {
            Ok(p) => {
                self.missing_window_since = None;
                p
            }
            Err(e) => {
                if should_log_watch_stall(watch_age, last_stall_warn) {
                    if let Some(wm) = self.watches.get_mut(chat_id) {
                        wm.last_stall_warn = Some(Instant::now());
                    }
                    log::warn!(
                        "watch stall (chat={chat_id}, turn={turn_id}): pane() failed: {e} (age={:.1}s)",
                        watch_age.as_secs_f32()
                    );
                }
                if ax::was_api_disabled() && !ax::is_trusted() {
                    self.status.ax_trusted = false;
                    self.set_phase(
                        DriverPhase::NeedsAccessibility,
                        Some("辅助功能权限已失效，请在系统设置中重新授权".into()),
                    );
                } else if let Some(pid) = app::pid() {
                    if app::primary_window_for_app(&ax::El::app(pid)).is_none() {
                        let since = *self.missing_window_since.get_or_insert_with(Instant::now);
                        let can_reopen = self
                            .last_window_reopen
                            .map(|t| t.elapsed() >= WINDOW_REOPEN_BACKOFF)
                            .unwrap_or(true);
                        if since.elapsed() >= MISSING_WINDOW_GRACE && can_reopen {
                            log::warn!(
                                "watch observe: Gemini main window missing; reopening automatically"
                            );
                            self.last_window_reopen = Some(Instant::now());
                            let _ = app::reopen_main_window();
                            if self.should_hide() {
                                self.park_and_hide_if_needed();
                            }
                        }
                    }
                }
                return;
            }
        };
        let sidebar_entry = entries.iter().find(|e| e.chat_id == chat_id);
        let sidebar_badge = sidebar_entry.and_then(|e| e.badge.as_ref());
        let running = pane.stop.is_some() || matches!(sidebar_badge, Some(Badge::InProgress));
        let has_transcript_table = pane.transcript_table.is_some();
        const TRANSCRIPT_LIMITS: &[usize] = &[12, 24, 48];
        let mut rows = Vec::new();
        let mut user_idx = None;
        let mut last_raw_row_count = 0usize;
        for (step_idx, &limit) in TRANSCRIPT_LIMITS.iter().enumerate() {
            let (fetched, raw_row_count) = match self.d.transcript_from_with_raw_count(&pane, limit)
            {
                Ok(v) => v,
                Err(_) => {
                    if step_idx == 0 {
                        return;
                    }
                    break;
                }
            };
            last_raw_row_count = raw_row_count;
            let is_last_step = step_idx + 1 == TRANSCRIPT_LIMITS.len();
            let allow_truncated = prior_user_rows == 0 || is_last_step;
            user_idx = find_target_user_row_index(
                &fetched,
                &expect,
                prior_user_rows,
                prior_raw_rows,
                raw_row_count,
                limit,
                allow_truncated,
            );
            rows = fetched;
            if user_idx.is_some() || raw_row_count < limit {
                break;
            }
        }
        let (user_seen, mut row) = match user_idx {
            Some(i) => (
                true,
                crate::gemini::ui::merge_assistant_rows(
                    rows[i + 1..]
                        .iter()
                        .take_while(|r| !matches!(r, Row::User(_)))
                        .filter_map(|r| match r {
                            Row::Assistant(a) => Some(a),
                            _ => None,
                        }),
                ),
            ),
            None => (false, None),
        };
        if !running {
            if let Some(ref mut r) = row {
                if r.finished && r.card.is_none() && !r.waiting_input && !r.has_dsh_md_envelope {
                    let (already_copied, copy_attempted) = self
                        .watches
                        .get(chat_id)
                        .map(|w| (w.copied_markdown.clone(), w.copy_attempted))
                        .unwrap_or((None, true));
                    if let Some(md) = already_copied {
                        r.markdown = Some(md);
                        r.markdown_authoritative = true;
                    } else if !copy_attempted {
                        if let Some(copy_btn) = r.copy_btn.clone() {
                            if let Some(wm) = self.watches.get_mut(chat_id) {
                                wm.copy_attempted = true;
                            }
                            if let Some(copied) = self.d.copy_response_markdown(&copy_btn) {
                                if let Some(wm) = self.watches.get_mut(chat_id) {
                                    wm.copied_markdown = Some(copied.clone());
                                }
                                r.markdown = Some(copied);
                                r.markdown_authoritative = true;
                            }
                        }
                    }
                }
            }
        }
        if user_seen {
            if let Some(wm) = self.watches.get_mut(chat_id) {
                wm.last_stall_warn = None;
            }
        } else if should_log_watch_stall(watch_age, last_stall_warn) {
            if let Some(wm) = self.watches.get_mut(chat_id) {
                wm.last_stall_warn = Some(Instant::now());
            }
            if !has_transcript_table {
                log::warn!(
                    "watch stall (chat={chat_id}, turn={turn_id}): transcript_table missing (running={running}, age={:.1}s)",
                    watch_age.as_secs_f32()
                );
            } else {
                log::warn!(
                    "watch stall (chat={chat_id}, turn={turn_id}): target user row not matched (raw_rows={last_raw_row_count}, parsed_rows={}, prior_user={prior_user_rows}, prior_raw={prior_raw_rows}, running={running}, age={:.1}s)",
                    rows.len(),
                    watch_age.as_secs_f32()
                );
            }
        }
        let stall_action = if let Some(wm) = self.watches.get_mut(chat_id) {
            evaluate_watch_stall_recovery(
                Instant::now(),
                user_seen,
                running,
                last_raw_row_count,
                &mut wm.stall_unseen_since,
                &mut wm.stall_last_raw_rows,
                &mut wm.stall_reopen_attempted,
            )
        } else {
            WatchStallAction::None
        };
        match stall_action {
            WatchStallAction::None => {}
            WatchStallAction::ReopenChat => {
                log::warn!(
                    "watch stall recovery (chat={chat_id}, turn={turn_id}): forcing sidebar_fresh + open_chat after stalled !user_seen && !running (raw_rows={last_raw_row_count}, age={:.1}s)",
                    watch_age.as_secs_f32()
                );
                let _ = self.d.sidebar_fresh();
                let _ = self.d.open_chat(chat_id);
                return;
            }
            WatchStallAction::AbortZombie => {
                log::warn!(
                    "watch stall abort (chat={chat_id}, turn={turn_id}): releasing zombie watch slot after {:.1}s without user row (raw_rows={last_raw_row_count})",
                    watch_age.as_secs_f32()
                );
                self.watches.remove(chat_id);
                self.watch_order.retain(|c| c != chat_id);
                if self
                    .status
                    .active_card
                    .as_ref()
                    .is_some_and(|c| c.chat_id == chat_id)
                {
                    self.status.active_card = None;
                }
                self.emit_status();
                let _ = self.tx.send(Event::WatchStalled {
                    turn_id,
                    reason: format!(
                        "Gemini 对话 ({chat_id}) 长时间未出现目标消息且已停止生成，已释放观察槽位，请重试"
                    ),
                });
                return;
            }
        }
        // Gemini's refusal error and banner arrive as rows after the user's message.
        let limit_shown = pane.quota_exhausted
            || (watch_age >= USAGE_LIMIT_NOTICE_GRACE
                && user_idx
                    .is_some_and(|i| rows[i + 1..].iter().any(|r| matches!(r, Row::UsageLimit))));

        let chat_title = sidebar_entry.map(|e| e.title.clone());
        let next_card = row
            .as_ref()
            .and_then(|r| r.card.as_ref())
            .map(|c| card_to_snapshot(chat_id, chat_title.clone(), c));
        if self.status.active_card != next_card {
            let should_update = next_card.is_some()
                || self
                    .status
                    .active_card
                    .as_ref()
                    .map(|c| c.chat_id == chat_id)
                    .unwrap_or(false);
            if should_update {
                self.status.active_card = next_card;
                self.emit_status();
            }
        }

        if limit_shown {
            self.quota_dirty = true;
            if self.status.quota != QuotaState::Exhausted {
                self.status.quota = QuotaState::Exhausted;
                self.emit_status();
            }
        }
        let h = hash_obs(running, user_seen, limit_shown, chat_title.as_deref(), &row);
        let w = self.watches.get_mut(chat_id).unwrap();
        if matches!(sidebar_badge, Some(Badge::Ready)) {
            w.ready_harvested = true;
        }
        w.card_seen = row.as_ref().and_then(|r| r.card.as_ref()).map(|c| c.key());
        if matches!(sidebar_badge, Some(Badge::NeedsAttention)) {
            if w.card_seen.is_none() {
                w.last_attention_preempt = Some(Instant::now());
            }
        } else {
            w.last_attention_preempt = None;
        }
        let finished_settling = !running
            && row
                .as_ref()
                .is_some_and(|r| r.finished && !r.waiting_input && r.card.is_none());
        w.recheck_final = finished_settling && !w.final_observed;
        w.final_observed = finished_settling;
        let min_reemit = if finished_settling {
            Duration::from_millis(250)
        } else {
            Duration::from_secs(5)
        };
        if h == w.last_hash && w.last_emit.elapsed() < min_reemit {
            self.unchanged_obs_ticks = self.unchanged_obs_ticks.saturating_add(1);
            return;
        }
        self.unchanged_obs_ticks = 0;
        w.last_hash = h;
        w.last_emit = Instant::now();
        let turn_id = w.turn_id;
        let _ = self.tx.send(Event::Observation {
            chat_id: chat_id.to_string(),
            turn_id,
            chat_title,
            running,
            user_seen,
            quota_exhausted: limit_shown,
            row: row.map(Box::new),
        });
    }
}

pub(super) fn derive_quota_state(
    quota_details: Option<&QuotaDetails>,
    pane_exhausted: bool,
    pane_low: bool,
) -> QuotaState {
    if pane_exhausted {
        return QuotaState::Exhausted;
    }
    if let Some(qd) = quota_details {
        if let Some(pct) = max_pool_percent_used(qd) {
            if pct >= 100 {
                return QuotaState::Exhausted;
            }
            if pct >= 85 {
                return QuotaState::Low;
            }
        }
    }
    if pane_low {
        QuotaState::Low
    } else {
        QuotaState::Ok
    }
}

/// If a queued batch contains `Cmd::Shutdown`, pull it out immediately and reject all other
/// pending commands so shutdown never stalls behind queued AX operations.
pub(super) fn prioritize_shutdown_and_reject_pending(cmds: &mut VecDeque<Cmd>) -> Option<Cmd> {
    let pos = cmds
        .iter()
        .position(|c| matches!(c, Cmd::Shutdown { .. }))?;
    let shutdown = cmds.remove(pos)?;
    while let Some(other) = cmds.pop_front() {
        match other {
            Cmd::SendTurn { reply, .. } => {
                let _ = reply.send(closed());
            }
            Cmd::Stop { reply, .. }
            | Cmd::PressCard { reply, .. }
            | Cmd::DeleteChat { reply, .. } => {
                let _ = reply.send(closed());
            }
            Cmd::RefreshModels(reply) => {
                let _ = reply.send(closed());
            }
            Cmd::SelectModel { reply, .. } => {
                let _ = reply.send(closed());
            }
            Cmd::ListChats(reply) => {
                let _ = reply.send(closed());
            }
            Cmd::CleanupInactiveChats { reply, .. } => {
                let _ = reply.send(closed());
            }
            Cmd::SelfTest(reply) => {
                let _ = reply.send(vec![]);
            }
            Cmd::Shutdown { done, .. } => {
                let _ = done.send(());
            }
            Cmd::ShowWindow { reply, .. } => {
                if let Some(tx) = reply {
                    let _ = tx.send(());
                }
            }
            Cmd::Unwatch { .. } | Cmd::Restart => {}
        }
    }
    Some(shutdown)
}

const WATCH_STALL_WARN_GRACE: Duration = Duration::from_secs(6);
const WATCH_STALL_WARN_INTERVAL: Duration = Duration::from_secs(10);
const WATCH_STALL_REOPEN_AFTER: Duration = Duration::from_secs(25);
const WATCH_STALL_ABORT_AFTER: Duration = Duration::from_secs(35);

pub(super) fn should_log_watch_stall(age: Duration, last_warn: Option<Instant>) -> bool {
    age >= WATCH_STALL_WARN_GRACE
        && last_warn.is_none_or(|t| t.elapsed() >= WATCH_STALL_WARN_INTERVAL)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WatchStallAction {
    None,
    ReopenChat,
    AbortZombie,
}

pub(super) fn evaluate_watch_stall_recovery(
    now: Instant,
    user_seen: bool,
    running: bool,
    raw_row_count: usize,
    stall_unseen_since: &mut Option<Instant>,
    stall_last_raw_rows: &mut Option<usize>,
    stall_reopen_attempted: &mut bool,
) -> WatchStallAction {
    if user_seen || running {
        *stall_unseen_since = None;
        *stall_last_raw_rows = None;
        *stall_reopen_attempted = false;
        return WatchStallAction::None;
    }
    if *stall_last_raw_rows != Some(raw_row_count) {
        *stall_unseen_since = Some(now);
        *stall_last_raw_rows = Some(raw_row_count);
        return WatchStallAction::None;
    }
    let started = *stall_unseen_since.get_or_insert(now);
    let stalled_for = now.saturating_duration_since(started);
    if !*stall_reopen_attempted && stalled_for >= WATCH_STALL_REOPEN_AFTER {
        *stall_reopen_attempted = true;
        return WatchStallAction::ReopenChat;
    }
    if *stall_reopen_attempted && stalled_for >= WATCH_STALL_ABORT_AFTER {
        return WatchStallAction::AbortZombie;
    }
    WatchStallAction::None
}

/// Extract the unique `turn="..."` nonce from a `<dsh-turn ... />` header line when present.
pub(super) fn extract_dsh_turn_nonce(text: &str) -> Option<&str> {
    let first_line = text.lines().find(|l| !l.trim().is_empty())?.trim_start();
    if !first_line.starts_with("<dsh-turn ") {
        return None;
    }
    let header_end = first_line.find('>').unwrap_or(first_line.len());
    let header = &first_line[..header_end];
    let key = "turn=\"";
    let start = header.find(key)? + key.len();
    let rest = &header[start..];
    let end = rest.find('"')?;
    let nonce = rest[..end].trim();
    if nonce.is_empty() {
        None
    } else {
        Some(nonce)
    }
}

/// Locate the `Row::User` anchoring the current turn, strictly after `prior_user_rows`
/// (supporting empty-text pure-image turns and preventing same-prefix matches on previous turns).
pub(super) fn find_target_user_row_index(
    rows: &[Row],
    expect: &str,
    prior_user_rows: usize,
    prior_raw_rows: usize,
    raw_row_count: usize,
    limit: usize,
    allow_truncated_fallback: bool,
) -> Option<usize> {
    // Every DSH turn carries a fresh unique `turn="..."` nonce in its `<dsh-turn ... />` header.
    // Matching by that nonce is immune to `prior_user_rows`/`prior_raw_rows` drift and
    // NSTableView row virtualization evicting older rows from the top of the transcript.
    if let Some(want_nonce) = extract_dsh_turn_nonce(expect) {
        return rows.iter().rposition(|r| match r {
            Row::User(t) => extract_dsh_turn_nonce(t) == Some(want_nonce),
            _ => false,
        });
    }

    let expect_norm = norm(expect);
    let expect_head: String = expect_norm.chars().take(120).collect();
    let window_complete = raw_row_count <= limit;

    let matches_text = |t: &str| -> bool {
        if expect_head.is_empty() {
            return true;
        }
        let n = norm(t);
        if n.is_empty() {
            return false;
        }
        let n_head: String = n.chars().take(120).collect();
        n.starts_with(&expect_head)
            || (n_head.chars().count() >= 16 && expect_norm.starts_with(&n_head))
    };

    if window_complete {
        let mut user_ordinal = 0usize;
        let mut matched = None;
        for (idx, row) in rows.iter().enumerate() {
            if let Row::User(t) = row {
                let ord = user_ordinal;
                user_ordinal += 1;
                if ord >= prior_user_rows && matches_text(t) {
                    matched = Some(idx);
                }
            }
        }
        return matched;
    }

    if !allow_truncated_fallback || raw_row_count <= prior_raw_rows {
        return None;
    }
    rows.iter().rposition(|r| match r {
        Row::User(t) => matches_text(t),
        _ => false,
    })
}
