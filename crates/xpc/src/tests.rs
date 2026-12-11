use super::*;
use serde_json::json;

#[tokio::test]
async fn anonymous_xpc_rpc_and_error_handling() {
    let handler: XpcRequestHandler = Arc::new(|req| {
        Box::pin(async move {
            match req.method.as_str() {
                "echo" => {
                    let mut v: serde_json::Value =
                        serde_json::from_slice(&req.payload).unwrap_or_default();
                    v["peerPid"] = json!(req.peer_pid);
                    Ok(serde_json::to_vec(&v).unwrap())
                }
                "fail" => Err("boom from server".into()),
                other => Err(format!("unknown method: {other}")),
            }
        })
    });

    let (server, endpoint) =
        XpcServer::bind_anonymous(tokio::runtime::Handle::current(), handler).unwrap();
    let client = XpcClient::connect_endpoint(&endpoint).unwrap();

    let body = serde_json::to_vec(&json!({ "hello": "xpc" })).unwrap();
    let reply = client
        .request("echo", &body, Some(Duration::from_secs(5)))
        .await
        .unwrap();
    let parsed: serde_json::Value = serde_json::from_slice(&reply).unwrap();
    assert_eq!(parsed["hello"], "xpc");
    assert_eq!(parsed["peerPid"], std::process::id());

    let err = client
        .request("fail", b"{}", Some(Duration::from_secs(5)))
        .await
        .unwrap_err();
    assert!(matches!(err, XpcError::Remote(msg) if msg == "boom from server"));

    server.shutdown();
}

#[tokio::test]
async fn anonymous_xpc_stream_delivers_events_and_detects_disconnect() {
    let disconnect_flag = Arc::new(AtomicBool::new(false));
    let disconnect_flag_srv = disconnect_flag.clone();

    let handler: XpcRequestHandler = Arc::new(move |req| {
        let flag = disconnect_flag_srv.clone();
        Box::pin(async move {
            match req.method.as_str() {
                "stream_ok" => {
                    let stream = req.stream.expect("stream sender");
                    tokio::spawn(async move {
                        for seq in 1..=3u64 {
                            let ev = serde_json::to_vec(&json!({ "step": seq })).unwrap();
                            assert!(stream.send_event(seq, &ev));
                            tokio::time::sleep(Duration::from_millis(10)).await;
                        }
                        stream.finish();
                    });
                    Ok(serde_json::to_vec(&json!({ "started": true })).unwrap())
                }
                "stream_until_drop" => {
                    let stream = req.stream.expect("stream sender");
                    tokio::spawn(async move {
                        let _ = stream.send_event(1, br#"{"alive":true}"#);
                        stream.closed().await;
                        flag.store(true, Ordering::Release);
                    });
                    Ok(serde_json::to_vec(&json!({ "started": true })).unwrap())
                }
                _ => Err("unknown".into()),
            }
        })
    });

    let (server, endpoint) =
        XpcServer::bind_anonymous(tokio::runtime::Handle::current(), handler).unwrap();
    let client = XpcClient::connect_endpoint(&endpoint).unwrap();

    let mut stream = client
        .open_stream("stream_ok", b"{}", Some(Duration::from_secs(5)))
        .await
        .unwrap();
    let init: serde_json::Value = serde_json::from_slice(&stream.initial_reply).unwrap();
    assert_eq!(init["started"], true);

    let mut received = Vec::new();
    while let Some(ev) = stream.next_event().await {
        let ev = ev.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&ev.payload).unwrap();
        received.push((ev.seq, v["step"].as_u64().unwrap()));
    }
    assert_eq!(received, vec![(1, 1), (2, 2), (3, 3)]);

    let mut stream2 = client
        .open_stream("stream_until_drop", b"{}", Some(Duration::from_secs(5)))
        .await
        .unwrap();
    let first = stream2.next_event().await.unwrap().unwrap();
    assert_eq!(first.seq, 1);
    drop(stream2);

    for _ in 0..50 {
        if disconnect_flag.load(Ordering::Acquire) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        disconnect_flag.load(Ordering::Acquire),
        "server should observe client stream drop via XPC_ERROR_CONNECTION_INVALID"
    );

    server.shutdown();
}

