use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{anyhow, Result};
use objc2::runtime::ProtocolObject;
use objc2::AnyThread;
use objc2_app_kit::{NSImage, NSPasteboard, NSPasteboardItem, NSPasteboardWriting};
use objc2_foundation::{NSArray, NSData, NSString};

use super::super::app;
use super::super::ax::{El, Tree};
use super::super::skylight;
use super::super::ui::{ids, strip_gemini_ax_span_markers, unwrap_dsh_markdown_envelope};
use super::{image_uti, should_restore_clipboard, sleep_ms, wait_for, Driver};

type PasteboardBackup = Vec<Vec<(String, Vec<u8>)>>;

fn snapshot_pasteboard(pb: &NSPasteboard) -> PasteboardBackup {
    pb.pasteboardItems()
        .map(|items| {
            items
                .iter()
                .map(|item| {
                    item.types()
                        .iter()
                        .filter_map(|ty| {
                            let data = item.dataForType(&ty)?;
                            Some((ty.to_string(), data.to_vec()))
                        })
                        .collect()
                })
                .collect()
        })
        .unwrap_or_default()
}

fn restore_pasteboard(pb: &NSPasteboard, backup: PasteboardBackup) {
    pb.clearContents();
    if backup.is_empty() {
        return;
    }
    let mut restored: Vec<objc2::rc::Retained<ProtocolObject<dyn NSPasteboardWriting>>> =
        Vec::with_capacity(backup.len());
    for entries in backup {
        if entries.is_empty() {
            continue;
        }
        let item = NSPasteboardItem::new();
        for (ty, bytes) in entries {
            let ns_type = NSString::from_str(&ty);
            let ns_data = NSData::with_bytes(&bytes);
            let _ = item.setData_forType(&ns_data, &ns_type);
        }
        restored.push(ProtocolObject::from_retained(item));
    }
    if !restored.is_empty() {
        let arr = NSArray::from_retained_slice(&restored);
        let _ = pb.writeObjects(&arr);
    }
}

fn find_copy_markdown_menu_item(tree: &Tree, labels: &[String]) -> Option<El> {
    let mut found: Option<El> = None;
    tree.walk(
        &mut |t, _| {
            if found.is_some() || t.node.role != "AXMenu" {
                return;
            }
            for kid in &t.kids {
                if kid.node.role == "AXMenuItem" && kid.node.enabled {
                    let title = kid.node.title.trim();
                    let desc = kid.node.desc.trim();
                    if labels.iter().any(|l| {
                        (!title.is_empty() && title == l) || (!desc.is_empty() && desc == l)
                    }) {
                        found = Some(kid.el.clone());
                        return;
                    }
                }
            }
        },
        0,
    );
    found
}

fn is_paste_menu_title(title: &str) -> bool {
    matches!(title.trim(), "Paste" | "粘贴" | "貼上")
}

fn find_enabled_paste_in_tree(tree: &Tree) -> Option<El> {
    let mut found: Option<El> = None;
    tree.walk(
        &mut |t, _| {
            if found.is_some() || t.node.role != "AXMenu" {
                return;
            }
            for kid in &t.kids {
                if kid.node.role == "AXMenuItem"
                    && kid.node.enabled
                    && is_paste_menu_title(&kid.node.title)
                {
                    found = Some(kid.el.clone());
                    return;
                }
            }
        },
        0,
    );
    found
}

impl Driver {
    pub(super) fn find_paste_menu_item(&self) -> Option<El> {
        let app = self.app_el.as_ref()?;
        let bar = app.el_attr("AXMenuBar")?;
        let mut by_title = None;
        for top in bar.children() {
            for menu in top.children() {
                for item in menu.children() {
                    let cmd = item.str_attr("AXMenuItemCmdChar").unwrap_or_default();
                    let mods = item
                        .num_attr("AXMenuItemCmdModifiers")
                        .map(|n| n as i64)
                        .unwrap_or(-1);
                    if cmd.eq_ignore_ascii_case("v") && mods == 0 {
                        return Some(item);
                    }
                    if by_title.is_none() {
                        let t = item.str_attr("AXTitle").unwrap_or_default();
                        if is_paste_menu_title(&t) {
                            by_title = Some(item);
                        }
                    }
                }
            }
        }
        by_title
    }

