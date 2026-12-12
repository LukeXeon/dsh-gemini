use super::*;

pub(super) fn merge_quota_details(
    existing: Option<&QuotaDetails>,
    incoming: QuotaDetails,
) -> (QuotaDetails, bool) {
    if incoming.error.is_some() && incoming.pools.is_empty() {
        if let Some(prev) =
            existing.filter(|p| !p.pools.is_empty() || p.credits_remaining.is_some())
        {
            let mut preserved = prev.clone();
            preserved.error = incoming.error;
            return (preserved, true);
        }
    }
    (incoming, false)
}

impl Worker {
    pub(super) fn bootstrap(&mut self) {
        if let Some(t) = self.last_error_at {
            if t.elapsed() < Duration::from_secs(8) {
                return;
            }
        }
        self.bootstrap_step();
        self.last_error_at = (self.status.phase == DriverPhase::Error).then(Instant::now);
    }

    pub(super) fn cache_matches_current_app(&self) -> bool {
        if self.cache.models.is_empty()
            || self.cache.version.is_none()
            || self.cache.version != self.status.version
            || self.cache.ui_language != self.status.ui_language
        {
            return false;
        }
        if let Some(sel) = self.d.sel.as_ref() {
            let normalized = sel.normalize_task_models(&self.cache.models);
            if normalized.is_empty() || normalized != self.cache.models {
                return false;
            }
        }
        true
    }