#[tokio::test]
async fn anonymous_xpc_peer_disconnect_hook_fires() {
    let seen_peer = Arc::new(AtomicU64::new(0));
    let disconnected_peer = Arc::new(AtomicU64::new(0));

    let seen_clone = seen_peer.clone();
    let handler: XpcRequestHandler = Arc::new(move |req| {
        seen_clone.store(req.peer_id, Ordering::Release);
        Box::pin(async move { Ok(serde_json::to_vec(&json!({ "peerId": req.peer_id })).unwrap()) })
    });
    let disc_clone = disconnected_peer.clone();
    let on_disconnect: PeerDisconnectHook = Arc::new(move |peer_id| {
        disc_clone.store(peer_id, Ordering::Release);
    });

    let (server, endpoint) = XpcServer::bind_anonymous_with_disconnect(
        tokio::runtime::Handle::current(),
        handler,
        Some(on_disconnect),
    )
    .unwrap();
    let client = XpcClient::connect_endpoint(&endpoint).unwrap();
    let reply = client
        .request("ping", b"{}", Some(Duration::from_secs(5)))
        .await
        .unwrap();
    let parsed: serde_json::Value = serde_json::from_slice(&reply).unwrap();
    let pid = parsed["peerId"].as_u64().unwrap();
    assert!(pid > 0);
    assert_eq!(seen_peer.load(Ordering::Acquire), pid);

    client.cancel();
    drop(client);

    for _ in 0..50 {
        if disconnected_peer.load(Ordering::Acquire) == pid {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        disconnected_peer.load(Ordering::Acquire),
        pid,
        "disconnect hook should fire with the disconnected peer_id"
    );

    server.shutdown();
}

#[tokio::test]
async fn immediate_finish_and_cancelled_open_stream_future_do_not_drop_or_spin() {
    let handler: XpcRequestHandler = Arc::new(|req| {
        Box::pin(async move {
            match req.method.as_str() {
                "burst_finish" => {
                    let stream = req.stream.expect("stream sender");
                    // Synchronously enqueue tail events + finish before initial reply returns.
                    assert!(stream.send_event(1, br#"{"n":1}"#));
                    assert!(stream.send_event(2, br#"{"n":2}"#));
                    stream.finish();
                    Ok(br#"{"ok":true}"#.to_vec())
                }
                "slow_open" => {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    Ok(br#"{"ok":true}"#.to_vec())
                }
                _ => Err("unknown".into()),
            }
        })
    });

    let (server, endpoint) =
        XpcServer::bind_anonymous(tokio::runtime::Handle::current(), handler).unwrap();
    let client = XpcClient::connect_endpoint(&endpoint).unwrap();

    for _ in 0..8 {
        let mut stream = client
            .open_stream("burst_finish", b"{}", Some(Duration::from_secs(5)))
            .await
            .unwrap();
        let mut seqs = Vec::new();
        while let Some(ev) = stream.next_event().await {
            seqs.push(ev.unwrap().seq);
        }
        assert_eq!(seqs, vec![1, 2]);
    }

    // Cancel `open_stream` while awaiting initial reply; background task must exit cleanly.
    let res = client
        .open_stream("slow_open", b"{}", Some(Duration::from_millis(25)))
        .await;
    assert!(matches!(res, Err(XpcError::Timeout(_))));
    tokio::time::sleep(Duration::from_millis(40)).await;

    server.shutdown();
}

#[tokio::test]
async fn stream_eof_ack_timeout_is_relaxed_and_disconnect_exits_fast() {
    assert_eq!(STREAM_EOF_ACK_TIMEOUT, Duration::from_millis(1_500));

    let finished_flag = Arc::new(AtomicBool::new(false));
    let finished_srv = finished_flag.clone();
    let handler: XpcRequestHandler = Arc::new(move |req| {
        let flag = finished_srv.clone();
        Box::pin(async move {
            let stream = req.stream.expect("stream sender");
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(60)).await;
                stream.finish();
                stream.closed().await;
                flag.store(true, Ordering::Release);
            });
            Ok(br#"{"ok":true}"#.to_vec())
        })
    });

    let (server, endpoint) =
        XpcServer::bind_anonymous(tokio::runtime::Handle::current(), handler).unwrap();
    let client = XpcClient::connect_endpoint(&endpoint).unwrap();
    let stream = client
        .open_stream("finish_after_drop", b"{}", Some(Duration::from_secs(5)))
        .await
        .unwrap();
    // Drop client stream before server calls `finish()`; server must exit quickly rather than wait 1.5s.
    drop(stream);
    let start = std::time::Instant::now();
    while !finished_flag.load(Ordering::Acquire) && start.elapsed() < Duration::from_millis(800) {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(
        finished_flag.load(Ordering::Acquire),
        "disconnected stream finish must exit immediately without waiting full EOF ACK timeout"
    );
    server.shutdown();
}
