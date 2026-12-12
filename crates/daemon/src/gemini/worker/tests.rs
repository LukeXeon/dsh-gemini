use super::*;

#[test]
fn failed_send_under_exhausted_quota_reports_the_quota_failure() {
    let ui_error = "输入框内容没有更新";
    let msg = |err, banner, upgrade, quota| send_failure_message(err, banner, upgrade, quota, None);
    assert!(msg(ui_error, false, false, QuotaState::Exhausted).contains("额度已用完"));
    assert!(msg(ui_error, true, false, QuotaState::Ok).contains("额度已用完"));
    assert!(msg("发送按钮不可用", false, true, QuotaState::Ok).contains("升级套餐"));
    assert_eq!(msg(ui_error, false, false, QuotaState::Low), ui_error);
    assert_eq!(msg(ui_error, false, false, QuotaState::Ok), ui_error);
    // Missing-chat and model errors must NOT be masked so `isMissingChatError` recovery works.
    let missing_chat = "无法在 Gemini 中打开对话 chat_123";
    assert_eq!(
        msg(missing_chat, true, false, QuotaState::Exhausted),
        missing_chat
    );
    let bad_model = "Gemini 里没有名为“foo”的模型";
    assert_eq!(
        msg(bad_model, false, false, QuotaState::Exhausted),
        bad_model
    );
}

#[test]
fn send_is_refused_up_front_only_on_a_recent_read_of_exhausted_pools() {
    use crate::types::QuotaPool;
    let details = |five_hour: u8| QuotaDetails {
        pools: vec![
            QuotaPool {
                kind: QuotaPoolKind::FiveHour,
                title: "当前用量".into(),
                percent_used: five_hour,
                percent_remaining: 100 - five_hour,
                reset_text: Some("重置时间：20:02".into()),
            },
            QuotaPool {
                kind: QuotaPoolKind::Weekly,
                title: "每周限额".into(),
                percent_used: 15,
                percent_remaining: 85,
                reset_text: None,
            },
        ],
        ..Default::default()
    };
    let exhausted = details(100);
    let refusal = send_refusal_message(QuotaState::Exhausted, true, Some(&exhausted)).unwrap();
    assert!(refusal.contains("额度已用完"));
    assert!(refusal.contains("20:02"));
    // A stale read, a failed read, or pools that have reset all let the send through.
    assert!(send_refusal_message(QuotaState::Exhausted, false, Some(&exhausted)).is_none());
    let failed = QuotaDetails {
        error: Some("Usage Limits 没有加载".into()),
        ..exhausted.clone()
    };
    assert!(send_refusal_message(QuotaState::Exhausted, true, Some(&failed)).is_none());
    assert!(send_refusal_message(QuotaState::Exhausted, true, Some(&details(40))).is_none());
    // A banner alone (state Exhausted, pools fine) or no read at all never blocks.
    assert!(send_refusal_message(QuotaState::Exhausted, true, None).is_none());
    assert!(send_refusal_message(QuotaState::Ok, true, Some(&exhausted)).is_none());
}

#[test]
fn zero_topup_credits_with_healthy_subscription_pools_stays_quota_ok() {
    use crate::gemini::worker::runtime::derive_quota_state;
    use crate::types::{quota_exhausted_message, QuotaPool};
    let details = QuotaDetails {
        pools: vec![
            QuotaPool {
                kind: QuotaPoolKind::FiveHour,
                title: "当前用量".into(),
                percent_used: 22,
                percent_remaining: 78,
                reset_text: Some("重置时间：02:02".into()),
            },
            QuotaPool {
                kind: QuotaPoolKind::Weekly,
                title: "每周限额".into(),
                percent_used: 32,
                percent_remaining: 68,
                reset_text: Some("重置时间：12月15日 20:02".into()),
            },
        ],
        credits_remaining: Some(0),
        credits_text: Some("剩余点数：0".into()),
        ..Default::default()
    };
    assert_eq!(
        derive_quota_state(Some(&details), false, false),
        QuotaState::Ok
    );
    assert!(send_refusal_message(QuotaState::Ok, true, Some(&details)).is_none());
    assert!(!quota_exhausted_message(Some(&details)).contains("剩余点数：0"));
}