    /// Locate the enabled `Paste` (`粘贴` / `Paste` / `貼上`) `AXMenuItem` inside an open
    /// `AXShowMenu` context menu without activating Gemini.
    fn find_context_paste_menu_item(&self, main_win: &Option<El>) -> Option<El> {
        if let Some(ref w) = main_win {
            let mut budget = 400;
            let tree = w.tree(14, &mut budget, &|n| {
                n.role == "AXRow"
                    || n.role == "AXOutline"
                    || n.role == "AXTable"
                    || n.id == ids::SHARED_SIDEBAR_LIST
            });
            if let Some(item) = find_enabled_paste_in_tree(&tree) {
                return Some(item);
            }
        }
        let app = self.app_el.as_ref()?;
        for child in app.children() {
            if child.str_attr("AXRole").as_deref() == Some("AXMenu") {
                let mut budget = 80;
                let tree = child.tree(3, &mut budget, &|_| false);
                if let Some(item) = find_enabled_paste_in_tree(&tree) {
                    return Some(item);
                }
            }
        }
        for win in app.els_attr("AXWindows") {
            if win.str_attr("AXSubrole").as_deref() == Some("AXStandardWindow") {
                continue;
            }
            let mut budget = 80;
            let tree = win.tree(4, &mut budget, &|_| false);
            if let Some(item) = find_enabled_paste_in_tree(&tree) {
                return Some(item);
            }
        }
        None
    }

    /// Zero-activation paste via `NSTextView`'s `AXShowMenu` context menu. Unlike the app menu bar's
    /// `Edit -> Paste` (which AppKit disables when `NSApp.keyWindow == nil`), the text view's context
    /// menu validates directly against the view and keeps `Paste` enabled while Gemini stays parked
    /// on the off-screen virtual display.
    fn trigger_context_menu_paste(
        &self,
        input: &El,
        main_win: &Option<El>,
        gpid: Option<i32>,
    ) -> bool {
        let live_input = self.pane().ok().and_then(|p| p.input);
        let target = live_input.as_ref().unwrap_or(input);
        // `AXShowMenu` blocks until the popup menu closes; use a short timeout so we can press Paste.
        target.set_timeout(0.28);
        let _ = target.perform("AXShowMenu");
        target.set_timeout(1.5);

        let item = wait_for(
            Duration::from_millis(320),
            Duration::from_millis(45),
            || self.find_context_paste_menu_item(main_win),
        );
        if let Some(it) = item {
            if it.press().is_ok() {
                return true;
            }
        }
        if let Some(p) = gpid {
            let _ = skylight::post_escape_to_pid(p);
        }
        false
    }

    pub(super) fn composer_attachment_count(&self) -> usize {
        let Ok(sel) = self.sel() else {
            return 0;
        };
        let Some(tree) = self.pane_tree() else {
            return 0;
        };
        let mut remove_count = 0usize;
        let mut preview_count = 0usize;
        let mut fallback_candidates: Vec<&Tree> = Vec::new();
        tree.walk(
            &mut |t, _| {
                let n = &t.node;
                if sel.is_composer_attachment_remove(n) {
                    remove_count += 1;
                }
                if sel.is_composer_attachment_preview(n) {
                    preview_count += 1;
                } else if n.role == "AXButton" && n.id.is_empty() {
                    fallback_candidates.push(t);
                }
            },
            0,
        );
        let fast = remove_count.max(preview_count);
        if fast > 0 {
            return fast;
        }
        // Future-proof fallback: count unlabelled composer buttons exposing a SwiftUI custom
        // remove-attachment AX action even if Gemini renames `Preview attachment`.
        fallback_candidates
            .into_iter()
            .filter(|t| {
                t.el.actions()
                    .iter()
                    .any(|a| sel.is_remove_attachment_action_name(a))
            })
            .count()
    }

