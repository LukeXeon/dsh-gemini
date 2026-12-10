use super::*;

impl Worker {
    pub(super) fn should_hide(&self) -> bool {
        self.keep_hidden && !self.status.show_window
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
        self.cache.schema_version = RUNTIME_CACHE_SCHEMA_VERSION;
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
        if !hide {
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
        self.sync_hide_guard();
        if !self.should_hide() {
            return;
        }
        if self.vdisp.is_active() {
            app::park_on_virtual_display(&self.vdisp, &self.saved_window_pos);
        } else {
            app::park_and_hide(&self.saved_window_pos);
        }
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
                } else if self.watches.len() >= 2 {
                    Duration::from_millis(220)
                } else if self.watches.len() == 1 {
                    Duration::from_millis(300)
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

                while let Some(cmd) = cmds.pop_front() {
                    if self.handle(cmd) {
                        return true;
                    }
                    while let Ok(c) = self.rx.try_recv() {
                        cmds.push_back(c);
                    }
                    if self.ready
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
            self.maybe_run_idle_background_slices();
            return;
        }

        // Active multi-session scheduling:
        self.idle_since = None;
        self.quota_dirty = true;

        let entries = self.d.sidebar();
        let slice_elapsed = self.slice_started_at.elapsed();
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
            // Interleave 1 non-session slice (1 pending chat cleanup OR 1 due quota read) cleanly
            // at quantum boundaries (even when only 1 session is active) so neither starves.
            if !self.step_cleanup_slice() && self.is_quota_slice_due(true) {
                self.run_quota_slice();
            }
        }

        let displayed = entries
            .iter()
            .find(|e| e.selected)
            .map(|e| e.chat_id.as_str());
        let on_target = if displayed == Some(target_cid.as_str()) {
            true
        } else {
            self.d.open_chat(&target_cid).is_ok()
        };

        if on_target {
            self.finish_slice(format!("observe:{target_cid}"));
            self.observe(&target_cid, &entries);
            if rotated {
                self.emit_status();
            }
        } else if let Some(w) = self.watches.get_mut(&target_cid) {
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
        let expect = norm(&w.expect);
        let expect_head: String = expect.chars().take(120).collect();
        let watch_age = w.since.elapsed();
        let Ok(pane) = self.d.pane() else {
            if ax::was_api_disabled() && !ax::is_trusted() {
                self.status.ax_trusted = false;
                self.set_phase(
                    DriverPhase::NeedsAccessibility,
                    Some("辅助功能权限已失效，请在系统设置中重新授权".into()),
                );
            }
            return;
        };
        let sidebar_entry = entries.iter().find(|e| e.chat_id == chat_id);
        let sidebar_badge = sidebar_entry.and_then(|e| e.badge.as_ref());
        let running = pane.stop.is_some() || matches!(sidebar_badge, Some(Badge::InProgress));
        let find_user_idx = |slice: &[Row]| -> Option<usize> {
            slice.iter().rposition(|r| match r {
                Row::User(t) => {
                    let n = norm(t);
                    if n.is_empty() || expect_head.is_empty() {
                        return false;
                    }
                    let n_head: String = n.chars().take(120).collect();
                    n.starts_with(&expect_head)
                        || (n_head.chars().count() >= 16 && expect.starts_with(&n_head))
                }
                _ => false,
            })
        };
        let mut rows = match self.d.transcript_from(&pane, 12) {
            Ok(r) => r,
            Err(_) => return,
        };
        let mut user_idx = find_user_idx(&rows);
        if user_idx.is_none() && rows.len() >= 12 {
            if let Ok(wider) = self.d.transcript_from(&pane, 24) {
                user_idx = find_user_idx(&wider);
                rows = wider;
            }
        }
        let (user_seen, row) = match user_idx {
            Some(i) => (
                true,
                crate::gemini::ui::merge_assistant_rows(rows[i + 1..].iter().filter_map(
                    |r| match r {
                        Row::Assistant(a) => Some(a),
                        _ => None,
                    },
                )),
            ),
            None => (false, None),
        };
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
        let finished_settling = !running && row.as_ref().is_some_and(|r| r.finished);
        let min_reemit = if finished_settling {
            Duration::from_millis(250)
        } else {
            Duration::from_secs(5)
        };
        if h == w.last_hash && w.last_emit.elapsed() < min_reemit {
            return;
        }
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