#[test]
fn round_robin_scheduler_rotates_quantum_and_preempts_urgent_badges() {
    let mut watches = HashMap::new();
    watches.insert("chat_a".to_string(), Watch::new(1, "prompt a".into()));
    watches.insert("chat_b".to_string(), Watch::new(2, "prompt b".into()));
    watches.insert("chat_c".to_string(), Watch::new(3, "prompt c".into()));

    let mut order = VecDeque::from([
        "chat_a".to_string(),
        "chat_b".to_string(),
        "chat_c".to_string(),
    ]);

    let entries_in_progress = vec![
        SidebarEntry {
            chat_id: "chat_a".into(),
            title: "A".into(),
            badge: Some(Badge::InProgress),
            badge_text: None,
            selected: true,
        },
        SidebarEntry {
            chat_id: "chat_b".into(),
            title: "B".into(),
            badge: Some(Badge::InProgress),
            badge_text: None,
            selected: false,
        },
        SidebarEntry {
            chat_id: "chat_c".into(),
            title: "C".into(),
            badge: Some(Badge::InProgress),
            badge_text: None,
            selected: false,
        },
    ];

    // Within quantum: stays on chat_a without unnecessary tab switch.
    let (pick1, rot1) = pick_round_robin_chat(
        &mut order,
        &mut watches,
        &entries_in_progress,
        Duration::from_millis(300),
        OBSERVE_SLICE_QUANTUM,
    )
    .unwrap();
    assert_eq!(pick1, "chat_a");
    assert!(!rot1);

    // Quantum expired: rotates fairly to chat_b, moving chat_a to tail.
    let (pick2, rot2) = pick_round_robin_chat(
        &mut order,
        &mut watches,
        &entries_in_progress,
        OBSERVE_SLICE_QUANTUM + Duration::from_millis(50),
        OBSERVE_SLICE_QUANTUM,
    )
    .unwrap();
    assert_eq!(pick2, "chat_b");
    assert!(rot2);
    assert_eq!(
        order.iter().cloned().collect::<Vec<_>>(),
        vec!["chat_b", "chat_c", "chat_a"]
    );

    // Urgent NeedsAttention on chat_a preempts even before chat_b's quantum expires.
    let mut entries_urgent = entries_in_progress.clone();
    entries_urgent[0].badge = Some(Badge::NeedsAttention);
    let (pick3, rot3) = pick_round_robin_chat(
        &mut order,
        &mut watches,
        &entries_urgent,
        Duration::from_millis(150),
        OBSERVE_SLICE_QUANTUM,
    )
    .unwrap();
    assert_eq!(pick3, "chat_a");
    assert!(rot3);
    assert_eq!(order.front().map(String::as_str), Some("chat_a"));
}

#[test]
fn needs_attention_without_card_respects_preempt_cooldown_preventing_starvation() {
    let mut watches = HashMap::new();
    watches.insert("chat_a".to_string(), Watch::new(1, "prompt a".into()));
    watches.insert("chat_b".to_string(), Watch::new(2, "prompt b".into()));
    watches.insert("chat_c".to_string(), Watch::new(3, "prompt c".into()));

    let mut order = VecDeque::from([
        "chat_b".to_string(),
        "chat_c".to_string(),
        "chat_a".to_string(),
    ]);
    let entries = vec![
        SidebarEntry {
            chat_id: "chat_a".into(),
            title: "A".into(),
            badge: Some(Badge::NeedsAttention),
            badge_text: None,
            selected: false,
        },
        SidebarEntry {
            chat_id: "chat_b".into(),
            title: "B".into(),
            badge: Some(Badge::InProgress),
            badge_text: None,
            selected: true,
        },
        SidebarEntry {
            chat_id: "chat_c".into(),
            title: "C".into(),
            badge: Some(Badge::InProgress),
            badge_text: None,
            selected: false,
        },
    ];

    // First NeedsAttention preempts chat_a to front.
    let (p1, r1) = pick_round_robin_chat(
        &mut order,
        &mut watches,
        &entries,
        Duration::from_millis(100),
        OBSERVE_SLICE_QUANTUM,
    )
    .unwrap();
    assert_eq!(p1, "chat_a");
    assert!(r1);

    // Quantum expires without resolving a card -> rotates fairly to chat_b.
    let (p2, r2) = pick_round_robin_chat(
        &mut order,
        &mut watches,
        &entries,
        OBSERVE_SLICE_QUANTUM,
        OBSERVE_SLICE_QUANTUM,
    )
    .unwrap();
    assert_eq!(p2, "chat_b");
    assert!(r2);

    // Next tick within cooldown: chat_a must NOT immediately re-preempt and starve chat_b.
    let (p3, r3) = pick_round_robin_chat(
        &mut order,
        &mut watches,
        &entries,
        Duration::from_millis(100),
        OBSERVE_SLICE_QUANTUM,
    )
    .unwrap();
    assert_eq!(p3, "chat_b");
    assert!(!r3);

    // After cooldown elapses, chat_a is allowed to preempt again.
    watches.get_mut("chat_a").unwrap().last_attention_preempt =
        Some(Instant::now() - ATTENTION_PREEMPT_COOLDOWN - Duration::from_millis(50));
    let (p4, r4) = pick_round_robin_chat(
        &mut order,
        &mut watches,
        &entries,
        Duration::from_millis(100),
        OBSERVE_SLICE_QUANTUM,
    )
    .unwrap();
    assert_eq!(p4, "chat_a");
    assert!(r4);
}