    pub(super) fn bootstrap_step(&mut self) {
        if self.d.app_path.is_none() {
            self.d.app_path = app::app_path();
            self.status.installed = self.d.app_path.is_some();
            if self.d.app_path.is_none() {
                self.set_phase(
                    DriverPhase::GeminiMissing,
                    Some("没有找到 Gemini.app。请先安装 Gemini 桌面版。".into()),
                );
                return;
            }
            self.status.version = self.d.app_path.as_deref().and_then(app::version);
        }
        self.status.ax_trusted = ax::is_trusted();
        if !self.status.ax_trusted {
            if !self.prompted_trust {
                self.prompted_trust = true;
                ax::prompt_trust();
            }
            self.set_phase(
                DriverPhase::NeedsAccessibility,
                Some("DeepGemini 需要“辅助功能”权限来操作 Gemini。请在“系统设置 › 隐私与安全性 › 辅助功能”中授权。".into()),
            );
            return;
        }
        if self.restart_needed && app::is_running() {
            self.set_phase(
                DriverPhase::Launching,
                Some("正在重启 Gemini 以加载 DSH MCP 工具…".into()),
            );
            app::quit(Duration::from_secs(8));
            std::thread::sleep(Duration::from_millis(800));
        }
        self.restart_needed = false;
        if !app::is_running() {
            if let Some(t) = self.last_launch_attempt {
                if t.elapsed() < Duration::from_secs(5) {
                    return;
                }
            }
            self.last_launch_attempt = Some(Instant::now());
            self.missing_input_since = None;
            self.set_phase(DriverPhase::Launching, Some("正在后台启动 Gemini…".into()));
            if let Err(e) = app::launch_hidden() {
                self.set_phase(DriverPhase::Error, Some(e));
                return;
            }
            let ok = wait_for(Duration::from_secs(40), Duration::from_millis(120), || {
                if !self.d.attach() {
                    return None;
                }
                // Attach AXObserver as soon as Gemini spawns a PID so startup window creation
                // or self-activation is intercepted immediately rather than seconds later.
                self.sync_hide_guard();
                if self.d.main_window().is_some() {
                    self.park_and_hide_if_needed();
                    Some(())
                } else {
                    None
                }
            });
            if ok.is_none() {
                self.set_phase(
                    DriverPhase::Error,
                    Some("Gemini 启动后没有出现主窗口".into()),
                );
                return;
            }
            std::thread::sleep(Duration::from_millis(600));
        }
        if !self.d.attach() {
            return;
        }
        self.park_and_hide_if_needed();
        if self.d.sel.is_none() {
            if let Err(e) = self.d.load_selectors() {
                self.set_phase(DriverPhase::Error, Some(e.to_string()));
                return;
            }
            self.status.ui_language = self.d.sel.as_ref().map(|s| s.lang().to_string());
        }
        let mut pane = match self.d.pane() {
            Ok(p) => p,
            Err(_) => {
                match app::screen_session_state() {
                    app::ScreenSessionState::Locked => {
                        self.set_phase(
                            DriverPhase::Launching,
                            Some("macOS 已锁屏，辅助功能暂时不可用，解锁后自动恢复".into()),
                        );
                        return;
                    }
                    app::ScreenSessionState::DetachedFromConsole => {
                        self.set_phase(
                            DriverPhase::Launching,
                            Some("当前桌面会话未附着控制台，辅助功能暂时不可用".into()),
                        );
                        return;
                    }
                    app::ScreenSessionState::Active => {}
                }
                if ax::was_api_disabled() && !ax::is_trusted() {
                    self.status.ax_trusted = false;
                    self.set_phase(
                        DriverPhase::NeedsAccessibility,
                        Some("辅助功能权限已失效，请在系统设置中重新授权".into()),
                    );
                    return;
                }
                let message = if self.d.main_window().is_none() {
                    "Gemini 没有打开的主窗口，正在后台重新打开…"
                } else {
                    "等待 Gemini 主窗口…"
                };
                self.set_phase(DriverPhase::Launching, Some(message.into()));
                self.reopen_missing_main_window();
                return;
            }
        };
        if !pane.login_needed && pane.input.is_none() {
            if let Some(hydrated) = wait_for(
                Duration::from_millis(2500),
                Duration::from_millis(180),
                || {
                    let p = self.d.pane().ok()?;
                    (p.login_needed || p.input.is_some()).then_some(p)
                },
            ) {
                pane = hydrated;
            }
        }
        let missing_elapsed = if !pane.login_needed && pane.input.is_none() {
            self.missing_input_since
                .get_or_insert_with(Instant::now)
                .elapsed()
        } else {
            self.missing_input_since = None;
            Duration::ZERO
        };
        match classify_composer_readiness(
            pane.login_needed,
            pane.input.is_some(),
            missing_elapsed,
            COMPOSER_HYDRATION_GRACE,
        ) {
            ComposerReadiness::Ready => {}
            ComposerReadiness::Hydrating => {
                self.set_phase(
                    DriverPhase::Launching,
                    Some("正在等待 Gemini 界面加载完成…".into()),
                );
                return;
            }
            ComposerReadiness::NeedsLogin => {
                self.set_phase(
                    DriverPhase::NeedsLogin,
                    Some("Gemini 尚未登录。请显示 Gemini 窗口完成登录。".into()),
                );
                return;
            }
        }
        if let Some(tier) = pane.account_tier {
            self.status.account_tier = Some(tier);
        }
        self.park_and_hide_if_needed();
        if !self.models_loaded {
            if self.cache_matches_current_app() && pane.model.is_some() {
                self.status.models = self.cache.models.clone();
                let pane_task_model = matches!(pane.mode_task, Some((_, true)))
                    .then_some(pane.model.as_ref())
                    .flatten()
                    .and_then(|(_, m)| self.normalize_observed_task_model(m))
                    .filter(|m| self.status.models.contains(m));
                self.status.current_model = pane_task_model
                    .or_else(|| {
                        self.cache
                            .current_model
                            .as_deref()
                            .and_then(|m| self.normalize_observed_task_model(m))
                            .filter(|m| self.status.models.contains(m))
                    })
                    .or_else(|| self.status.models.first().cloned());
                self.status.task_mode_available = Some(true);
                self.models_loaded = true;
            } else {
                self.set_phase(
                    DriverPhase::Starting,
                    Some("正在等待 Gemini 加载账号并自动同步模型列表…".into()),
                );
                match self.load_models() {
                    Ok(()) => {}
                    Err(e) => {
                        self.status.task_mode_available = Some(false);
                        self.set_phase(DriverPhase::Error, Some(e));
                        return;
                    }
                }
            }
        }
        self.quota_dirty = true;
        // Honor recent cache timestamps on hot reload. Opening Settings
        // immediately at startup can activate Gemini over the user's editor.
        if let Some(q) = &self.status.quota_details {
            let age = now_ms().saturating_sub(q.synced_at_ms);
            if q.error.is_none() && age >= 0 && age < QUOTA_IDLE_REFRESH_INTERVAL.as_millis() as i64
            {
                self.last_quota_sync =
                    Instant::now().checked_sub(Duration::from_millis(age as u64));
                self.quota_dirty = false;
            }
        }
        let now = Instant::now();
        self.ready = true;
        self.ready_since = Some(now);
        self.idle_since = Some(now);
        self.status.phase = DriverPhase::Ready;
        self.status.message = None;
        self.finish_slice("idle");
        self.refresh_passive_snapshot();
        self.emit_status();
    }

