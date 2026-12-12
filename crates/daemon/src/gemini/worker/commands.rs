use super::*;

impl Worker {
    pub(super) fn clear_active_card_for_chat(&mut self, chat_id: &str) {
        if self
            .status
            .active_card
            .as_ref()
            .is_some_and(|c| c.chat_id == chat_id)
        {
            self.status.active_card = None;
        }
    }

    /// Returns true on shutdown.
    pub(super) fn handle(&mut self, cmd: Cmd) -> bool {
        match cmd {
            Cmd::SendTurn {
                turn_id,
                chat_id,
                text,
                images,
                model,
                cancel,
                mut submitted_tx,
                reply,
            } => {
                if cancel.load(Ordering::Acquire) {
                    let _ = reply.send(Ok(SendTurnOutcome {
                        submitted: false,
                        chat_id,
                        stopped: true,
                    }));
                    return false;
                }
                if !self.ready {
                    let _ = reply.send(Err(self.not_ready_err()));
                    return false;
                }
                let connection = setup::inspect_registration(DEFAULT_SERVER_NAME);
                if text.starts_with("<dsh-turn sid=")
                    && !connection.registered
                    && connection.configured_url.is_some()
                {
                    let message = connection
                        .error
                        .unwrap_or_else(|| "正在关联 Gemini 本地 MCP，请稍后重试".into());
                    let _ = reply.send(Err(message));
                    return false;
                }
                if let Some(message) = self.quota_refusal() {
                    log::warn!("refusing send: Gemini usage limit reached");
                    let _ = reply.send(Err(message));
                    return false;
                }
                self.idle_since = None;
                self.quota_dirty = true;
                self.set_phase(DriverPhase::Busy, Some("正在分时调度发送消息…".into()));
                let requested_model = model
                    .as_deref()
                    .and_then(|m| self.resolve_requested_task_model(m));
                let fallback_current = self
                    .status
                    .current_model
                    .as_deref()
                    .and_then(|m| self.resolve_requested_task_model(m))
                    .filter(|m| self.status.models.is_empty() || self.status.models.contains(m));
                let effective_new_task_model =
                    requested_model.as_deref().or(fallback_current.as_deref());
                let known_chat_for_submit = chat_id.clone();
                let mut notify_submitted = || {
                    if let Some(stx) = submitted_tx.take() {
                        let _ = stx.send(known_chat_for_submit.clone());
                    }
                };
                let mut prior_user_rows = 0usize;
                let mut prior_raw_rows = 0usize;
                let res = match &chat_id {
                    None => self.d.new_task_cancellable(
                        &text,
                        &images,
                        effective_new_task_model,
                        &cancel,
                        &mut notify_submitted,
                    ),
                    Some(c) => {
                        if let Ok((rows, raw_count)) = self
                            .d
                            .open_chat(c)
                            .and_then(|_| self.d.pane())
                            .and_then(|pane| self.d.transcript_from_with_raw_count(&pane, 48))
                        {
                            prior_user_rows =
                                rows.iter().filter(|r| matches!(r, Row::User(_))).count();
                            prior_raw_rows = raw_count;
                        }
                        self.d.send_in_chat_cancellable(
                            c,
                            &text,
                            &images,
                            requested_model.as_deref(),
                            &cancel,
                            &mut notify_submitted,
                        )
                    }
                };
                if let Some(m) = requested_model.or_else(|| {
                    self.d
                        .current_model()
                        .and_then(|cur| self.normalize_observed_task_model(&cur))
                        .filter(|cur| {
                            self.status.models.is_empty() || self.status.models.contains(cur)
                        })
                }) {
                    self.status.current_model = Some(m);
                }
                self.park_and_hide_if_needed();
                self.set_phase(DriverPhase::Ready, None);
                match res {
                    Ok(outcome) => {
                        if let Some(cid) = outcome.chat_id.as_ref().or(chat_id.as_ref()) {
                            self.record_dsh_chat_id(cid);
                        }
                        if outcome.submitted && !outcome.stopped {
                            if let Some(ref cid) = outcome.chat_id {
                                let watch = Watch::new(turn_id, text)
                                    .with_prior_transcript(prior_user_rows, prior_raw_rows);
                                if let Some(prev) = self.watches.insert(cid.clone(), watch) {
                                    if prev.turn_id != turn_id {
                                        let _ = self.tx.send(Event::TurnSuperseded {
                                            chat_id: cid.clone(),
                                            turn_id: prev.turn_id,
                                        });
                                    }
                                }
                                // Give the newly submitted session the immediate front observation slice.
                                self.watch_order.retain(|x| x != cid);
                                self.watch_order.push_front(cid.clone());
                                self.slice_started_at = Instant::now();
                                self.finish_slice(format!("sendTurn:{cid}"));
                            }
                        } else if self.watches.is_empty() {
                            self.idle_since = Some(Instant::now());
                        }
                        self.refresh_passive_snapshot();
                        self.emit_status();
                        let _ = reply.send(Ok(outcome));
                    }
                    Err(e) => {
                        if self.watches.is_empty() {
                            self.idle_since = Some(Instant::now());
                        }
                        let (banner, upgrade_banner) = self
                            .d
                            .pane()
                            .map(|p| (self.d.usage_limit_shown(&p), p.upgrade_banner))
                            .unwrap_or((false, false));
                        let raw_err = e.to_string();
                        let message = send_failure_message(
                            &raw_err,
                            banner,
                            upgrade_banner,
                            self.status.quota,
                            self.status.quota_details.as_ref(),
                        );
                        if message != raw_err {
                            log::warn!("send failed while quota is exhausted: {e}");
                            self.quota_dirty = true;
                            if banner && self.status.quota != QuotaState::Exhausted {
                                self.status.quota = QuotaState::Exhausted;
                                self.emit_status();
                            }
                        }
                        let _ = reply.send(Err(message));
                    }
                }
            }
            Cmd::Unwatch { chat_id, turn_id } => {
                let should_remove = match (turn_id, self.watches.get(&chat_id)) {
                    (None, Some(_)) => true,
                    (Some(tid), Some(w)) => w.turn_id == tid,
                    _ => false,
                };
                if should_remove {
                    let was_front = self
                        .watch_order
                        .front()
                        .map(|c| c == &chat_id)
                        .unwrap_or(false);
                    self.watches.remove(&chat_id);
                    self.watch_order.retain(|c| c != &chat_id);
                    if was_front {
                        self.slice_started_at = Instant::now();
                    }
                    self.clear_active_card_for_chat(&chat_id);
                    self.quota_dirty = true;
                    if self.watches.is_empty() {
                        self.idle_since = Some(Instant::now());
                        self.current_slice_label = "idle".into();
                    }
                    self.refresh_passive_snapshot();
                    self.emit_status();
                }
            }
            Cmd::Stop {
                chat_id,
                expected_turn_id,
                reply,
            } => {
                let r = if self.ready {
                    let superseded = expected_turn_id.is_some_and(|tid| {
                        self.watches.get(&chat_id).is_some_and(|w| w.turn_id != tid)
                    });
                    if superseded {
                        let _ = reply.send(Ok(()));
                        return false;
                    }
                    let res = self.d.stop(&chat_id).map_err(|e| e.to_string());
                    self.watches.remove(&chat_id);
                    self.watch_order.retain(|c| c != &chat_id);
                    self.clear_active_card_for_chat(&chat_id);
                    self.quota_dirty = true;
                    self.finish_slice(format!("stop:{chat_id}"));
                    if self.watches.is_empty() {
                        self.idle_since = Some(Instant::now());
                    }
                    self.refresh_passive_snapshot();
                    self.emit_status();
                    res
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::PressCard {
                chat_id,
                card_key,
                button_id,
                expected_turn,
                reply,
            } => {
                if let Some(tid) = expected_turn {
                    if card_key.is_empty()
                        || !self.watches.get(&chat_id).is_some_and(|w| {
                            w.turn_id == tid && w.card_seen.as_ref() == Some(&card_key)
                        })
                    {
                        let _ = reply.send(Err("Gemini 确认卡所属轮次已变化".into()));
                        return false;
                    }
                }
                let r = if self.ready {
                    let res = self
                        .d
                        .press_card(&chat_id, &card_key, &button_id)
                        .map_err(|e| e.to_string());
                    if res.is_ok() {
                        self.clear_active_card_for_chat(&chat_id);
                        self.quota_dirty = true;
                        self.finish_slice(format!("pressCard:{chat_id}"));
                        self.emit_status();
                    }
                    res
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::ShowWindow { show, reply } => {
                self.status.show_window = show;
                self.sync_hide_guard();
                if app::is_running() {
                    if show {
                        self.d.close_settings_window();
                        app::restore_to_primary_display(Some(&self.vdisp), &self.saved_window_pos);
                        app::unhide_and_activate();
                    } else {
                        self.park_and_hide_if_needed();
                        if self.watches.is_empty() {
                            self.idle_since = Some(Instant::now());
                        }
                    }
                }
                self.emit_status();
                if let Some(tx) = reply {
                    let _ = tx.send(());
                }
            }
            Cmd::Restart => {
                self.last_error_at = None;
                self.missing_input_since = None;
                self.ready = false;
                self.models_loaded = false;
                self.restart_needed = true;
                self.quota_dirty = true;
                self.d.sel = None;
                self.watches.clear();
                self.watch_order.clear();
                if let Some(job) = self.cleanup_job.take() {
                    let _ = job.reply.send(Ok(job.deleted));
                }
                self.status.active_card = None;
                let _ = self.tx.send(Event::DriverReset {
                    reason: "Gemini 正在重启".into(),
                });
                self.set_phase(DriverPhase::Launching, Some("正在重启 Gemini…".into()));
            }
            Cmd::RefreshModels(reply) => {
                let r = if self.ready {
                    let r = self.sync_models_slice();
                    self.emit_status();
                    r
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::SelectModel { model, reply } => {
                let r = if !self.ready {
                    Err(self.not_ready_err())
                } else if self
                    .d
                    .sel
                    .as_ref()
                    .map(|s| s.is_auto_model(&model))
                    .unwrap_or(false)
                {
                    Err(format!("任务模式不支持模型选项“{model}”"))
                } else {
                    // Time-sliced model selection: always switch on a clean zero-state Task Mode
                    // composer so `remy_` Task Mode defaults (not Ask Mode defaults) are updated.
                    let target_model = self
                        .resolve_requested_task_model(&model)
                        .unwrap_or_else(|| model.clone());
                    let res = match self
                        .d
                        .ensure_zero_state_task_mode()
                        .map_err(|e| e.to_string())
                    {
                        Ok(()) => match self.d.select_model(&target_model) {
                            Ok(chosen) => {
                                let canonical = self
                                    .normalize_observed_task_model(&chosen)
                                    .unwrap_or_else(|| chosen.clone());
                                self.status.current_model = Some(canonical.clone());
                                let is_variant = self
                                    .d
                                    .sel
                                    .as_ref()
                                    .map(|s| {
                                        s.is_auto_model(&canonical)
                                            || s.thinking_variant_base(
                                                &canonical,
                                                &self.status.models,
                                            )
                                            .is_some()
                                    })
                                    .unwrap_or(false);
                                if !is_variant && !self.status.models.contains(&canonical) {
                                    self.status.models.push(canonical.clone());
                                }
                                self.finish_slice(format!("selectModel:{canonical}"));
                                self.persist_cache();
                                Ok(canonical)
                            }
                            Err(e) => Err(e.to_string()),
                        },
                        Err(e) => Err(e),
                    };
                    if let Some(active_cid) = self.watch_order.front().cloned() {
                        let _ = self.d.open_chat(&active_cid);
                    }
                    self.park_and_hide_if_needed();
                    if res.is_ok() {
                        self.emit_status();
                    }
                    res
                };
                let _ = reply.send(r);
            }
            Cmd::ListChats(reply) => {
                let r = if self.d.sel.is_some() && self.d.attach() {
                    let list = self.d.sidebar();
                    self.refresh_passive_snapshot();
                    self.emit_status();
                    Ok(list)
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::DeleteChat { chat_id, reply } => {
                let r = if self.ready {
                    self.watches.remove(&chat_id);
                    self.watch_order.retain(|c| c != &chat_id);
                    self.clear_active_card_for_chat(&chat_id);
                    let res = self.delete_chat_guarded(&chat_id);
                    if res.is_ok() {
                        self.forget_dsh_chat_id(&chat_id);
                    }
                    self.finish_slice(format!("deleteChat:{chat_id}"));
                    self.refresh_passive_snapshot();
                    self.emit_status();
                    res
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::CleanupInactiveChats {
                extra_dsh_chat_ids,
                reply,
            } => {
                if !self.ready {
                    let _ = reply.send(Err(self.not_ready_err()));
                } else if self.cleanup_job.is_some() {
                    let _ = reply.send(Err("已有批量清理任务正在进行中".into()));
                } else {
                    let mut dsh_ids: std::collections::HashSet<&str> =
                        self.cache.dsh_chat_ids.iter().map(String::as_str).collect();
                    for cid in &extra_dsh_chat_ids {
                        if !cid.is_empty() {
                            dsh_ids.insert(cid.as_str());
                        }
                    }
                    let queue: VecDeque<String> = self
                        .d
                        .sidebar()
                        .into_iter()
                        .filter(|e| {
                            dsh_ids.contains(e.chat_id.as_str())
                                && !self.watches.contains_key(&e.chat_id)
                                && !matches!(
                                    e.badge,
                                    Some(Badge::InProgress) | Some(Badge::NeedsAttention)
                                )
                        })
                        .take(20)
                        .map(|e| e.chat_id)
                        .collect();
                    if queue.is_empty() {
                        let _ = reply.send(Ok(0));
                    } else {
                        self.cleanup_job = Some(CleanupJob {
                            queue,
                            deleted: 0,
                            reply,
                        });
                        // Execute the first 1-chat deletion slice right away; remaining slices
                        // interleave with active session observations in `tick()`.
                        self.step_cleanup_slice();
                    }
                }
            }
            Cmd::SelfTest(reply) => {
                self.refresh_passive_snapshot();
                let items = self.status.selftest.clone();
                self.emit_status();
                let _ = reply.send(items);
            }
            Cmd::Shutdown { quit_gemini, done } => {
                self.hide_guard.store(false, Ordering::Release);
                app::set_background_guard_active(false);
                self.observer = None;
                if let Some(job) = self.cleanup_job.take() {
                    let _ = job.reply.send(Ok(job.deleted));
                }
                if quit_gemini {
                    app::quit(Duration::from_secs(6));
                } else {
                    self.d.close_settings_window();
                    app::restore_to_primary_display(Some(&self.vdisp), &self.saved_window_pos);
                }
                let _ = done.send(());
                return true;
            }
        }
        false
    }
}