#[test]
fn merge_quota_details_preserves_existing_valid_pools_on_error_empty_read() {
    use crate::gemini::worker::bootstrap::merge_quota_details;
    use crate::gemini::worker::runtime::derive_quota_state;
    use crate::types::QuotaPool;

    let existing = QuotaDetails {
        pools: vec![QuotaPool {
            kind: QuotaPoolKind::FiveHour,
            title: "当前用量".into(),
            percent_used: 100,
            percent_remaining: 0,
            reset_text: Some("重置时间：20:00".into()),
        }],
        synced_at_ms: 1000,
        ..Default::default()
    };
    let failed_empty = QuotaDetails {
        pools: vec![],
        error: Some("Settings window timeout".into()),
        synced_at_ms: 2000,
        ..Default::default()
    };

    let (merged, preserved) = merge_quota_details(Some(&existing), failed_empty);
    assert!(preserved);
    assert_eq!(merged.pools.len(), 1);
    assert_eq!(merged.pools[0].percent_used, 100);
    assert_eq!(merged.error.as_deref(), Some("Settings window timeout"));
    assert_eq!(
        derive_quota_state(Some(&merged), false, false),
        QuotaState::Exhausted
    );
}

#[test]
fn active_card_cleanup_and_login_lost_reset_worker_state() {
    let (_cmd_tx, cmd_rx) = mpsc::channel();
    let (ev_tx, mut ev_rx) = tmpsc::unbounded_channel();
    let now = Instant::now();
    let vdisp = VirtualDisplayHandle::inactive();
    let hide_guard = Arc::new(AtomicBool::new(false));
    let saved_window_pos = Arc::new(Mutex::new(None));
    let window_ctrl = Arc::new(WindowControl {
        keep_hidden: true,
        vdisp: vdisp.clone(),
        desired_show: AtomicBool::new(false),
        hide_guard: hide_guard.clone(),
        saved_window_pos: saved_window_pos.clone(),
        op_lock: Mutex::new(()),
    });
    let mut worker = Worker {
        d: Driver::new(),
        rx: cmd_rx,
        tx: ev_tx,
        status: GeminiStatus {
            phase: DriverPhase::Ready,
            active_card: Some(ActiveCardSnapshot {
                chat_id: "chat_1".into(),
                chat_title: Some("T1".into()),
                key: "k1".into(),
                title: "Run tool?".into(),
                tool_display: None,
                details: String::new(),
                buttons: vec![],
            }),
            ..Default::default()
        },
        cache: RuntimeCache::default(),
        ready: true,
        restart_needed: false,
        keep_hidden: true,
        vdisp,
        window_ctrl,
        hide_guard,
        saved_window_pos,
        observer: None,
        prompted_trust: false,
        models_loaded: true,
        watches: HashMap::from([("chat_1".into(), Watch::new(1, "hello".into()))]),
        watch_order: VecDeque::from(["chat_1".to_string()]),
        slice_started_at: now,
        completed_slices: 0,
        current_slice_label: "observe:chat_1".into(),
        cleanup_job: None,
        ready_since: Some(now),
        idle_since: None,
        quota_dirty: false,
        models_dirty: false,
        last_status_refresh: now,
        last_obs_tick: now,
        last_quota_sync: None,
        last_quota_attempt: None,
        last_models_attempt: None,
        last_launch_attempt: None,
        last_error_at: None,
        missing_input_since: None,
        missing_window_since: None,
        last_window_reopen: None,
        unchanged_obs_ticks: 0,
    };

    // Missing AX permission must never continuously reopen Gemini in the foreground.
    worker.status.ax_trusted = false;
    worker.missing_window_since = Some(now - MISSING_WINDOW_GRACE);
    assert!(!worker.reopen_missing_main_window());
    assert!(worker.missing_window_since.is_none());
    assert!(worker.last_window_reopen.is_none());

    // Non-matching chat_id leaves active_card untouched; matching chat_id clears it.
    worker.clear_active_card_for_chat("chat_other");
    assert!(worker.status.active_card.is_some());
    worker.clear_active_card_for_chat("chat_1");
    assert!(worker.status.active_card.is_none());

    // Re-attach a cleanup job and card, then verify handle_login_lost resets everything and emits DriverReset.
    let (cleanup_tx, mut cleanup_rx) = oneshot::channel();
    worker.cleanup_job = Some(CleanupJob {
        queue: VecDeque::from(["chat_old".to_string()]),
        deleted: 2,
        reply: cleanup_tx,
    });
    worker.status.active_card = Some(ActiveCardSnapshot {
        chat_id: "chat_1".into(),
        chat_title: None,
        key: "k2".into(),
        title: "Run?".into(),
        tool_display: None,
        details: String::new(),
        buttons: vec![],
    });

    worker.handle_login_lost();
    assert!(!worker.ready);
    assert!(worker.watches.is_empty());
    assert!(worker.watch_order.is_empty());
    assert!(worker.cleanup_job.is_none());
    assert!(worker.status.active_card.is_none());
    assert_eq!(worker.status.phase, DriverPhase::NeedsLogin);
    assert_eq!(cleanup_rx.try_recv().unwrap().unwrap(), 2);

    let mut saw_driver_reset = false;
    while let Ok(ev) = ev_rx.try_recv() {
        if matches!(ev, Event::DriverReset { .. }) {
            saw_driver_reset = true;
        }
    }
    assert!(
        saw_driver_reset,
        "handle_login_lost must emit Event::DriverReset"
    );
}