    pub(super) fn load_models(&mut self) -> Result<(), String> {
        let already_empty_zero_state = self
            .d
            .pane()
            .ok()
            .map(|p| {
                p.stop.is_none()
                    && p.input.is_some()
                    && p.mode_task.is_some()
                    && (matches!(p.mode_task, Some((_, true))) || p.input_value.trim().is_empty())
            })
            .unwrap_or(false);
        if !already_empty_zero_state {
            self.d.press_new_chat().map_err(|e| e.to_string())?;
        }
        if self.d.ensure_task_mode().is_err() {
            return Err("当前 Gemini 账号无法使用任务模式（新对话里没有“任务”选项）。DeepGemini 依赖任务模式工作。".into());
        }
        self.status.task_mode_available = Some(true);
        let models = self.d.list_models().map_err(|e| e.to_string())?;
        self.status.models = models;
        self.status.current_model = self
            .d
            .current_model()
            .and_then(|m| self.normalize_observed_task_model(&m))
            .filter(|m| self.status.models.contains(m))
            .or_else(|| self.status.models.first().cloned());
        self.status.models_synced_at_ms = Some(now_ms());
        self.models_loaded = true;
        self.models_dirty = false;
        self.finish_slice("modelSync");
        self.persist_cache();
        Ok(())
    }

    /// With the limit reached Gemini still accepts the typed message, then refuses the turn and
    /// leaves a chat that only shows its usage-limit error. Refuse before typing instead, re-reading
    /// Usage Limits first when the last read is stale.
    pub(super) fn quota_refusal(&mut self) -> Option<String> {
        if self.status.quota != QuotaState::Exhausted {
            return None;
        }
        let synced_recently = |w: &Self| {
            w.last_quota_sync
                .is_some_and(|t| t.elapsed() < QUOTA_REFUSAL_MAX_AGE)
        };
        if !synced_recently(self) {
            self.set_phase(DriverPhase::Busy, Some("正在确认 Gemini 额度…".into()));
            self.run_quota_slice();
            self.set_phase(DriverPhase::Ready, None);
        }
        send_refusal_message(
            self.status.quota,
            synced_recently(self),
            self.status.quota_details.as_ref(),
        )
    }

    pub(super) fn sync_models_slice(&mut self) -> Result<Vec<String>, String> {
        self.load_models().map(|_| self.status.models.clone())
    }