    /// Remove any staged attachment chips from the composer by clicking explicit remove buttons
    /// or invoking the chip's SwiftUI custom remove-attachment AX action (zero hover/activation).
    pub(super) fn clear_composer_attachments(&self) {
        let Ok(sel) = self.sel() else {
            return;
        };
        for _ in 0..8 {
            let Some(tree) = self.pane_tree() else {
                return;
            };
            let mut remove_btns: Vec<El> = Vec::new();
            let mut preview_btns: Vec<El> = Vec::new();
            let mut fallback_btns: Vec<El> = Vec::new();
            tree.walk(
                &mut |t, _| {
                    let n = &t.node;
                    if sel.is_composer_attachment_remove(n) {
                        remove_btns.push(t.el.clone());
                    } else if sel.is_composer_attachment_preview(n) {
                        preview_btns.push(t.el.clone());
                    } else if n.role == "AXButton" && n.id.is_empty() {
                        fallback_btns.push(t.el.clone());
                    }
                },
                0,
            );

            let mut acted = false;
            for btn in remove_btns {
                if btn.press().is_ok() {
                    acted = true;
                }
            }
            if !acted {
                let candidates = if !preview_btns.is_empty() {
                    preview_btns
                } else {
                    fallback_btns
                };
                for btn in candidates {
                    if let Some(act) = btn
                        .actions()
                        .into_iter()
                        .find(|a| sel.is_remove_attachment_action_name(a))
                    {
                        if btn.perform(&act).is_ok() {
                            acted = true;
                        }
                    }
                }
            }
            if !acted {
                return;
            }
            sleep_ms(60);
        }
    }

    pub(super) fn write_image_to_pasteboard(pb: &NSPasteboard, path: &Path, bytes: &[u8]) -> isize {
        let uti = image_uti(path);
        let ns_data = NSData::with_bytes(bytes);
        let item = NSPasteboardItem::new();

        // Gemini.app's `ChatInputViewModel.addPastedImages` decodes `[NSImage]` from the pasteboard
        // and explicitly drops any pasted image lacking TIFF data ("dropping pasted image without TIFF data").
        // Always include canonical `public.tiff` alongside the original raster UTI (`public.png`/`public.jpeg`).
        if let Some(ns_img) = NSImage::initWithData(NSImage::alloc(), &ns_data) {
            if let Some(tiff_data) = ns_img.TIFFRepresentation() {
                let tiff_type = NSString::from_str("public.tiff");
                let _ = item.setData_forType(&tiff_data, &tiff_type);
            }
        }
        let ns_type = NSString::from_str(uti);
        let _ = item.setData_forType(&ns_data, &ns_type);

        pb.clearContents();
        let writers: [objc2::rc::Retained<ProtocolObject<dyn NSPasteboardWriting>>; 1] =
            [ProtocolObject::from_retained(item)];
        let arr = NSArray::from_retained_slice(&writers);
        let _ = pb.writeObjects(&arr);
        pb.changeCount()
    }

    /// Paste local image files into Gemini's composer via `NSPasteboard` (with TIFF + raster data)
    /// and a 3-tier verified delivery ladder, confirming each attachment chip mounts in the composer
    /// before restoring the user's previous clipboard contents and foreground window focus.
    pub(super) fn paste_images(
        &self,
        input: &El,
        images: &[PathBuf],
        cancel: Option<&AtomicBool>,
    ) -> Result<usize> {
        if images.is_empty() {
            return Ok(0);
        }
        objc2::rc::autoreleasepool(|_| self.paste_images_inner(input, images, cancel))
    }