#[test]
fn composer_readiness_defers_needs_login_while_window_hydrates() {
    // Explicit Sign-In button immediately enters NeedsLogin without waiting for grace.
    assert_eq!(
        classify_composer_readiness(true, false, Duration::ZERO, COMPOSER_HYDRATION_GRACE),
        ComposerReadiness::NeedsLogin
    );
    // Composer input mounted -> Ready.
    assert_eq!(
        classify_composer_readiness(false, true, Duration::ZERO, COMPOSER_HYDRATION_GRACE),
        ComposerReadiness::Ready
    );
    // Transient missing input during startup hydration stays in Hydrating (no panel focus steal).
    assert_eq!(
        classify_composer_readiness(
            false,
            false,
            Duration::from_secs(3),
            COMPOSER_HYDRATION_GRACE
        ),
        ComposerReadiness::Hydrating
    );
    // Persistent missing input past grace escalates to NeedsLogin.
    assert_eq!(
        classify_composer_readiness(
            false,
            false,
            COMPOSER_HYDRATION_GRACE,
            COMPOSER_HYDRATION_GRACE
        ),
        ComposerReadiness::NeedsLogin
    );
}

#[test]
fn find_target_user_row_ignores_prior_same_prefix_and_anchors_pure_image_turns() {
    use crate::gemini::worker::runtime::find_target_user_row_index;

    let old_rows = vec![
        Row::User("explain this code".into()),
        Row::Assistant(AssistantRow::default()),
    ];
    // Before the new turn mounts, the previous identical-prefix User row (ord 0 < prior 1) must NOT match.
    assert_eq!(
        find_target_user_row_index(&old_rows, "explain this code", 1, 2, 2, 12, false),
        None
    );

    // Once the new turn mounts (ord 1 >= prior 1), it matches the new User row.
    let new_rows = vec![
        Row::User("explain this code".into()),
        Row::Assistant(AssistantRow::default()),
        Row::User("explain this code".into()),
        Row::Assistant(AssistantRow::default()),
    ];
    assert_eq!(
        find_target_user_row_index(&new_rows, "explain this code", 1, 2, 4, 12, false),
        Some(2)
    );

    // Pure-image turn (empty prompt text) ignores prior User rows and anchors on the newly appended User row.
    assert_eq!(
        find_target_user_row_index(&old_rows, "", 1, 2, 2, 12, false),
        None
    );
    let pure_image_rows = vec![
        Row::User("previous text".into()),
        Row::Assistant(AssistantRow::default()),
        Row::User(String::new()),
    ];
    assert_eq!(
        find_target_user_row_index(&pure_image_rows, "", 1, 2, 3, 12, false),
        Some(2)
    );

    // Truncated window at non-final step with prior_user_rows > 0 returns None to trigger widening.
    assert_eq!(
        find_target_user_row_index(&new_rows, "explain this code", 1, 14, 16, 12, false),
        None
    );
    // At final step (allow_truncated_fallback = true) when raw rows grew, matches newest qualifying row.
    assert_eq!(
        find_target_user_row_index(&new_rows, "explain this code", 1, 50, 52, 48, true),
        Some(2)
    );
    // At final step when raw rows did NOT grow, still returns None.
    assert_eq!(
        find_target_user_row_index(&new_rows, "explain this code", 1, 52, 52, 48, true),
        None
    );
}

