use super::*;

#[test]
fn own_process_path_resolves() {
    let me = std::process::id() as i32;
    assert!(alive(me));
    assert!(pid_path(me).is_some());
}

#[test]
fn restore_target_pid_prefers_live_non_gemini_and_falls_back_to_cached() {
    let is_alive = |p: i32| matches!(p, 101 | 202 | 500 | 999);
    // Valid preferred_pid wins over cached_pid.
    assert_eq!(
        resolve_restore_target_pid(Some(101), 202, Some(999), 500, false, is_alive),
        Some(101)
    );
    // Preferred PID equal to Gemini's PID is rejected; falls back to cached non-Gemini PID.
    assert_eq!(
        resolve_restore_target_pid(Some(999), 202, Some(999), 500, false, is_alive),
        Some(202)
    );
    // Hidden daemon own_pid is rejected; falls back to cached user app PID.
    assert_eq!(
        resolve_restore_target_pid(Some(500), 202, Some(999), 500, false, is_alive),
        Some(202)
    );
    // Visible daemon control panel own_pid is preserved.
    assert_eq!(
        resolve_restore_target_pid(Some(500), 202, Some(999), 500, true, is_alive),
        Some(500)
    );
    // Dead preferred PID falls back to live cached PID.
    assert_eq!(
        resolve_restore_target_pid(Some(404), 202, Some(999), 500, false, is_alive),
        Some(202)
    );
    // Neither valid -> None (never activates Gemini or dead PID).
    assert_eq!(
        resolve_restore_target_pid(Some(999), 999, Some(999), 500, false, is_alive),
        None
    );
    assert_eq!(
        resolve_restore_target_pid(None, 0, Some(999), 500, false, is_alive),
        None
    );
}

#[test]
fn menu_interaction_guard_tracks_nested_scopes_cleanly() {
    assert!(!is_menu_interaction_in_flight());
    {
        let _g1 = begin_menu_interaction();
        assert!(is_menu_interaction_in_flight());
        {
            let _g2 = begin_menu_interaction();
            assert!(is_menu_interaction_in_flight());
        }
        assert!(is_menu_interaction_in_flight());
    }
    assert!(!is_menu_interaction_in_flight());
}

#[test]
fn eligible_front_pid_excludes_hidden_daemon_and_gemini() {
    // Hidden daemon (own_pid = 500, own_panel_visible = false) is never recorded as target.
    assert!(!is_eligible_front_pid(500, Some(999), 500, false));
    // Visible control panel (own_panel_visible = true) IS preserved when focused by user.
    assert!(is_eligible_front_pid(500, Some(999), 500, true));
    // Gemini.app itself is never eligible.
    assert!(!is_eligible_front_pid(999, Some(999), 500, true));
    // Normal user app is always eligible.
    assert!(is_eligible_front_pid(321, Some(999), 500, false));
}

#[test]
fn canonical_omnichat_and_auxiliary_window_classification_rejects_false_positives() {
    let mk = |title: &str, id: &str| super::super::ax::Node {
        role: "AXWindow".into(),
        subrole: "AXStandardWindow".into(),
        title: title.into(),
        id: id.into(),
        ..Default::default()
    };

    assert!(is_canonical_omnichat_title("Gemini"));
    assert!(is_canonical_omnichat_title("Gemini - 新对话"));
    assert!(!is_canonical_omnichat_title("Gemini 迷你对话"));
    assert!(!is_canonical_omnichat_title("Gemini 设置"));
    assert!(!is_canonical_omnichat_title("Gemini 的声音"));

    assert!(!is_auxiliary_window_node(&mk("Gemini", "")));
    assert!(!is_auxiliary_window_node(&mk("Gemini - 代码重构", "")));
    assert!(is_auxiliary_window_node(&mk("设置", "")));
    assert!(is_auxiliary_window_node(&mk("用量限额", "")));
    assert!(is_auxiliary_window_node(&mk("Gemini 迷你对话", "")));
    assert!(is_auxiliary_window_node(&mk("Gemini Mini Chat", "")));
    assert!(is_auxiliary_window_node(&mk("Gemini 设置", "")));
    assert!(is_auxiliary_window_node(&mk("Gemini 的声音", "")));
}

#[test]
fn pack_and_unpack_focus_target_round_trips_pid_and_wid() {
    assert_eq!(unpack_focus_target(pack_focus_target(0, Some(99))), None);
    assert_eq!(unpack_focus_target(pack_focus_target(-1, Some(99))), None);
    assert_eq!(
        unpack_focus_target(pack_focus_target(1234, None)),
        Some(FocusTarget {
            pid: 1234,
            wid: None,
        })
    );
    assert_eq!(
        unpack_focus_target(pack_focus_target(1234, Some(0))),
        Some(FocusTarget {
            pid: 1234,
            wid: None,
        })
    );
    assert_eq!(
        unpack_focus_target(pack_focus_target(54321, Some(0xdead_beef))),
        Some(FocusTarget {
            pid: 54321,
            wid: Some(0xdead_beef),
        })
    );
}

#[test]
fn saved_window_pos_locks_first_physical_coords_until_explicit_restore() {
    let saved = Mutex::new(None);
    let vbounds = Some(super::super::virtual_display::DisplayRect {
        x: 1512.0,
        y: 981.0,
        w: 1440.0,
        h: 900.0,
    });
    let corner = (2951.0, 1880.0);

    // Initial user main-screen position is captured.
    maybe_save_physical_window_pos(&saved, (240.0, 120.0), vbounds, corner);
    assert_eq!(*saved.lock(), Some((240.0, 120.0)));

    // Transient background `makeKeyAndOrderFront` jump to `(107, 191)` must NOT overwrite it.
    maybe_save_physical_window_pos(&saved, (107.0, 191.0), vbounds, corner);
    assert_eq!(*saved.lock(), Some((240.0, 120.0)));

    // Once explicitly shown (`take()`), the user's new position on next hide IS captured.
    let _ = saved.lock().take();
    maybe_save_physical_window_pos(&saved, (360.0, 180.0), vbounds, corner);
    assert_eq!(*saved.lock(), Some((360.0, 180.0)));
}

#[test]
fn own_panel_focus_records_cached_window_id_without_ax_ipc() {
    set_own_panel_window_id(4242);
    assert_eq!(own_panel_window_id(), Some(4242));
    record_own_panel_focused();
    assert!(is_own_panel_visible());
    assert_eq!(
        load_front_target(),
        Some(FocusTarget {
            pid: std::process::id() as i32,
            wid: Some(4242),
        })
    );
    set_own_panel_window_id(0);
    set_own_panel_visible(false);
}

#[test]
fn restore_window_id_prefers_cached_wid_before_cross_process_ax_fallback() {
    let mut fallback_called = false;
    let cached = Some(FocusTarget {
        pid: 321,
        wid: Some(777),
    });
    let wid = select_restore_window_id(321, None, cached, |_| {
        fallback_called = true;
        Some(999)
    });
    assert_eq!(wid, Some(777));
    assert!(
        !fallback_called,
        "must reuse cached.wid without cross-process AX IPC"
    );

    // When preferred has its own wid, preferred wins over cached.
    let preferred = Some(FocusTarget {
        pid: 321,
        wid: Some(888),
    });
    let wid2 = select_restore_window_id(321, preferred, cached, |_| {
        panic!("fallback must not run when preferred.wid is present");
    });
    assert_eq!(wid2, Some(888));

    // When neither preferred nor cached has a matching wid, fallback runs.
    let wid3 = select_restore_window_id(321, None, None, |_| Some(555));
    assert_eq!(wid3, Some(555));
}