    pub(super) fn run_quota_slice(&mut self) {
        self.last_quota_attempt = Some(Instant::now());
        let park = self.should_hide();
        let vd = park.then_some(&self.vdisp);
        match self.d.read_usage_limits(vd, park) {
            Ok(details) => {
                let valid = details.error.is_none()
                    && (!details.pools.is_empty() || details.credits_remaining.is_some());
                if valid {
                    self.quota_dirty = false;
                    self.last_quota_sync = Some(Instant::now());
                }
                let (merged, preserved_existing) =
                    merge_quota_details(self.status.quota_details.as_ref(), details);
                self.status.quota_details = Some(merged);
                let (pe, pl) = self
                    .d
                    .pane()
                    .map(|p| (p.quota_exhausted, p.quota_low))
                    .unwrap_or((false, false));
                let computed = self.compute_quota_state(pe, pl);
                if !preserved_existing || computed != QuotaState::Ok {
                    self.status.quota = computed;
                }
                self.finish_slice("quotaSync");
                self.park_and_hide_if_needed();
                self.persist_cache();
                self.emit_status();
            }
            Err(e) => {
                log::debug!("quota slice deferred: {e}");
                self.finish_slice("quotaSync");
                if self.status.quota_details.is_none() {
                    self.status.quota_details = Some(crate::types::QuotaDetails {
                        synced_at_ms: now_ms(),
                        error: Some(e.to_string()),
                        ..Default::default()
                    });
                    self.emit_status();
                }
                self.park_and_hide_if_needed();
            }
        }
    }

    /// Execute at most ONE chat deletion per scheduler slice so batch cleanup never stalls active sessions.
    pub(super) fn step_cleanup_slice(&mut self) -> bool {
        let Some(mut job) = self.cleanup_job.take() else {
            return false;
        };
        while let Some(cid) = job.queue.pop_front() {
            if self.watches.contains_key(&cid) {
                continue;
            }
            if self.delete_chat_guarded(&cid).is_ok() {
                job.deleted += 1;
                self.forget_dsh_chat_id(&cid);
            }
            self.finish_slice(format!("cleanupChat:{cid}"));
            break;
        }
        if job.queue.is_empty() {
            self.refresh_passive_snapshot();
            self.emit_status();
            let _ = job.reply.send(Ok(job.deleted));
        } else {
            self.cleanup_job = Some(job);
            self.emit_status();
        }
        true
    }

    pub(super) fn not_ready_err(&self) -> String {
        format!(
            "Gemini 尚未就绪：{}",
            self.status
                .message
                .clone()
                .unwrap_or_else(|| format!("{:?}", self.status.phase))
        )
    }

    /// Read-only snapshot (~40ms) updating sidebar chats, active confirmation card, account tier,
    /// MCP config health, and all 12 end-to-end health checks without clicking anything.
    pub(super) fn refresh_passive_snapshot(&mut self) -> bool {
        let now = now_ms();
        let running = self.d.attach();
        let entries = if running && self.d.sel.is_some() {
            self.d.sidebar()
        } else {
            vec![]
        };

        let chats: Vec<ChatSummary> = entries
            .iter()
            .map(|e| ChatSummary {
                chat_id: e.chat_id.clone(),
                title: e.title.clone(),
                badge: e.badge.as_ref().map(Badge::key_str).map(str::to_string),
                badge_text: e.badge_text.clone(),
                selected: e.selected,
                watched: self.watches.contains_key(&e.chat_id),
                managed_by_dsh: self.watches.contains_key(&e.chat_id)
                    || self.cache.dsh_chat_ids.iter().any(|id| id == &e.chat_id),
            })
            .collect();

        let mut pane_res = self.d.pane();
        if running && pane_res.is_err() && self.reopen_missing_main_window() {
            pane_res = self.d.pane();
        }
        if pane_res.is_ok() {
            self.missing_window_since = None;
        }
        let mut login_lost = false;
        let selected_entry = entries.iter().find(|e| e.selected);
        let selected_is_watched = selected_entry
            .map(|e| self.watches.contains_key(&e.chat_id))
            .unwrap_or(false);
        if let Ok(ref p) = pane_res {
            if p.login_needed {
                login_lost = true;
            }
            if let Some(ref tier) = p.account_tier {
                self.status.account_tier = Some(tier.clone());
            }
            let is_zero_state_task = matches!(p.mode_task, Some((_, true)));
            let is_zero_state_ask =
                matches!(p.mode_ask, Some((_, true))) || matches!(p.mode_task, Some((_, false)));
            if !is_zero_state_ask {
                if let Some((_, ref m)) = p.model {
                    if let Some(norm) = self.normalize_observed_task_model(m) {
                        if is_zero_state_task {
                            if !self.status.models.is_empty() && !self.status.models.contains(&norm)
                            {
                                self.models_dirty = true;
                            }
                            self.status.current_model = Some(norm);
                        } else if selected_is_watched && self.status.models.contains(&norm) {
                            self.status.current_model = Some(norm);
                        }
                    }
                }
            }
            self.status.quota = self.compute_quota_state(p.quota_exhausted, p.quota_low);

            if self.watches.is_empty() {
                self.status.active_card = self.d.active_card_from(p).and_then(|c| {
                    let entry = selected_entry?;
                    Some(card_to_snapshot(
                        &entry.chat_id,
                        Some(entry.title.clone()),
                        &c,
                    ))
                });
            }
        }

        let health = self.build_health_items(running, pane_res.as_ref().ok(), &entries);
        let mcp_cfg = Some(setup::inspect_registration(DEFAULT_SERVER_NAME));

        let changed = self.status.chats != chats
            || self.status.selftest != health
            || self.status.mcp_config != mcp_cfg;

        self.status.chats = chats;
        self.status.chats_synced_at_ms = Some(now);
        self.status.selftest = health;
        self.status.health_synced_at_ms = Some(now);
        self.status.mcp_config = mcp_cfg;
        self.last_status_refresh = Instant::now();

        if login_lost {
            self.handle_login_lost();
            return false;
        }
        changed
    }