#[test]
fn find_target_user_row_matches_unique_dsh_turn_nonce_despite_prior_drift_or_truncation() {
    use crate::gemini::worker::runtime::{extract_dsh_turn_nonce, find_target_user_row_index};

    let t8 = "<dsh-turn sid=\"s1\" turn=\"7af32b23\" mcp=\"dsh\" />\n\n<dsh-user-message>\nhi\n</dsh-user-message>";
    let t9 = "<dsh-turn sid=\"s1\" turn=\"36f689ac\" mcp=\"dsh\" />\n\n<dsh-user-message>\n当前的思考强度是？\n</dsh-user-message>";
    assert_eq!(extract_dsh_turn_nonce(t8), Some("7af32b23"));
    assert_eq!(extract_dsh_turn_nonce(t9), Some("36f689ac"));
    assert_eq!(extract_dsh_turn_nonce("plain prompt"), None);
    assert_eq!(
        extract_dsh_turn_nonce("<dsh-turn sid=\"s1\" turn=\"\" mcp=\"dsh\" />"),
        None
    );

    let rows = vec![
        Row::User(t8.into()),
        Row::Assistant(AssistantRow::default()),
        Row::User(t9.into()),
        Row::Assistant(AssistantRow::default()),
    ];
    // Even if prior_user_rows over-counted (e.g. 99) or the window is truncated with stagnant raw_row_count
    // (virtualized top rows evicted), the unique `<dsh-turn ... turn="36f689ac" />` nonce still matches immediately.
    assert_eq!(
        find_target_user_row_index(&rows, t9, 99, 50, 50, 12, false),
        Some(2)
    );
    // Before t9 mounts, t8's different nonce must never falsely match t9.
    let before_t9 = vec![
        Row::User(t8.into()),
        Row::Assistant(AssistantRow::default()),
    ];
    assert_eq!(
        find_target_user_row_index(&before_t9, t9, 0, 2, 2, 12, true),
        None
    );
}

#[test]
fn shutdown_command_in_batch_takes_priority_and_rejects_pending_commands() {
    use crate::gemini::worker::runtime::prioritize_shutdown_and_reject_pending;

    let (list_tx, mut list_rx) = oneshot::channel();
    let (sel_tx, mut sel_rx) = oneshot::channel();
    let (done_tx, _done_rx) = mpsc::channel();
    let mut cmds = VecDeque::from([
        Cmd::ListChats(list_tx),
        Cmd::Shutdown {
            quit_gemini: false,
            done: done_tx,
        },
        Cmd::SelectModel {
            model: "Carbon".into(),
            reply: sel_tx,
        },
    ]);

    let shutdown = prioritize_shutdown_and_reject_pending(&mut cmds);
    assert!(matches!(
        shutdown,
        Some(Cmd::Shutdown {
            quit_gemini: false,
            ..
        })
    ));
    assert!(cmds.is_empty());
    assert!(list_rx.try_recv().unwrap().is_err());
    assert!(sel_rx.try_recv().unwrap().is_err());
}

