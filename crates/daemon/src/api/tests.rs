use super::*;
use dsh_gemini_xpc::{XpcClient, XpcServer};

#[test]
fn idle_fallback_does_not_fire_while_waiting_input_or_showing_card() {
    assert!(!should_complete_on_idle(IdleCheck {
        running: false,
        user_seen: true,
        waiting_input: true,
        has_card: false,
        mcp_in_flight: false,
        has_row: true,
        has_markdown: true,
        started_elapsed: Duration::from_secs(30),
        idle_elapsed: Some(Duration::from_secs(30)),
    }));
    assert!(!should_complete_on_idle(IdleCheck {
        running: false,
        user_seen: true,
        waiting_input: false,
        has_card: true,
        mcp_in_flight: false,
        has_row: true,
        has_markdown: true,
        started_elapsed: Duration::from_secs(30),
        idle_elapsed: Some(Duration::from_secs(30)),
    }));
    assert!(!should_complete_on_idle(IdleCheck {
        running: false,
        user_seen: true,
        waiting_input: false,
        has_card: false,
        mcp_in_flight: true,
        has_row: true,
        has_markdown: true,
        started_elapsed: Duration::from_secs(30),
        idle_elapsed: Some(Duration::from_secs(30)),
    }));
}

#[test]
fn idle_fallback_tolerates_transient_mcp_gaps_and_fires_after_threshold() {
    assert!(!should_complete_on_idle(IdleCheck {
        running: false,
        user_seen: true,
        waiting_input: false,
        has_card: false,
        mcp_in_flight: false,
        has_row: true,
        has_markdown: true,
        started_elapsed: Duration::from_secs(10),
        idle_elapsed: Some(Duration::from_secs(4)),
    }));
    assert!(should_complete_on_idle(IdleCheck {
        running: false,
        user_seen: true,
        waiting_input: false,
        has_card: false,
        mcp_in_flight: false,
        has_row: true,
        has_markdown: true,
        started_elapsed: Duration::from_secs(20),
        idle_elapsed: Some(Duration::from_secs(13)),
    }));
    // Thinking-only row without markdown completes after IDLE_FALLBACK_WITHOUT_ROW instead of hanging forever.
    assert!(!should_complete_on_idle(IdleCheck {
        running: false,
        user_seen: true,
        waiting_input: false,
        has_card: false,
        mcp_in_flight: false,
        has_row: true,
        has_markdown: false,
        started_elapsed: Duration::from_secs(20),
        idle_elapsed: Some(Duration::from_secs(13)),
    }));
    assert!(should_complete_on_idle(IdleCheck {
        running: false,
        user_seen: true,
        waiting_input: false,
        has_card: false,
        mcp_in_flight: false,
        has_row: true,
        has_markdown: false,
        started_elapsed: Duration::from_secs(25),
        idle_elapsed: Some(Duration::from_secs(21)),
    }));
}

#[test]
fn reset_token_usage_guards_against_stale_telemetry_overwrites() {
    let gemini = GeminiHandle::detached_for_test();
    let state = AppState::new(gemini);
    state.ingest_telemetry(json!({
        "tokenUsage": { "turns": 5, "totalTokens": 12000 },
        "ackResetEpoch": 0,
    }));
    let ep = state.reset_token_usage();
    assert_eq!(ep, 1);
    assert_eq!(state.telemetry.lock()["tokenUsage"]["totalTokens"], 0);

    // Stale heartbeat with ackResetEpoch 0 must NOT overwrite the reset zeroed counters.
    state.ingest_telemetry(json!({
        "tokenUsage": { "turns": 5, "totalTokens": 12000 },
        "ackResetEpoch": 0,
    }));
    assert_eq!(state.telemetry.lock()["tokenUsage"]["totalTokens"], 0);

    // Once plugin acknowledges epoch 1, fresh usage is recorded normally.
    state.ingest_telemetry(json!({
        "tokenUsage": { "turns": 1, "totalTokens": 350 },
        "ackResetEpoch": 1,
    }));
    assert_eq!(state.telemetry.lock()["tokenUsage"]["totalTokens"], 350);
}