    pub(super) fn paste_images_inner(
        &self,
        input: &El,
        images: &[PathBuf],
        cancel: Option<&AtomicBool>,
    ) -> Result<usize> {
        let focus = app::FocusPreserver::capture_guarded();
        let pb = NSPasteboard::generalPasteboard();
        // Snapshot current pasteboard items so we can restore them afterwards if untouched by user.
        let backup = snapshot_pasteboard(&pb);

        let gpid = self.pid.or_else(app::pid);
        let main_win = self.main_window();
        let main_wid = main_win.as_ref().and_then(El::window_id);
        let mut expected_change_count = pb.changeCount();
        let mut wrote_clipboard = false;
        let mut user_modified_clipboard = false;
        let mut used_activation = false;
        let mut pasted = 0usize;
        let mut paste_err: Option<anyhow::Error> = None;

        // Hold `menu_guard` across the paste sequence so async `WorkspaceFocusObserver` callbacks do
        // not dismiss the virtual-display `AXShowMenu` popup mid-click.
        let menu_guard = app::begin_menu_interaction();

        for path in images {
            if cancel.map(|c| c.load(Ordering::Acquire)).unwrap_or(false) {
                break;
            }
            let bytes = match std::fs::read(path) {
                Ok(b) => b,
                Err(e) => {
                    log::warn!("读取待粘贴图片失败（{}）：{e}", path.display());
                    paste_err = Some(anyhow!("读取待粘贴图片失败（{}）：{e}", path.display()));
                    break;
                }
            };
            if pb.changeCount() != expected_change_count {
                user_modified_clipboard = true;
            }
            let before_count = self.composer_attachment_count();
            expected_change_count = Self::write_image_to_pasteboard(&pb, path, &bytes);
            wrote_clipboard = true;

            let wait_attached = |timeout_ms: u64| -> Option<usize> {
                wait_for(
                    Duration::from_millis(timeout_ms),
                    Duration::from_millis(55),
                    || {
                        let cur = self.composer_attachment_count();
                        (cur > before_count).then_some(cur)
                    },
                )
            };

            let focus_composer = || {
                if let Some(ref w) = main_win {
                    let _ = w.set_bool("AXMain", true);
                }
                let live_input = self.pane().ok().and_then(|p| p.input);
                let target = live_input.as_ref().unwrap_or(input);
                let _ = target.set_bool("AXFocused", true);
                sleep_ms(30);
            };

            let mut attached_after: Option<(u8, usize)> = None;

            // Tier 1: Zero-activation `AXShowMenu` -> `Paste` on `AXTextArea`.
            if self.trigger_context_menu_paste(input, &main_win, gpid) {
                if let Some(cnt) = wait_attached(900) {
                    attached_after = Some((1, cnt));
                }
            }

            // Tier 2: Zero-activation menu bar `Edit -> Paste` or targeted `CGEventPostToPid` Cmd+V.
            if attached_after.is_none() {
                if let Some(item) = self.find_paste_menu_item() {
                    if item.bool_attr("AXEnabled") != Some(false) && item.press().is_ok() {
                        if let Some(cnt) = wait_attached(600) {
                            attached_after = Some((2, cnt));
                        }
                    }
                }
            }
            if attached_after.is_none() {
                if let Some(p) = gpid {
                    focus_composer();
                    if skylight::post_cmd_v_to_pid(p).is_ok() {
                        if let Some(cnt) = wait_attached(650) {
                            attached_after = Some((2, cnt));
                        }
                    }
                }
            }

            // Tier 3: Last-resort brief SkyLight key-window pulse; immediately bounce focus back
            // before polling `wait_attached` so Gemini never lingers in the foreground.
            if attached_after.is_none() {
                if let Some(p) = gpid {
                    if skylight::activate_window_or_process(p, main_wid) {
                        used_activation = true;
                        sleep_ms(35);
                    }
                    focus_composer();
                    let pressed_menu = self
                        .find_paste_menu_item()
                        .filter(|it| it.bool_attr("AXEnabled") != Some(false))
                        .map(|it| it.press().is_ok())
                        .unwrap_or(false);
                    if !pressed_menu {
                        let _ = skylight::post_cmd_v_to_pid(p);
                    }
                    if used_activation {
                        focus.restore_settled(Duration::from_millis(60));
                    }
                    if let Some(cnt) = wait_attached(1200) {
                        attached_after = Some((3, cnt));
                    }
                }
            }

            match attached_after {
                Some((tier, cnt)) => {
                    pasted += 1;
                    log::info!(
                        "pasted image into Gemini composer (tier={tier}, attachments={before_count}->{cnt}): {}",
                        path.display()
                    );
                    sleep_ms(120);
                }
                None => {
                    log::warn!(
                        "粘贴图片后未检测到 Gemini 附件芯片（attachments={before_count}）：{}",
                        path.display()
                    );
                    paste_err = Some(anyhow!(
                        "粘贴图片失败，未检测到 Gemini 附件芯片：{}",
                        path.display()
                    ));
                    break;
                }
            }
        }

        drop(menu_guard);
        if used_activation {
            focus.restore_settled(Duration::from_millis(90));
        } else {
            focus.restore_if_stolen();
        }

        // Only restore previous clipboard contents if the user didn't copy something new meanwhile.
        if should_restore_clipboard(
            wrote_clipboard,
            user_modified_clipboard,
            pb.changeCount(),
            expected_change_count,
        ) {
            restore_pasteboard(&pb, backup);
        }

        if let Some(err) = paste_err {
            return Err(err);
        }
        Ok(pasted)
    }