#[test]
fn evaluate_watch_stall_recovery_reopens_then_aborts_zombie_and_resets_on_progress() {
    use crate::gemini::worker::runtime::{evaluate_watch_stall_recovery, WatchStallAction};

    let t0 = Instant::now();
    let mut unseen_since = None;
    let mut last_raw = None;
    let mut reopen_attempted = false;

    // First observation records baseline raw_rows=3 without triggering action.
    assert_eq!(
        evaluate_watch_stall_recovery(
            t0,
            false,
            false,
            3,
            &mut unseen_since,
            &mut last_raw,
            &mut reopen_attempted,
        ),
        WatchStallAction::None
    );
    // Still below 25s -> None.
    assert_eq!(
        evaluate_watch_stall_recovery(
            t0 + Duration::from_secs(20),
            false,
            false,
            3,
            &mut unseen_since,
            &mut last_raw,
            &mut reopen_attempted,
        ),
        WatchStallAction::None
    );
    // At 25s unchanged raw_rows with !user_seen && !running -> ReopenChat once.
    assert_eq!(
        evaluate_watch_stall_recovery(
            t0 + Duration::from_secs(25),
            false,
            false,
            3,
            &mut unseen_since,
            &mut last_raw,
            &mut reopen_attempted,
        ),
        WatchStallAction::ReopenChat
    );
    assert!(reopen_attempted);
    // Between 25s and 35s -> None (wait for reopen to take effect).
    assert_eq!(
        evaluate_watch_stall_recovery(
            t0 + Duration::from_secs(30),
            false,
            false,
            3,
            &mut unseen_since,
            &mut last_raw,
            &mut reopen_attempted,
        ),
        WatchStallAction::None
    );
    // At 35s still !user_seen && !running -> AbortZombie to release RR slot.
    assert_eq!(
        evaluate_watch_stall_recovery(
            t0 + Duration::from_secs(35),
            false,
            false,
            3,
            &mut unseen_since,
            &mut last_raw,
            &mut reopen_attempted,
        ),
        WatchStallAction::AbortZombie
    );
    // When running=true or user_seen=true resumes, stall state resets cleanly.
    assert_eq!(
        evaluate_watch_stall_recovery(
            t0 + Duration::from_secs(36),
            true,
            false,
            4,
            &mut unseen_since,
            &mut last_raw,
            &mut reopen_attempted,
        ),
        WatchStallAction::None
    );
    assert!(unseen_since.is_none());
    assert!(last_raw.is_none());
    assert!(!reopen_attempted);
}

#[test]
fn pop_highest_priority_cmd_orders_show_window_and_interactive_actions_first() {
    let (list_tx, _list_rx) = oneshot::channel();
    let (stop_tx, _stop_rx) = oneshot::channel();
    let (show_tx, _show_rx) = oneshot::channel();
    let mut cmds = VecDeque::from([
        Cmd::ListChats(list_tx),
        Cmd::Unwatch {
            chat_id: "c1".into(),
            turn_id: Some(1),
        },
        Cmd::Stop {
            chat_id: "c1".into(),
            expected_turn_id: None,
            reply: stop_tx,
        },
        Cmd::ShowWindow {
            show: true,
            reply: Some(show_tx),
        },
    ]);
    assert!(matches!(
        pop_highest_priority_cmd(&mut cmds),
        Some(Cmd::ShowWindow { show: true, .. })
    ));
    assert!(matches!(
        pop_highest_priority_cmd(&mut cmds),
        Some(Cmd::Stop { .. })
    ));
    assert!(matches!(
        pop_highest_priority_cmd(&mut cmds),
        Some(Cmd::Unwatch { .. })
    ));
    assert!(matches!(
        pop_highest_priority_cmd(&mut cmds),
        Some(Cmd::ListChats(_))
    ));
    assert!(pop_highest_priority_cmd(&mut cmds).is_none());
}

#[test]
fn window_control_tracks_desired_visibility_and_hide_guard_without_worker_queue() {
    let hide_guard = Arc::new(AtomicBool::new(true));
    let ctrl = WindowControl {
        keep_hidden: true,
        vdisp: VirtualDisplayHandle::inactive(),
        desired_show: AtomicBool::new(false),
        hide_guard: hide_guard.clone(),
        saved_window_pos: Arc::new(Mutex::new(None)),
        op_lock: Mutex::new(()),
    };

    // Flipping desired_show immediately reflects out-of-band intent and disarms hide_guard.
    ctrl.desired_show.store(true, Ordering::Release);
    ctrl.hide_guard.store(false, Ordering::Release);
    assert!(ctrl.desired_show.load(Ordering::Acquire));
    assert!(!hide_guard.load(Ordering::Acquire));

    // Returning to hidden re-arms hide_guard when keep_hidden is enabled.
    ctrl.desired_show.store(false, Ordering::Release);
    if !ctrl.desired_show.load(Ordering::Acquire) && ctrl.keep_hidden {
        ctrl.hide_guard.store(true, Ordering::Release);
    }
    assert!(!ctrl.desired_show.load(Ordering::Acquire));
    assert!(hide_guard.load(Ordering::Acquire));
}