    pub(super) fn handle_login_lost(&mut self) {
        self.ready = false;
        self.watches.clear();
        self.watch_order.clear();
        if let Some(job) = self.cleanup_job.take() {
            let _ = job.reply.send(Ok(job.deleted));
        }
        self.status.active_card = None;
        let _ = self.tx.send(Event::DriverReset {
            reason: "Gemini 已退出登录，请重新登录".into(),
        });
        self.set_phase(
            DriverPhase::NeedsLogin,
            Some("Gemini 已退出登录。请显示 Gemini 窗口重新登录。".into()),
        );
    }

    /// Gemini keeps running after its last window closes (the user closed it, or it went away
    /// with a display change), and without a main window nothing can be sent or read. After a
    /// short grace, ask Gemini to reopen one and park it like any other new window.
    /// Returns true once a main window is back.
    pub(super) fn reopen_missing_main_window(&mut self) -> bool {
        // A missing AX window before the user grants access is not evidence
        // that Gemini closed its window. Never bring it forward in this state.
        if !self.status.ax_trusted || !ax::is_trusted() || self.d.main_window().is_some() {
            self.missing_window_since = None;
            return false;
        }
        let since = *self.missing_window_since.get_or_insert_with(Instant::now);
        if since.elapsed() < MISSING_WINDOW_GRACE
            || self
                .last_window_reopen
                .is_some_and(|t| t.elapsed() < WINDOW_REOPEN_BACKOFF)
        {
            return false;
        }
        self.last_window_reopen = Some(Instant::now());
        log::warn!("Gemini is running without a main window; asking it to reopen one");
        if let Err(e) = app::reopen_main_window() {
            log::warn!("{e}");
            return false;
        }
        let reopened = wait_for(Duration::from_secs(3), Duration::from_millis(120), || {
            self.d.main_window().map(|_| ())
        })
        .is_some();
        if reopened {
            self.missing_window_since = None;
            self.park_and_hide_if_needed();
        }
        reopened
    }