    /// Silently triggers Gemini's response action-bar Copy button to harvest the original
    /// lossless Markdown when a turn was rendered as rich text (without a `~~~~dsh-md` envelope),
    /// restoring the user's previous clipboard contents immediately afterwards.
    pub fn copy_response_markdown(&self, copy_btn: &El) -> Option<String> {
        objc2::rc::autoreleasepool(|_| self.copy_response_markdown_inner(copy_btn))
    }

    fn copy_response_markdown_inner(&self, copy_btn: &El) -> Option<String> {
        let focus = app::FocusPreserver::capture_guarded();
        let pb = NSPasteboard::generalPasteboard();
        let backup = snapshot_pasteboard(&pb);
        let before_count = pb.changeCount();
        let gpid = self.pid.or_else(app::pid);
        let main_win = self.main_window();
        let menu_guard = app::begin_menu_interaction();

        let _ = copy_btn.press();
        let mut changed = wait_for(
            Duration::from_millis(240),
            Duration::from_millis(25),
            || {
                let c = pb.changeCount();
                (c != before_count).then_some(c)
            },
        );

        // If pressing the Copy button opened a format menu (e.g. "Copy as Markdown" / "Copy"),
        // select the Markdown option and dismiss the menu if nothing matched.
        if changed.is_none() {
            let labels: Vec<String> = self
                .sel
                .as_ref()
                .map(|s| s.response_copy_markdown_labels.clone())
                .unwrap_or_else(|| vec!["Copy as Markdown".into(), "Copy response".into()]);
            let menu_item = wait_for(
                Duration::from_millis(200),
                Duration::from_millis(35),
                || {
                    if let Some(ref w) = main_win {
                        let mut budget = 350;
                        let tree = w.tree(12, &mut budget, &|n| {
                            n.role == "AXRow"
                                || n.role == "AXOutline"
                                || n.role == "AXTable"
                                || n.id == ids::SHARED_SIDEBAR_LIST
                        });
                        if let Some(item) = find_copy_markdown_menu_item(&tree, &labels) {
                            return Some(item);
                        }
                    }
                    if let Some(app_el) = self.app_el.as_ref() {
                        for child in app_el.children() {
                            if child.str_attr("AXRole").as_deref() == Some("AXMenu") {
                                let mut budget = 80;
                                let tree = child.tree(3, &mut budget, &|_| false);
                                if let Some(item) = find_copy_markdown_menu_item(&tree, &labels) {
                                    return Some(item);
                                }
                            }
                        }
                    }
                    None
                },
            );
            if let Some(item) = menu_item {
                let _ = item.press();
                changed = wait_for(
                    Duration::from_millis(240),
                    Duration::from_millis(25),
                    || {
                        let c = pb.changeCount();
                        (c != before_count).then_some(c)
                    },
                );
            } else if let Some(p) = gpid {
                let _ = skylight::post_escape_to_pid(p);
            }
        }

        let mut result: Option<String> = None;
        if let Some(after_count) = changed {
            let utf8_type = NSString::from_str("public.utf8-plain-text");
            if let Some(ns_text) = pb.stringForType(&utf8_type) {
                let raw = ns_text.to_string();
                let unwrapped = unwrap_dsh_markdown_envelope(&raw, true);
                let cleaned = strip_gemini_ax_span_markers(&unwrapped, true);
                if !cleaned.trim().is_empty() {
                    result = Some(cleaned);
                }
            }
            if should_restore_clipboard(true, false, pb.changeCount(), after_count) {
                restore_pasteboard(&pb, backup);
            }
        }

        drop(menu_guard);
        focus.restore_if_stolen();
        result
    }
}