#[test]
fn persisted_token_usage_loads_on_daemon_start_and_reset_persists_offline() {
    let dir = std::env::temp_dir().join(format!(
        "dsh-gemini-usage-test-{}-{}",
        std::process::id(),
        now_ms()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let usage_path = dir.join("token_usage.json");

    save_token_usage_file(
        &usage_path,
        &json!({
            "schemaVersion": 1,
            "tokenizer": "ai-tokenizer (gemini-3-pro)",
            "turns": 7,
            "totalTokens": 84_500,
            "daily": { "2026-12-10": { "turns": 7, "totalTokens": 84_500 } },
            "models": { "Gemini 3.1 Pro": { "turns": 7, "totalTokens": 84_500 } },
            "resetEpoch": 3,
            "resetAtMs": 1_700_000_000_000i64,
            "sessionWatermarks": { "sess_1": { "countedTurns": 7 } },
        }),
    );

    let state = AppState::with_token_usage_path(
        GeminiHandle::detached_for_test(),
        Some(usage_path.clone()),
    );
    assert_eq!(state.current_reset_epoch(), 3);
    {
        let tel = state.telemetry.lock();
        assert_eq!(tel["tokenUsage"]["totalTokens"], 84_500);
        assert_eq!(
            tel["tokenUsage"]["daily"]["2026-12-10"]["totalTokens"],
            84_500
        );
        assert!(tel["tokenUsage"].get("sessionWatermarks").is_none());
    }

    // Resetting while plugin is offline increments epoch to 4 and persists zeroed ledger to disk.
    let next_ep = state.reset_token_usage();
    assert_eq!(next_ep, 4);
    assert_eq!(state.telemetry.lock()["tokenUsage"]["totalTokens"], 0);

    let reloaded = load_token_usage_file(&usage_path).unwrap();
    assert_eq!(reloaded["resetEpoch"], 4);
    assert_eq!(reloaded["totalTokens"], 0);
    assert!(reloaded["resetAtMs"].as_i64().unwrap() > 0);
    assert_eq!(reloaded["daily"], json!({}));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn xpc_rpc_routes_work_and_panel_show_triggers_callback() {
    let gemini = GeminiHandle::detached_for_test();
    let state = AppState::new(gemini);
    let panel_shown = Arc::new(AtomicBool::new(false));
    let panel_flag = panel_shown.clone();
    state.set_show_panel_callback(Arc::new(move || {
        panel_flag.store(true, Ordering::Release);
    }));

    let (server, endpoint) =
        XpcServer::bind_anonymous(tokio::runtime::Handle::current(), xpc_handler(state)).unwrap();
    let client = XpcClient::connect_endpoint(&endpoint).unwrap();

    let health_bytes = client
        .request("health", b"{}", Some(Duration::from_secs(5)))
        .await
        .unwrap();
    let health: serde_json::Value = serde_json::from_slice(&health_bytes).unwrap();
    assert!(health.get("phase").is_some());

    let models_bytes = client
        .request("models", b"{}", Some(Duration::from_secs(5)))
        .await
        .unwrap();
    let models: serde_json::Value = serde_json::from_slice(&models_bytes).unwrap();
    assert!(models["models"].is_array());

    let _ = client
        .request("panel_show", b"{}", Some(Duration::from_secs(5)))
        .await
        .unwrap();
    assert!(panel_shown.load(Ordering::Acquire));

    let err = client
        .request("nonexistent_method", b"{}", Some(Duration::from_secs(5)))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("unknown XPC method"));

    server.shutdown();
}

#[tokio::test]
async fn stop_turn_settles_first_message_blind_spot_and_pre_send_cancellation() {
    use crate::gemini::worker::Cmd;

    let (gemini, rx) = GeminiHandle::with_receiver_for_test();
    let state = AppState::new(gemini);
    let (server, endpoint) =
        XpcServer::bind_anonymous(tokio::runtime::Handle::current(), xpc_handler(state)).unwrap();
    let client = XpcClient::connect_endpoint(&endpoint).unwrap();

    // Fake driver thread simulating:
    // - turn 101: cancelled BEFORE send.press() (`submitted: false`)
    // - turn 102: first message (`chatId: None`), send.press() clicked (`submitted_tx` fired),
    //   then cancelled while waiting for sidebar -> harvests `chat_first_102` and stops!
    let worker_thread = std::thread::spawn(move || {
        while let Ok(cmd) = rx.recv() {
            match cmd {
                Cmd::SendTurn {
                    turn_id: 101,
                    cancel,
                    reply,
                    ..
                } => {
                    while !cancel.load(Ordering::Acquire) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    let _ = reply.send(Ok(SendTurnOutcome {
                        submitted: false,
                        chat_id: None,
                        stopped: true,
                    }));
                }
                Cmd::SendTurn {
                    turn_id: 102,
                    cancel,
                    mut submitted_tx,
                    reply,
                    ..
                } => {
                    if let Some(stx) = submitted_tx.take() {
                        let _ = stx.send(None);
                    }
                    while !cancel.load(Ordering::Acquire) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    std::thread::sleep(Duration::from_millis(30));
                    let _ = reply.send(Ok(SendTurnOutcome {
                        submitted: true,
                        chat_id: Some("chat_first_102".into()),
                        stopped: true,
                    }));
                    break;
                }
                Cmd::Stop { reply, .. } => {
                    let _ = reply.send(Ok(()));
                }
                Cmd::Unwatch { .. } => {}
                _ => {}
            }
        }
    });

    // 1. Pre-send cancel (turn 101):
    let mut stream_101 = client
        .open_stream(
            "send_turn",
            br#"{"turnId":101,"text":"unsent msg"}"#,
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(25)).await;
    let resp_101 = client
        .request(
            "stop_turn",
            br#"{"turnId":101}"#,
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();
    let json_101: serde_json::Value = serde_json::from_slice(&resp_101).unwrap();
    assert_eq!(json_101["submitted"], false);
    assert!(json_101["chatId"].is_null());
    let done_101 = stream_101.next_event().await.unwrap().unwrap();
    let done_101_json: serde_json::Value = serde_json::from_slice(&done_101.payload).unwrap();
    assert_eq!(done_101_json["type"], "done");
    assert_eq!(done_101_json["reason"], "stopped");
    assert_eq!(done_101_json["turnId"], 101);
    drop(stream_101);

    // 2. First-message post-click blind-spot cancel (turn 102):
    let mut stream_102 = client
        .open_stream(
            "send_turn",
            br#"{"turnId":102,"text":"first msg in new session"}"#,
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();
    let ev = stream_102.next_event().await.unwrap().unwrap();
    let ev_json: serde_json::Value = serde_json::from_slice(&ev.payload).unwrap();
    assert_eq!(ev_json["type"], "submitted");

    let resp_102 = client
        .request(
            "stop_turn",
            br#"{"turnId":102}"#,
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();
    let json_102: serde_json::Value = serde_json::from_slice(&resp_102).unwrap();
    assert_eq!(json_102["submitted"], true);
    assert_eq!(json_102["chatId"], "chat_first_102");
    let done_102 = stream_102.next_event().await.unwrap().unwrap();
    let done_102_json: serde_json::Value = serde_json::from_slice(&done_102.payload).unwrap();
    assert_eq!(done_102_json["type"], "done");
    assert_eq!(done_102_json["reason"], "stopped");
    assert_eq!(done_102_json["chatId"], "chat_first_102");

    drop(stream_102);
    server.shutdown();
    let _ = worker_thread.join();
}

#[test]
fn quota_banner_without_answer_fails_turn_but_answered_turn_completes() {
    let (gemini, _rx) = GeminiHandle::with_receiver_for_test();
    let state = AppState::new(gemini);
    let observe = |turn_id: i64, quota_exhausted: bool, markdown: Option<&str>| {
        let (tx, mut rx) = mpsc::unbounded_channel();
        state.active_turns.lock().insert(
            turn_id,
            ActiveTurn {
                tx,
                chat_id: "c_1".into(),
                last_chat_title: None,
                last_markdown: String::new(),
                last_obs_fingerprint: 0,
                idle_since: None,
                finished_since: None,
                user_seen: true,
                started_at: Instant::now(),
            },
        );
        let row = markdown.map(|md| {
            Box::new(crate::gemini::ui::AssistantRow {
                markdown: Some(md.into()),
                finished: true,
                ..Default::default()
            })
        });
        state.on_driver_event(DriverEvent::Observation {
            chat_id: "c_1".into(),
            turn_id,
            chat_title: Some("任务标题".into()),
            running: false,
            user_seen: true,
            quota_exhausted,
            row: row.clone(),
        });
        // When finished with markdown, allow the stabilization window to settle on the next tick.
        if let Some(active) = state.active_turns.lock().get_mut(&turn_id) {
            if active.finished_since.is_some() {
                active.finished_since = Some(
                    Instant::now() - FINISHED_STABILIZATION_WINDOW - Duration::from_millis(50),
                );
            }
        }
        if state.active_turns.lock().contains_key(&turn_id) && markdown.is_some() {
            state.on_driver_event(DriverEvent::Observation {
                chat_id: "c_1".into(),
                turn_id,
                chat_title: Some("任务标题".into()),
                running: false,
                user_seen: true,
                quota_exhausted,
                row,
            });
        }
        let mut events = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            events.push(serde_json::to_value(ev).unwrap());
        }
        (events, state.active_turns.lock().contains_key(&turn_id))
    };

    let (events, still_active) = observe(1, true, None);
    assert!(!still_active);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["type"], "error");
    let message = events[0]["message"].as_str().unwrap();
    assert!(message.contains("额度已用完"));

    let (events, still_active) = observe(2, true, Some("已完成"));
    assert!(!still_active);
    assert_eq!(events.last().unwrap()["type"], "done");
    assert_eq!(events.last().unwrap()["reason"], "completed");

    // Cached `QuotaState::Exhausted` alone (without a live banner) must NOT kill a slow-starting
    // turn before `user_seen` and idle fallback have settled, so post-reset turns survive; once
    // idle fallback settles with empty output, it fails as `QUOTA` instead of empty `Done`.
    state.status.lock().quota = QuotaState::Exhausted;
    let (tx3, mut rx3) = mpsc::unbounded_channel();
    state.active_turns.lock().insert(
        3,
        ActiveTurn {
            tx: tx3,
            chat_id: "c_1".into(),
            last_chat_title: None,
            last_markdown: String::new(),
            last_obs_fingerprint: 0,
            idle_since: None,
            finished_since: None,
            user_seen: false,
            started_at: Instant::now() - Duration::from_secs(12),
        },
    );
    state.on_driver_event(DriverEvent::Observation {
        chat_id: "c_1".into(),
        turn_id: 3,
        chat_title: None,
        running: false,
        user_seen: false,
        quota_exhausted: false,
        row: None,
    });
    assert!(
        state.active_turns.lock().contains_key(&3),
        "slow-starting turn without user_seen or banner must not be killed by stale pool state"
    );
    assert!(rx3.try_recv().is_err());

    state.active_turns.lock().get_mut(&3).unwrap().idle_since =
        Some(Instant::now() - IDLE_FALLBACK_WITHOUT_ROW - Duration::from_secs(1));
    state.on_driver_event(DriverEvent::Observation {
        chat_id: "c_1".into(),
        turn_id: 3,
        chat_title: None,
        running: false,
        user_seen: true,
        quota_exhausted: false,
        row: None,
    });
    assert!(!state.active_turns.lock().contains_key(&3));
    let settled_ev = serde_json::to_value(rx3.try_recv().unwrap()).unwrap();
    assert_eq!(settled_ev["type"], "error");
    assert!(settled_ev["message"]
        .as_str()
        .unwrap()
        .contains("额度已用完"));
}

#[test]
fn finished_stabilization_window_captures_late_markdown_tail() {
    let (gemini, _rx) = GeminiHandle::with_receiver_for_test();
    let state = AppState::new(gemini);
    let (tx, mut rx) = mpsc::unbounded_channel();
    state.active_turns.lock().insert(
        77,
        ActiveTurn {
            tx,
            chat_id: "c_stab".into(),
            last_chat_title: None,
            last_markdown: String::new(),
            last_obs_fingerprint: 0,
            idle_since: None,
            finished_since: None,
            user_seen: true,
            started_at: Instant::now(),
        },
    );
    let send_obs = |md: &str, running: bool, finished: bool| {
        state.on_driver_event(DriverEvent::Observation {
            chat_id: "c_stab".into(),
            turn_id: 77,
            chat_title: None,
            running,
            user_seen: true,
            quota_exhausted: false,
            row: Some(Box::new(crate::gemini::ui::AssistantRow {
                markdown: Some(md.into()),
                finished,
                ..Default::default()
            })),
        });
    };

    // 1. First `finished && !running` arrives with partial text -> must NOT complete immediately.
    send_obs("Hello", false, true);
    assert!(state.active_turns.lock().contains_key(&77));
    let ev1 = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
    assert_eq!(ev1["type"], "observation");
    assert!(rx.try_recv().is_err());

    // 2. Late markdown tail arrives -> resets stabilization window, still active.
    state
        .active_turns
        .lock()
        .get_mut(&77)
        .unwrap()
        .finished_since =
        Some(Instant::now() - FINISHED_STABILIZATION_WINDOW - Duration::from_millis(50));
    send_obs("Hello, full tail!", false, true);
    assert!(state.active_turns.lock().contains_key(&77));
    let ev2 = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
    assert_eq!(ev2["type"], "observation");
    assert!(rx.try_recv().is_err());

    // 3. Once unchanged for >= FINISHED_STABILIZATION_WINDOW -> emits Done with full tail.
    state
        .active_turns
        .lock()
        .get_mut(&77)
        .unwrap()
        .finished_since =
        Some(Instant::now() - FINISHED_STABILIZATION_WINDOW - Duration::from_millis(50));
    send_obs("Hello, full tail!", false, true);
    assert!(!state.active_turns.lock().contains_key(&77));
    let ev3 = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
    assert_eq!(ev3["type"], "observation");
    let done = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
    assert_eq!(done["type"], "done");
    assert_eq!(done["markdown"], "Hello, full tail!");
}

#[tokio::test]
async fn duplicate_turn_id_and_concurrency_cap_are_rejected() {
    let (gemini, _rx) = GeminiHandle::with_receiver_for_test();
    let state = AppState::new(gemini);
    let (server, endpoint) = XpcServer::bind_anonymous(
        tokio::runtime::Handle::current(),
        xpc_handler(state.clone()),
    )
    .unwrap();
    let client = XpcClient::connect_endpoint(&endpoint).unwrap();

    // Pre-populate active turn 500 to test duplicate turn_id rejection.
    let (tx_existing, _rx_existing) = mpsc::unbounded_channel();
    state.active_turns.lock().insert(
        500,
        ActiveTurn {
            tx: tx_existing,
            chat_id: "c_existing".into(),
            last_chat_title: None,
            last_markdown: String::new(),
            last_obs_fingerprint: 0,
            idle_since: None,
            finished_since: None,
            user_seen: false,
            started_at: Instant::now(),
        },
    );

    let mut dup_stream = client
        .open_stream(
            "send_turn",
            br#"{"turnId":500,"text":"duplicate"}"#,
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();
    let dup_ev = dup_stream.next_event().await.unwrap().unwrap();
    let dup_body = String::from_utf8_lossy(&dup_ev.payload);
    assert!(dup_body.contains("重复的 turn_id"), "got: {dup_body}");

    // Fill up to MAX_CONCURRENT_ACTIVE_TURNS to test concurrency cap rejection.
    for i in 1..MAX_CONCURRENT_ACTIVE_TURNS {
        let (tx, _rx) = mpsc::unbounded_channel();
        state.active_turns.lock().insert(
            600 + i as i64,
            ActiveTurn {
                tx,
                chat_id: format!("c_{i}"),
                last_chat_title: None,
                last_markdown: String::new(),
                last_obs_fingerprint: 0,
                idle_since: None,
                finished_since: None,
                user_seen: false,
                started_at: Instant::now(),
            },
        );
    }
    let mut cap_stream = client
        .open_stream(
            "send_turn",
            br#"{"turnId":999,"text":"over cap"}"#,
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();
    let cap_ev = cap_stream.next_event().await.unwrap().unwrap();
    let cap_body = String::from_utf8_lossy(&cap_ev.payload);
    assert!(cap_body.contains("并发上限"), "got: {cap_body}");

    server.shutdown();
}

#[tokio::test]
async fn mcp_lease_delete_cleanup_error_settled_stop_and_idle_fingerprint_reset() {
    use crate::gemini::worker::Cmd;

    let (gemini, rx) = GeminiHandle::with_receiver_for_test();
    let state = AppState::new(gemini);

    let worker_thread = std::thread::spawn(move || {
        while let Ok(cmd) = rx.recv() {
            if let Cmd::DeleteChat { reply, .. } = cmd {
                let _ = reply.send(Ok(()));
                break;
            }
        }
    });

    // 1. Competing XPC peer cannot hijack an active MCP lease until primary peer disconnects.
    {
        let mut lease = state.mcp_lease.lock();
        lease.active_peer = Some(10);
        lease.peer_pid = Some(1001);
        lease.last_reg = Some(RegisterMcpRequest {
            server_url: "http://127.0.0.1:40001/mcp".into(),
            token: "tok-owner".into(),
            server_name: Some("dsh".into()),
            description: "owner".into(),
            restart_if_changed: true,
        });
    }
    assert!(state.has_registered_mcp_peer(10));
    assert!(state.has_other_registered_mcp_peer(20));
    let competing = state
        .apply_mcp_registration_with(
            RegisterMcpRequest {
                server_url: "http://127.0.0.1:40002/mcp".into(),
                token: "tok-competing".into(),
                server_name: Some("dsh".into()),
                description: "competing".into(),
                restart_if_changed: true,
            },
            Some(20),
            Some(2002),
            |_, _, _, _| Ok(true),
        )
        .unwrap();
    assert!(!competing.changed && !competing.restarted);
    assert_eq!(state.mcp_lease.lock().active_peer, Some(10));
    // Same-PID reconnect smoothly takes over lease; delayed old-peer disconnect must not clear it.
    let takeover = state
        .apply_mcp_registration_with(
            RegisterMcpRequest {
                server_url: "http://127.0.0.1:40003/mcp".into(),
                token: "tok-reconn".into(),
                server_name: Some("dsh".into()),
                description: "reconn".into(),
                restart_if_changed: false,
            },
            Some(11),
            Some(1001),
            |_, _, _, _| Ok(false),
        )
        .unwrap();
    assert!(!takeover.changed);
    assert_eq!(state.mcp_lease.lock().active_peer, Some(11));
    state.on_xpc_peer_disconnect(10);
    assert!(state.has_registered_mcp_peer(11));
    // Same-URL reconnect also takes over lease cleanly.
    let url_takeover = state
        .apply_mcp_registration_with(
            RegisterMcpRequest {
                server_url: "http://127.0.0.1:40003/mcp".into(),
                token: "tok-reconn".into(),
                server_name: Some("dsh".into()),
                description: "reconn-url".into(),
                restart_if_changed: false,
            },
            Some(12),
            Some(3003),
            |_, _, _, _| Ok(false),
        )
        .unwrap();
    assert!(!url_takeover.changed);
    assert_eq!(state.mcp_lease.lock().active_peer, Some(12));
    state.on_xpc_peer_disconnect(12);
    assert!(!state.has_any_registered_mcp_peer());

    // 2. `stop_turn_by_id` preserves `submitted: true` even when `settled_tx` holds an error.
    let ctrl = state.register_turn_control(801, None);
    ctrl.submitted.store(true, Ordering::Release);
    let _ = ctrl.settled_tx.send(Some(Err(
        "消息已发送，但没有在 Gemini 侧栏里找到新对话".into()
    )));
    let stop_outcome = state.stop_turn_by_id(801).await.unwrap();
    assert!(stop_outcome.submitted);
    assert!(stop_outcome.stopped);

    // 3. `delete_chat_by_id` drains `active_turns` and cancels in-flight `TurnControl`.
    let ctrl_del = state.register_turn_control(802, Some("c_del".into()));
    let (tx_del, mut rx_del) = mpsc::unbounded_channel();
    state.active_turns.lock().insert(
        802,
        ActiveTurn {
            tx: tx_del,
            chat_id: "c_del".into(),
            last_chat_title: None,
            last_markdown: "partial".into(),
            last_obs_fingerprint: 0,
            idle_since: None,
            finished_since: None,
            user_seen: true,
            started_at: Instant::now(),
        },
    );
    state.delete_chat_by_id("c_del").await.unwrap();
    assert!(!state.active_turns.lock().contains_key(&802));
    assert!(ctrl_del.cancel.load(Ordering::Acquire));
    let del_ev = serde_json::to_value(rx_del.try_recv().unwrap()).unwrap();
    assert_eq!(del_ev["type"], "done");
    assert_eq!(del_ev["reason"], "stopped");

    // 4. Changing `steps` while `!running` resets `idle_since` so tool-executing turns survive.
    let (tx_fp, _rx_fp) = mpsc::unbounded_channel();
    state.active_turns.lock().insert(
        803,
        ActiveTurn {
            tx: tx_fp,
            chat_id: "c_fp".into(),
            last_chat_title: None,
            last_markdown: "过渡文本".into(),
            last_obs_fingerprint: compute_obs_fingerprint(
                "过渡文本",
                None,
                None,
                &["step1".into()],
            ),
            idle_since: Some(Instant::now() - Duration::from_secs(11)),
            finished_since: None,
            user_seen: true,
            started_at: Instant::now() - Duration::from_secs(20),
        },
    );
    state.on_driver_event(DriverEvent::Observation {
        chat_id: "c_fp".into(),
        turn_id: 803,
        chat_title: None,
        running: false,
        user_seen: true,
        quota_exhausted: false,
        row: Some(Box::new(crate::gemini::ui::AssistantRow {
            markdown: Some("过渡文本".into()),
            steps: vec!["step1".into(), "step2".into()],
            finished: false,
            ..Default::default()
        })),
    });
    assert!(
        state.active_turns.lock().contains_key(&803),
        "step progress must reset idle_since rather than completing prematurely"
    );

    let _ = worker_thread.join();
}

#[test]
fn failed_mcp_registration_does_not_occupy_lease() {
    let state = AppState::new(GeminiHandle::detached_for_test());
    let req = RegisterMcpRequest {
        server_url: "http://127.0.0.1:40001/mcp".into(),
        token: "tok-fail".into(),
        server_name: Some("dsh".into()),
        description: "fail".into(),
        restart_if_changed: false,
    };
    let err = state
        .apply_mcp_registration_with(req.clone(), Some(42), Some(4200), |_, _, _, _| {
            Err("simulated write failure".into())
        })
        .unwrap_err();
    assert!(err.contains("simulated write failure"));
    assert!(!state.has_any_registered_mcp_peer());
    assert!(!state.has_registered_mcp_peer(42));
    assert!(state.mcp_lease.lock().active_peer.is_none());
    assert!(state.mcp_lease.lock().peer_pid.is_none());
    assert!(state.mcp_lease.lock().last_reg.is_none());

    // Subsequent registration from another peer succeeds cleanly because the lease was not occupied.
    let ok = state
        .apply_mcp_registration_with(req, Some(43), Some(4300), |_, _, _, _| Ok(false))
        .unwrap();
    assert!(!ok.changed);
    assert!(state.has_registered_mcp_peer(43));
}

#[test]
fn ingest_telemetry_ignores_non_object_payloads_without_corrupting_state() {
    let state = AppState::new(GeminiHandle::detached_for_test());
    state.ingest_telemetry(json!({
        "tokenUsage": { "turns": 2, "totalTokens": 500 },
        "ackResetEpoch": 0,
    }));
    for bad in [json!(null), json!([1, 2, 3]), json!(123), json!("oops")] {
        let ep = state.ingest_telemetry(bad);
        assert_eq!(ep, 0);
        assert_eq!(state.telemetry.lock()["tokenUsage"]["totalTokens"], 500);
    }
}

#[tokio::test]
async fn blank_chat_id_cannot_bypass_concurrency_cap_and_max_turn_id_does_not_wrap() {
    use crate::gemini::worker::Cmd;

    assert_eq!(routes::normalize_chat_id(Some("   ".into())), None);
    assert_eq!(routes::normalize_chat_id(Some("".into())), None);
    assert_eq!(
        routes::normalize_chat_id(Some(" chat_1 ".into())),
        Some("chat_1".into())
    );

    let next_id = AtomicI64::new(1);
    assert_eq!(routes::allocate_turn_id(&next_id, Some(0)), 1);
    assert_eq!(routes::allocate_turn_id(&next_id, Some(-42)), 2);
    assert_eq!(routes::allocate_turn_id(&next_id, Some(i64::MAX)), i64::MAX);
    let allocated = routes::allocate_turn_id(&next_id, None);
    assert!(allocated > 0, "must not overflow to negative: {allocated}");

    let (gemini, rx) = GeminiHandle::with_receiver_for_test();
    let state = AppState::new(gemini);
    let (server, endpoint) = XpcServer::bind_anonymous(
        tokio::runtime::Handle::current(),
        xpc_handler(state.clone()),
    )
    .unwrap();
    let client = XpcClient::connect_endpoint(&endpoint).unwrap();

    // Fill active_turns with MAX_CONCURRENT_ACTIVE_TURNS new-chat turns (chat_id == "").
    for i in 0..MAX_CONCURRENT_ACTIVE_TURNS {
        let (tx, _rx) = mpsc::unbounded_channel();
        state.active_turns.lock().insert(
            700 + i as i64,
            ActiveTurn {
                tx,
                chat_id: String::new(),
                last_chat_title: None,
                last_markdown: String::new(),
                last_obs_fingerprint: 0,
                idle_since: None,
                finished_since: None,
                user_seen: false,
                started_at: Instant::now(),
            },
        );
    }

    let mut cap_stream = client
        .open_stream(
            "send_turn",
            br#"{"turnId":9001,"chatId":"   ","text":"bypass attempt"}"#,
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();
    let cap_ev = cap_stream.next_event().await.unwrap().unwrap();
    let cap_body = String::from_utf8_lossy(&cap_ev.payload);
    assert!(cap_body.contains("并发上限"), "got: {cap_body}");

    // Also verify a whitespace chatId when below cap is normalized to None when forwarded to worker.
    state.active_turns.lock().clear();
    let _stream2 = client
        .open_stream(
            "send_turn",
            br#"{"turnId":9002,"chatId":"  ","text":"hello"}"#,
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();
    let cmd = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    match cmd {
        Cmd::SendTurn { chat_id, .. } => assert_eq!(chat_id, None),
        _ => panic!("expected SendTurn"),
    }

    server.shutdown();
}

#[tokio::test]
async fn cancelled_send_turn_with_submitted_outcome_emits_stopped_done_event() {
    use crate::gemini::worker::Cmd;

    let (gemini, rx) = GeminiHandle::with_receiver_for_test();
    let state = AppState::new(gemini);
    let (server, endpoint) = XpcServer::bind_anonymous(
        tokio::runtime::Handle::current(),
        xpc_handler(state.clone()),
    )
    .unwrap();
    let client = XpcClient::connect_endpoint(&endpoint).unwrap();

    let stop_called = Arc::new(AtomicBool::new(false));
    let stop_called_worker = stop_called.clone();
    let worker_thread = std::thread::spawn(move || {
        let cmd = rx.recv_timeout(Duration::from_secs(3)).unwrap();
        let (cancel, reply) = match cmd {
            Cmd::SendTurn { cancel, reply, .. } => (cancel, reply),
            _ => panic!("expected Cmd::SendTurn"),
        };
        // Wait until stop_turn_by_id marks ctrl.cancel = true while send_turn is still in flight.
        let deadline = Instant::now() + Duration::from_secs(3);
        while !cancel.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            cancel.load(Ordering::Acquire),
            "expected cancel flag to be set"
        );
        // Simulate race where send_turn returns submitted=true, stopped=false despite cancel.
        let _ = reply.send(Ok(SendTurnOutcome {
            submitted: true,
            chat_id: Some("c_cancel_done".into()),
            stopped: false,
        }));
        // Handle follow-up Unwatch / StopIfTurn commands triggered by start_turn_stream.
        let drain_until = Instant::now() + Duration::from_secs(2);
        while Instant::now() < drain_until {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(Cmd::Stop {
                    expected_turn_id,
                    reply,
                    ..
                }) => {
                    assert_eq!(expected_turn_id, Some(9101));
                    stop_called_worker.store(true, Ordering::Release);
                    let _ = reply.send(Ok(()));
                    break;
                }
                Ok(Cmd::Unwatch { .. }) => {}
                Ok(_) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    });

    let mut stream = client
        .open_stream(
            "send_turn",
            br#"{"turnId":9101,"text":"cancel race"}"#,
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();

    // Wait for turn control registration, then cancel while send_turn is in flight.
    let wait_ctrl = Instant::now() + Duration::from_secs(2);
    while !state.turn_controls.lock().contains_key(&9101) && Instant::now() < wait_ctrl {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let stop_outcome = state.stop_turn_by_id(9101).await.unwrap();
    assert!(stop_outcome.submitted);
    assert!(stop_outcome.stopped);
    assert_eq!(stop_outcome.chat_id.as_deref(), Some("c_cancel_done"));

    // Stream must receive an explicit terminal `done` event with reason="stopped", not silent EOF.
    let mut saw_stopped_done = false;
    while let Some(ev) = stream.next_event().await {
        let ev = ev.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&ev.payload).unwrap();
        if v["type"] == "done" {
            assert_eq!(v["reason"], "stopped");
            assert_eq!(v["turnId"], 9101);
            assert_eq!(v["chatId"], "c_cancel_done");
            saw_stopped_done = true;
        }
    }
    assert!(
        saw_stopped_done,
        "expected explicit Done(reason=stopped) event on stream"
    );
    assert!(
        stop_called.load(Ordering::Acquire),
        "expected stop_if_turn to be invoked"
    );

    let _ = worker_thread.join();
    server.shutdown();
}