    pub(super) fn build_health_items(
        &self,
        running: bool,
        pane_opt: Option<&ChatPane>,
        entries: &[SidebarEntry],
    ) -> Vec<SelfTestItem> {
        let mut v = Vec::with_capacity(12);
        let mut push = |name: &str, ok: bool, detail: String| {
            v.push(SelfTestItem {
                name: name.into(),
                ok,
                detail,
            })
        };
        let trusted = ax::is_trusted();
        push(
            "辅助功能权限",
            trusted && !ax::was_api_disabled(),
            if !trusted {
                "未授权".into()
            } else if ax::was_api_disabled() {
                "AX 服务暂时不可用（kAXErrorAPIDisabled）".into()
            } else {
                "已授权".into()
            },
        );
        let session_state = app::screen_session_state();
        push(
            "桌面会话 / 锁屏状态",
            session_state == app::ScreenSessionState::Active,
            match session_state {
                app::ScreenSessionState::Active => "已解锁（控制台会话活跃）".into(),
                app::ScreenSessionState::Locked => "已锁屏（锁屏期间 AX 不可用）".into(),
                app::ScreenSessionState::DetachedFromConsole => {
                    "桌面会话未附着控制台（WindowServer 降级）".into()
                }
            },
        );
        push(
            "Gemini 已安装",
            self.d.app_path.is_some(),
            self.d
                .app_path
                .as_ref()
                .map(|p| {
                    format!(
                        "{}（{}）",
                        p.display(),
                        self.status.version.clone().unwrap_or_default()
                    )
                })
                .unwrap_or_else(|| "未找到".into()),
        );
        let vd_detail = match self.vdisp.bounds() {
            Some(b) => format!("已启用（{:.0}×{:.0} @ {:.0},{:.0}）", b.w, b.h, b.x, b.y),
            None => "未启用（回退模式）".into(),
        };
        push("虚拟显示器", self.vdisp.is_active(), vd_detail);
        push(
            "Gemini 正在运行",
            running,
            if running {
                if self.vdisp.is_active() {
                    if app::is_on_virtual_display(&self.vdisp) {
                        "已隔离在虚拟显示器".into()
                    } else {
                        "主屏临时可见".into()
                    }
                } else if app::is_hidden() {
                    "后台已隐藏".into()
                } else {
                    "主屏可见".into()
                }
            } else {
                "未运行".into()
            },
        );
        match pane_opt {
            Some(p) => {
                push(
                    "输入框",
                    p.input.is_some(),
                    if p.input.is_some() {
                        "就绪".into()
                    } else {
                        "未找到".into()
                    },
                );
                push(
                    "模型选择器",
                    p.model.is_some(),
                    p.model
                        .as_ref()
                        .map(|m| m.1.clone())
                        .or_else(|| self.status.current_model.clone())
                        .unwrap_or_default(),
                );
                let (send_stop_ok, send_stop_detail) = if p.stop.is_some() {
                    (true, "停止按钮可见（运行中）".into())
                } else if p.send.is_some() {
                    (true, "发送按钮可见".into())
                } else if p.input.is_some() && p.input_value.trim().is_empty() {
                    (true, "空闲（输入内容后显示发送按钮）".into())
                } else {
                    (false, "未找到发送或停止按钮".into())
                };
                push("发送/停止按钮", send_stop_ok, send_stop_detail);
                push(
                    "登录状态",
                    !p.login_needed,
                    if p.login_needed {
                        "需要登录".into()
                    } else {
                        "已登录".into()
                    },
                );
            }
            None => push(
                "Gemini 主窗口",
                false,
                if !running {
                    "Gemini 未运行".into()
                } else if self.d.main_window().is_none() {
                    "没有打开的主窗口，正在后台重新打开".into()
                } else {
                    "未读取到主窗口面板".into()
                },
            ),
        }
        let sidebar_visible = running && self.d.has_visible_sidebar();
        push(
            "侧栏对话列表",
            sidebar_visible,
            if !running {
                "Gemini 未运行".into()
            } else if !sidebar_visible {
                "边栏已收起（发消息时将自动展开）".into()
            } else {
                format!("{} 个对话", entries.len())
            },
        );
        push(
            "任务模式",
            self.status.task_mode_available == Some(true),
            match self.status.task_mode_available {
                Some(true) => "可用".into(),
                Some(false) => "不可用".into(),
                None => "未检测".into(),
            },
        );
        push(
            "模型列表",
            !self.status.models.is_empty(),
            self.status.models.join("、"),
        );
        v
    }

