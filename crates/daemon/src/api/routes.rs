use super::*;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnIdRequest {
    turn_id: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatIdRequest {
    chat_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatPressCardRequest {
    chat_id: String,
    card_key: String,
    button_id: String,
    turn_id: Option<i64>,
}

fn parse_payload<T: for<'de> Deserialize<'de>>(bytes: &[u8]) -> Result<T, String> {
    serde_json::from_slice(bytes).map_err(|e| format!("invalid request payload: {e}"))
}

fn encode_json<T: serde::Serialize>(val: &T) -> Result<Vec<u8>, String> {
    serde_json::to_vec(val).map_err(|e| format!("failed to serialize response: {e}"))
}

pub fn xpc_handler(state: Arc<AppState>) -> XpcRequestHandler {
    Arc::new(move |req: XpcRequest| {
        let st = state.clone();
        Box::pin(async move { dispatch_xpc_request(st, req).await })
    })
}

pub fn xpc_disconnect_hook(state: Arc<AppState>) -> PeerDisconnectHook {
    Arc::new(move |peer_id: u64| {
        state.on_xpc_peer_disconnect(peer_id);
    })
}

async fn dispatch_xpc_request(st: Arc<AppState>, req: XpcRequest) -> Result<Vec<u8>, String> {
    match req.method.as_str() {
        "health" => {
            let status = st.status.lock().clone();
            encode_json(&status)
        }
        "dashboard" => {
            let status = st.status.lock().clone();
            let telemetry = st.telemetry.lock().clone();
            encode_json(&json!({
                "status": status,
                "telemetry": telemetry,
                "resetEpoch": st.current_reset_epoch(),
            }))
        }
        "telemetry" => {
            let payload: serde_json::Value = parse_payload(&req.payload)?;
            let reset_epoch = if st.has_other_registered_mcp_peer(req.peer_id) {
                st.current_reset_epoch()
            } else {
                st.ingest_telemetry(payload)
            };
            let mcp_peer_registered = st.has_registered_mcp_peer(req.peer_id);
            let mcp_owner_active = st.has_any_registered_mcp_peer();
            encode_json(&json!({
                "ok": true,
                "resetEpoch": reset_epoch,
                "mcpPeerRegistered": mcp_peer_registered,
                "mcpOwnerActive": mcp_owner_active,
            }))
        }
        "telemetry_reset" => {
            let reset_epoch = st.reset_token_usage();
            encode_json(&json!({ "ok": true, "resetEpoch": reset_epoch }))
        }
        "models" => {
            let s = st.status.lock().clone();
            encode_json(&json!({
                "phase": s.phase,
                "models": s.models,
                "currentModel": s.current_model,
                "modelsSyncedAtMs": s.models_synced_at_ms,
            }))
        }
        "models_refresh" => {
            let models = st.gemini.refresh_models().await?;
            encode_json(&json!({ "models": models }))
        }
        "models_select" => {
            let body: SelectModelRequest = parse_payload(&req.payload)?;
            let chosen = st.gemini.select_model(&body.model).await?;
            encode_json(&json!({ "ok": true, "currentModel": chosen }))
        }
        "send_turn" => {
            let body: SendTurnRequest = parse_payload(&req.payload)?;
            let stream = req
                .stream
                .ok_or_else(|| "send_turn requires a reverse XPC stream endpoint".to_string())?;
            let turn_id = start_turn_stream(st, body, stream);
            encode_json(&json!({ "ok": true, "turnId": turn_id }))
        }
        "stop_turn" => {
            let body: TurnIdRequest = parse_payload(&req.payload)?;
            let outcome = st.stop_turn_by_id(body.turn_id).await?;
            encode_json(&json!({
                "ok": true,
                "submitted": outcome.submitted,
                "chatId": outcome.chat_id,
                "stopped": outcome.stopped,
            }))
        }
        "chats_list" => {
            let chats = st.gemini.list_chats().await?;
            encode_json(&json!({ "chats": chats }))
        }
        "chats_cleanup" => {
            let deleted = st.cleanup_dsh_chats().await?;
            encode_json(&json!({ "ok": true, "deleted": deleted }))
        }
        "chat_stop" => {
            let body: ChatIdRequest = parse_payload(&req.payload)?;
            let removed_turns = st.stop_chat_by_id(&body.chat_id).await?;
            encode_json(&json!({ "ok": true, "stoppedTurns": removed_turns }))
        }
        "chat_press_card" => {
            let body: ChatPressCardRequest = parse_payload(&req.payload)?;
            st.gemini
                .press_card(&body.chat_id, &body.card_key, &body.button_id, body.turn_id)
                .await?;
            encode_json(&json!({ "ok": true }))
        }
        "chat_delete" => {
            let body: ChatIdRequest = parse_payload(&req.payload)?;
            st.delete_chat_by_id(&body.chat_id).await?;
            encode_json(&json!({ "ok": true }))
        }
        "window_set" => {
            let body: WindowRequest = parse_payload(&req.payload)?;
            st.gemini.show_window_wait(body.show).await;
            encode_json(&json!({ "ok": true }))
        }
        "panel_show" => {
            st.trigger_show_panel();
            encode_json(&json!({ "ok": true }))
        }
        "restart_gemini" => {
            st.gemini.restart();
            encode_json(&json!({ "ok": true }))
        }
        "selftest" => {
            let items = st.gemini.selftest().await;
            encode_json(&json!({ "items": items }))
        }
        "accessibility_open" => {
            crate::ax_guide::open_system_settings_accessibility()?;
            crate::ax_guide::show_async();
            encode_json(&json!({ "ok": true }))
        }
        "mcp_register" => {
            let body: RegisterMcpRequest = parse_payload(&req.payload)?;
            let resp = st.apply_mcp_registration(body, Some(req.peer_id), Some(req.peer_pid))?;
            encode_json(&resp)
        }
        "mcp_repair" => {
            let resp = st.repair_mcp_registration()?;
            encode_json(&resp)
        }
        other => Err(format!("unknown XPC method: {other}")),
    }
}

fn spawn_xpc_stream_pump(mut rx: mpsc::UnboundedReceiver<StreamEvent>, stream: XpcStreamSender) {
    tokio::spawn(async move {
        let mut seq: u64 = 0;
        loop {
            tokio::select! {
                _ = stream.closed() => {
                    // Client disconnected or crashed; dropping `rx` triggers `tx_disconnect.closed().await`.
                    break;
                }
                maybe_ev = rx.recv() => {
                    let Some(ev) = maybe_ev else {
                        stream.finish();
                        break;
                    };
                    let is_terminal = matches!(ev, StreamEvent::Done { .. } | StreamEvent::Error { .. });
                    seq += 1;
                    if let Ok(bytes) = serde_json::to_vec(&ev) {
                        if !stream.send_event(seq, &bytes) {
                            break;
                        }
                    }
                    if is_terminal {
                        stream.finish();
                        break;
                    }
                }
            }
        }
        drop(rx);
    });
}

pub(super) fn allocate_turn_id(next_turn_id: &AtomicI64, requested: Option<i64>) -> i64 {
    const MAX_BUMP_TURN_ID: i64 = i64::MAX / 2;
    match requested.filter(|&tid| tid > 0) {
        Some(tid) => {
            if tid < MAX_BUMP_TURN_ID {
                next_turn_id.fetch_max(tid + 1, Ordering::Relaxed);
            }
            tid
        }
        None => {
            let mut cur = next_turn_id.load(Ordering::Relaxed);
            loop {
                let next = if (1..i64::MAX).contains(&cur) {
                    cur + 1
                } else {
                    1
                };
                match next_turn_id.compare_exchange_weak(
                    cur,
                    next,
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                ) {
                    Ok(_) => return if cur < 1 { 1 } else { cur },
                    Err(actual) => cur = actual,
                }
            }
        }
    }
}

pub(super) fn normalize_chat_id(chat_id: Option<String>) -> Option<String> {
    chat_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn start_turn_stream(st: Arc<AppState>, mut req: SendTurnRequest, stream: XpcStreamSender) -> i64 {
    req.chat_id = normalize_chat_id(req.chat_id);
    let turn_id = allocate_turn_id(&st.next_turn_id, req.turn_id);
    let (tx, rx) = mpsc::unbounded_channel::<StreamEvent>();
    let mut superseded_old_turns: Vec<(i64, ActiveTurn)> = Vec::new();
    let reject_msg: Option<String> = {
        let mut map = st.active_turns.lock();
        if map.contains_key(&turn_id) {
            Some(format!("重复的 turn_id（{turn_id}），该轮对话已在执行中"))
        } else {
            let at_cap = map.len() >= MAX_CONCURRENT_ACTIVE_TURNS
                && req
                    .chat_id
                    .as_deref()
                    .is_none_or(|cid| !map.values().any(|a| a.chat_id == cid));
            if at_cap {
                Some(format!(
                    "当前活跃对话已达并发上限（{MAX_CONCURRENT_ACTIVE_TURNS}），请等待部分对话结束后再试"
                ))
            } else {
                if let Some(cid) = req.chat_id.as_deref().filter(|s| !s.is_empty()) {
                    let old_ids: Vec<i64> = map
                        .iter()
                        .filter(|(_, a)| a.chat_id == cid)
                        .map(|(k, _)| *k)
                        .collect();
                    for old_id in old_ids {
                        if let Some(old_active) = map.remove(&old_id) {
                            superseded_old_turns.push((old_id, old_active));
                        }
                    }
                }
                map.insert(
                    turn_id,
                    ActiveTurn {
                        tx: tx.clone(),
                        chat_id: req.chat_id.clone().unwrap_or_default(),
                        last_chat_title: None,
                        last_markdown: String::new(),
                        last_markdown_authoritative: false,
                        last_obs_fingerprint: 0,
                        idle_since: None,
                        finished_since: None,
                        user_seen: false,
                        started_at: Instant::now(),
                    },
                );
                None
            }
        }
    };
    for (old_id, old_active) in superseded_old_turns {
        st.mark_turn_finished(old_id, true);
        let _ = old_active.tx.send(StreamEvent::Done {
            chat_id: old_active.chat_id,
            turn_id: old_id,
            chat_title: old_active.last_chat_title,
            reason: "stopped".into(),
            markdown: old_active.last_markdown,
            authoritative: old_active.last_markdown_authoritative,
        });
    }
    if let Some(message) = reject_msg {
        let _ = tx.send(StreamEvent::Error { message });
        drop(tx);
        spawn_xpc_stream_pump(rx, stream);
        return turn_id;
    }

    let ctrl = st.register_turn_control(turn_id, req.chat_id.clone());
    let st_clone = st.clone();

    let st_disconnect = st.clone();
    let tx_disconnect = tx.clone();
    let ctrl_disconnect = ctrl.clone();
    tokio::spawn(async move {
        tx_disconnect.closed().await;
        ctrl_disconnect.cancel.store(true, Ordering::Release);
        let orphaned_chat = st_disconnect
            .active_turns
            .lock()
            .remove(&turn_id)
            .map(|a| a.chat_id)
            .filter(|c| !c.is_empty());
        if let Some(cid) = orphaned_chat {
            st_disconnect.gemini.unwatch(&cid, Some(turn_id));
            if !ctrl_disconnect.finished_normally.load(Ordering::Acquire)
                && !ctrl_disconnect.stopped_once.swap(true, Ordering::AcqRel)
            {
                let _ = st_disconnect.gemini.stop_if_turn(&cid, Some(turn_id)).await;
            }
        }
    });

    let (submitted_tx, submitted_rx) = oneshot::channel::<Option<String>>();
    let tx_submitted = tx.clone();
    let ctrl_submitted = ctrl.clone();
    tokio::spawn(async move {
        if let Ok(maybe_cid) = submitted_rx.await {
            ctrl_submitted.submitted.store(true, Ordering::Release);
            if let Some(ref cid) = maybe_cid {
                *ctrl_submitted.chat_id.lock() = Some(cid.clone());
            }
            let _ = tx_submitted.send(StreamEvent::Submitted {
                turn_id,
                chat_id: maybe_cid,
            });
        }
    });

    tokio::spawn(async move {
        if tx.is_closed() {
            ctrl.cancel.store(true, Ordering::Release);
            st_clone.active_turns.lock().remove(&turn_id);
            let _ = ctrl.settled_tx.send(Some(Ok(SendTurnOutcome {
                submitted: false,
                chat_id: req.chat_id,
                stopped: true,
            })));
            return;
        }
        let images: Vec<PathBuf> = req.images.into_iter().map(PathBuf::from).collect();
        match st_clone
            .gemini
            .send_turn(SendTurnParams {
                turn_id,
                chat_id: req.chat_id,
                text: req.text,
                images,
                model: req.model,
                cancel: ctrl.cancel.clone(),
                submitted_tx: Some(submitted_tx),
            })
            .await
        {
            Ok(mut outcome) => {
                if outcome.submitted {
                    ctrl.submitted.store(true, Ordering::Release);
                }
                if let Some(ref cid) = outcome.chat_id {
                    *ctrl.chat_id.lock() = Some(cid.clone());
                }

                if outcome.submitted
                    && !outcome.stopped
                    && (ctrl.cancel.load(Ordering::Acquire) || tx.is_closed())
                {
                    let removed_active = st_clone.active_turns.lock().remove(&turn_id);
                    if let Some(ref cid) = outcome.chat_id {
                        st_clone.gemini.unwatch(cid, Some(turn_id));
                        if !ctrl.stopped_once.swap(true, Ordering::AcqRel) {
                            let _ = st_clone.gemini.stop_if_turn(cid, Some(turn_id)).await;
                        }
                    }
                    st_clone.mark_turn_finished(turn_id, true);
                    outcome.stopped = true;
                    let (chat_title, markdown, authoritative) = removed_active
                        .map(|a| {
                            (
                                a.last_chat_title,
                                a.last_markdown,
                                a.last_markdown_authoritative,
                            )
                        })
                        .unwrap_or((None, String::new(), false));
                    let _ = tx.send(StreamEvent::Done {
                        chat_id: outcome.chat_id.clone().unwrap_or_default(),
                        turn_id,
                        chat_title,
                        reason: "stopped".into(),
                        markdown,
                        authoritative,
                    });
                    let _ = ctrl.settled_tx.send(Some(Ok(outcome)));
                    return;
                }

                if !outcome.submitted || outcome.stopped {
                    let removed_active = st_clone.active_turns.lock().remove(&turn_id);
                    st_clone.mark_turn_finished(turn_id, true);
                    if !tx.is_closed() {
                        let (chat_title, markdown, authoritative) = removed_active
                            .map(|a| {
                                (
                                    a.last_chat_title,
                                    a.last_markdown,
                                    a.last_markdown_authoritative,
                                )
                            })
                            .unwrap_or((None, String::new(), false));
                        let _ = tx.send(StreamEvent::Done {
                            chat_id: outcome.chat_id.clone().unwrap_or_default(),
                            turn_id,
                            chat_title,
                            reason: "stopped".to_string(),
                            markdown,
                            authoritative,
                        });
                    }
                    let _ = ctrl.settled_tx.send(Some(Ok(outcome)));
                    return;
                }

                let chat_id = outcome.chat_id.clone().unwrap_or_default();
                let still_registered = {
                    let mut map = st_clone.active_turns.lock();
                    if let Some(active) = map.get_mut(&turn_id) {
                        active.chat_id = chat_id.clone();
                        true
                    } else {
                        false
                    }
                };
                if !still_registered {
                    if !chat_id.is_empty() {
                        st_clone.gemini.unwatch(&chat_id, Some(turn_id));
                        if !ctrl.stopped_once.swap(true, Ordering::AcqRel) {
                            let _ = st_clone.gemini.stop_if_turn(&chat_id, Some(turn_id)).await;
                        }
                    }
                    outcome.stopped = true;
                    let _ = ctrl.settled_tx.send(Some(Ok(outcome)));
                    return;
                }
                let _ = ctrl.settled_tx.send(Some(Ok(outcome)));
                if tx
                    .send(StreamEvent::Started {
                        chat_id: chat_id.clone(),
                        turn_id,
                    })
                    .is_err()
                {
                    st_clone.active_turns.lock().remove(&turn_id);
                    if !chat_id.is_empty() {
                        st_clone.gemini.unwatch(&chat_id, Some(turn_id));
                        if !ctrl.stopped_once.swap(true, Ordering::AcqRel) {
                            let _ = st_clone.gemini.stop_if_turn(&chat_id, Some(turn_id)).await;
                        }
                    }
                }
            }
            Err(message) => {
                st_clone.active_turns.lock().remove(&turn_id);
                let _ = ctrl.settled_tx.send(Some(Err(message.clone())));
                let _ = tx.send(StreamEvent::Error { message });
            }
        }
    });

    spawn_xpc_stream_pump(rx, stream);
    turn_id
}
