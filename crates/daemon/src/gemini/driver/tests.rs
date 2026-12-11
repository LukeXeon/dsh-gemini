use super::*;
use objc2_app_kit::NSPasteboard;
use objc2_foundation::NSString;

#[test]
pub(super) fn composer_text_matches_tolerates_minor_normalization_on_large_dsh_prompts() {
    let header = "<dsh-turn sid=\"session-123\" turn=\"abc\" mcp=\"dsh\" />\n\n";
    let body = "x".repeat(5000);
    let full = format!("{header}{body}");
    let want = norm(&full);

    // Exact match passes.
    assert!(composer_text_matches(&full, &want));

    // Large prompt with 12 control/whitespace chars stripped by NSTextView still passes
    // without triggering unnecessary `AXFocused = true` fallback.
    let slightly_shorter = format!("{header}{}", "x".repeat(4988));
    assert!(composer_text_matches(&slightly_shorter, &want));

    // Different prompt with wrong prefix or stale draft is rejected.
    let wrong_prefix = format!(
        "<dsh-turn sid=\"other\" turn=\"999\" mcp=\"dsh\" />\n\n{}",
        "x".repeat(5000)
    );
    assert!(!composer_text_matches(&wrong_prefix, &want));

    // Empty or truncated draft is rejected.
    assert!(!composer_text_matches("", &want));
    assert!(!composer_text_matches(&format!("{header}short"), &want));
}

#[test]
fn composer_text_matches_validates_short_prompts_strictly() {
    assert!(composer_text_matches("  hello \n ", &norm("hello")));
    assert!(!composer_text_matches(
        "completely wrong draft",
        &norm("hello")
    ));
    assert!(!composer_text_matches("world", &norm("hello")));
    assert!(!composer_text_matches(
        "completely wrong draft",
        &norm("short prompt")
    ));
    assert!(composer_text_matches("hello world", &norm("hello world!")));
    assert!(!composer_text_matches(
        "goodbye mars",
        &norm("hello world!")
    ));
}

#[test]
fn wait_for_cancellable_exits_in_milliseconds_when_cancelled() {
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    let cancel_bg = cancel.clone();
    let handle = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(25));
        cancel_bg.store(true, Ordering::Release);
    });
    let start = Instant::now();
    let res: Option<Option<i32>> = wait_for_cancellable(
        Duration::from_secs(15),
        Duration::from_millis(10),
        &cancel,
        || None,
    );
    let elapsed = start.elapsed();
    let _ = handle.join();
    assert_eq!(res, Some(None));
    assert!(elapsed < Duration::from_millis(500), "took {elapsed:?}");
}

#[test]
fn clipboard_restore_guard_protects_user_edits_and_skips_when_unwritten() {
    // Normal case: wrote clipboard, user never modified, change count still matches -> restore.
    assert!(should_restore_clipboard(true, false, 10, 10));
    // Never wrote clipboard (e.g. cancelled or file read failed on first image) -> skip restore.
    assert!(!should_restore_clipboard(false, false, 10, 10));
    // User modified clipboard between multi-image writes -> skip restore even if final count matches.
    assert!(!should_restore_clipboard(true, true, 12, 12));
    // User modified clipboard after last write -> skip restore.
    assert!(!should_restore_clipboard(true, false, 13, 12));
}

#[test]
fn write_image_to_pasteboard_populates_tiff_and_raster_uti() {
    // Minimal valid 1x1 PNG
    let png_1x1: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0xF8,
        0xCF, 0xC0, 0xF0, 0x1F, 0x00, 0x05, 0x00, 0x01, 0xFF, 0x89, 0x99, 0x3D, 0x1D, 0x00, 0x00,
        0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    objc2::rc::autoreleasepool(|_| {
        let pb = NSPasteboard::pasteboardWithUniqueName();
        Driver::write_image_to_pasteboard(&pb, Path::new("shot.png"), png_1x1);
        let tiff_ty = NSString::from_str("public.tiff");
        let png_ty = NSString::from_str("public.png");
        let tiff_data = pb.dataForType(&tiff_ty);
        let png_data = pb.dataForType(&png_ty);
        assert!(
            tiff_data.is_some_and(|d| !d.is_empty()),
            "must write public.tiff so Gemini ChatInputViewModel.addPastedImages accepts image"
        );
        assert!(
            png_data.is_some_and(|d| d.len() == png_1x1.len()),
            "must preserve original raster UTI data"
        );
        pb.clearContents();
        unsafe {
            let _: () = objc2::msg_send![&pb, releaseGlobally];
        }
    });
}