    pub(super) fn is_quota_slice_due(&self) -> bool {
        if self.status.show_window {
            return false;
        }
        let backoff_ok = self
            .last_quota_attempt
            .map(|t| t.elapsed() >= QUOTA_RETRY_BACKOFF)
            .unwrap_or(true);
        if !backoff_ok {
            return false;
        }
        let idle_elapsed = self
            .idle_since
            .map(|t| t.elapsed())
            .unwrap_or(Duration::ZERO);
        if idle_elapsed < QUOTA_IDLE_GRACE {
            return false;
        }
        if self.quota_dirty {
            return true;
        }
        self.last_quota_sync
            .map(|t| t.elapsed() >= QUOTA_IDLE_REFRESH_INTERVAL)
            .unwrap_or(true)
    }

    pub(super) fn record_dsh_chat_id(&mut self, chat_id: &str) {
        const MAX_DSH_CHAT_IDS: usize = 200;
        if chat_id.is_empty() {
            return;
        }
        if let Some(pos) = self.cache.dsh_chat_ids.iter().position(|id| id == chat_id) {
            if pos + 1 == self.cache.dsh_chat_ids.len() {
                return;
            }
            self.cache.dsh_chat_ids.remove(pos);
        }
        self.cache.dsh_chat_ids.push(chat_id.to_string());
        if self.cache.dsh_chat_ids.len() > MAX_DSH_CHAT_IDS {
            let excess = self.cache.dsh_chat_ids.len() - MAX_DSH_CHAT_IDS;
            self.cache.dsh_chat_ids.drain(0..excess);
        }
        self.persist_cache();
    }

    pub(super) fn forget_dsh_chat_id(&mut self, chat_id: &str) {
        let before = self.cache.dsh_chat_ids.len();
        self.cache.dsh_chat_ids.retain(|id| id != chat_id);
        if self.cache.dsh_chat_ids.len() != before {
            self.persist_cache();
        }
    }

    pub(super) fn maybe_run_idle_background_slices(&mut self) {
        if self.step_cleanup_slice() {
            return;
        }
        if self.status.show_window || !self.watches.is_empty() {
            return;
        }
        if let Ok(p) = self.d.pane() {
            if p.stop.is_some()
                || p.login_needed
                || p.input.is_none()
                || !p.input_value.is_empty()
                || p.composer_attachments > 0
                || self.status.active_card.is_some()
            {
                return;
            }
        } else {
            return;
        }

        // Keep cached usage during active typing. A parked settings window can
        // be reloaded without opening a new window; exhausted quota is still
        // checked synchronously by quota_refusal before a send.
        if self.is_quota_slice_due()
            && (self.d.settings_window().is_some() || crate::gemini::skylight::input_is_idle())
        {
            self.run_quota_slice();
            return;
        }

        let idle_elapsed = self
            .idle_since
            .map(|t| t.elapsed())
            .unwrap_or(Duration::ZERO);
        let models_due = if self.models_dirty {
            self.last_models_attempt
                .map(|t| t.elapsed() >= MODELS_RETRY_BACKOFF)
                .unwrap_or(true)
        } else {
            // Refresh on observed changes, startup and explicit requests only.
            false
        };

        if idle_elapsed >= MODELS_IDLE_GRACE
            && models_due
            && crate::gemini::skylight::input_is_idle()
        {
            self.last_models_attempt = Some(Instant::now());
            if let Ok(models) = self.sync_models_slice() {
                log::info!("time-sliced model sync completed ({} models)", models.len());
                self.park_and_hide_if_needed();
                self.emit_status();
            }
        }
    }
}
