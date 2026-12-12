//! Codex-style floating Accessibility authorization window.
//!
//! Opens alongside macOS System Settings -> Privacy & Security -> Accessibility and
//! presents a native `NSDraggingSource` tile for `DeepGemini.app` so the user can
//! drag the app icon directly into the Accessibility permission list.

use std::cell::{Cell, RefCell};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{define_class, msg_send, sel, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSBackingStoreType, NSBezelStyle, NSBox, NSBoxType, NSButton, NSColor, NSDragOperation,
    NSDraggingContext, NSDraggingItem, NSDraggingSession, NSDraggingSource, NSEvent,
    NSFloatingWindowLevel, NSFont, NSImageAlignment, NSImageScaling, NSImageView, NSPanel,
    NSScreen, NSTextAlignment, NSTextField, NSView, NSWindowCollectionBehavior, NSWindowStyleMask,
    NSWindowTitleVisibility, NSWorkspace,
};
use objc2_foundation::{
    NSArray, NSBundle, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSURL,
};

const WIN_WIDTH: f64 = 350.0;
const WIN_HEIGHT: f64 = 330.0;
/// Minimum pointer movement squared (3pt) before starting an AppKit drag session.
const DRAG_THRESHOLD_SQ: f64 = 9.0;

thread_local! {
    static GUIDE_PANEL: RefCell<Option<Retained<NSPanel>>> = const { RefCell::new(None) };
    static ACTION_TARGET: RefCell<Option<Retained<GuideActionTarget>>> = const { RefCell::new(None) };
    /// Tracks `(down_x, down_y, session_started)` on the main thread so `mouseDragged:` initiates
    /// at most one `NSDraggingSession` per mouse press.
    static DRAG_PRESS_STATE: Cell<Option<(f64, f64, bool)>> = const { Cell::new(None) };
}

static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
static GUIDE_VISIBLE: AtomicBool = AtomicBool::new(false);

pub fn register_app_handle(handle: tauri::AppHandle) {
    let _ = APP_HANDLE.set(handle);
}

pub fn show_async() {
    if let Some(handle) = APP_HANDLE.get() {
        let _ = handle.run_on_main_thread(|| {
            if let Some(mtm) = MainThreadMarker::new() {
                show(mtm);
            }
        });
    }
}

pub fn close_async() {
    if !GUIDE_VISIBLE.load(Ordering::Acquire) {
        return;
    }
    if let Some(handle) = APP_HANDLE.get() {
        let _ = handle.run_on_main_thread(|| {
            if let Some(mtm) = MainThreadMarker::new() {
                close(mtm);
            }
        });
    }
}

/// Resolve the `.app` bundle path to drag into System Settings.
pub fn app_bundle_path() -> PathBuf {
    let bundle_path = NSBundle::mainBundle().bundlePath().to_string();
    let p = PathBuf::from(&bundle_path);
    if bundle_path.ends_with(".app") && p.exists() {
        return p;
    }
    let sys_app = PathBuf::from("/Applications/DeepGemini.app");
    if sys_app.exists() {
        return sys_app;
    }
    let home_app = crate::types::home_dir().join("Applications/DeepGemini.app");
    if home_app.exists() {
        return home_app;
    }
    if let Ok(exe) = std::env::current_exe() {
        for anc in exe.ancestors() {
            if anc.extension().map(|e| e == "app").unwrap_or(false) && anc.exists() {
                return anc.to_path_buf();
            }
        }
        return exe;
    }
    p
}

pub fn open_system_settings_accessibility() -> Result<(), String> {
    Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法打开系统设置：{e}"))
}

define_class!(
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "DeepGeminiDraggableAppView"]
    struct DraggableAppView;

    unsafe impl NSObjectProtocol for DraggableAppView {}

    unsafe impl NSDraggingSource for DraggableAppView {
        #[unsafe(method(draggingSession:sourceOperationMaskForDraggingContext:))]
        fn dragging_session_mask(
            &self,
            _session: &NSDraggingSession,
            _context: NSDraggingContext,
        ) -> NSDragOperation {
            NSDragOperation::Copy | NSDragOperation::Link | NSDragOperation::Generic
        }
    }

    impl DraggableAppView {
        #[unsafe(method(acceptsFirstMouse:))]
        fn accepts_first_mouse(&self, _event: Option<&NSEvent>) -> bool {
            true
        }

        #[unsafe(method(mouseDownCanMoveWindow))]
        fn mouse_down_can_move_window(&self) -> bool {
            false
        }

        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            let loc = self.convertPoint_fromView(event.locationInWindow(), None);
            DRAG_PRESS_STATE.with(|s| s.set(Some((loc.x, loc.y, false))));
        }

        #[unsafe(method(mouseUp:))]
        fn mouse_up(&self, _event: &NSEvent) {
            DRAG_PRESS_STATE.with(|s| s.set(None));
        }

        #[unsafe(method(mouseDragged:))]
        fn mouse_dragged(&self, event: &NSEvent) {
            let loc = self.convertPoint_fromView(event.locationInWindow(), None);
            let should_start = DRAG_PRESS_STATE.with(|s| match s.get() {
                Some((sx, sy, false)) => {
                    let dx = loc.x - sx;
                    let dy = loc.y - sy;
                    if dx * dx + dy * dy >= DRAG_THRESHOLD_SQ {
                        s.set(Some((sx, sy, true)));
                        true
                    } else {
                        false
                    }
                }
                _ => false,
            });
            if !should_start {
                return;
            }

            let path = app_bundle_path();
            if !path.exists() {
                return;
            }
            let ns_path = NSString::from_str(&path.to_string_lossy());
            let url = NSURL::fileURLWithPath(&ns_path);
            let mtm = self.mtm();

            let writer: &ProtocolObject<dyn objc2_app_kit::NSPasteboardWriting> =
                ProtocolObject::from_ref(&*url);
            let item = NSDraggingItem::initWithPasteboardWriter(mtm.alloc(), writer);

            let icon = NSWorkspace::sharedWorkspace().iconForFile(&ns_path);
            icon.setSize(NSSize::new(64.0, 64.0));

            let drag_rect = NSRect::new(
                NSPoint::new(loc.x - 32.0, loc.y - 32.0),
                NSSize::new(64.0, 64.0),
            );
            let icon_obj: &AnyObject = &icon;
            unsafe {
                item.setDraggingFrame_contents(drag_rect, Some(icon_obj));
            }

            let items = NSArray::from_retained_slice(&[item]);
            let source: &ProtocolObject<dyn NSDraggingSource> = ProtocolObject::from_ref(self);
            self.beginDraggingSessionWithItems_event_source(&items, event, source);
        }
    }
);

impl DraggableAppView {
    fn new(mtm: MainThreadMarker, frame: NSRect) -> Retained<Self> {
        unsafe { msg_send![mtm.alloc::<Self>(), initWithFrame: frame] }
    }
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "DeepGeminiGuideActionTarget"]
    struct GuideActionTarget;

    unsafe impl NSObjectProtocol for GuideActionTarget {}

    impl GuideActionTarget {
        #[unsafe(method(openSettings:))]
        fn open_settings(&self, _sender: Option<&AnyObject>) {
            let _ = open_system_settings_accessibility();
        }

        #[unsafe(method(revealInFinder:))]
        fn reveal_in_finder(&self, _sender: Option<&AnyObject>) {
            let path = app_bundle_path();
            let ns_path = NSString::from_str(&path.to_string_lossy());
            let url = NSURL::fileURLWithPath(&ns_path);
            let urls = NSArray::from_retained_slice(&[url]);
            NSWorkspace::sharedWorkspace().activateFileViewerSelectingURLs(&urls);
        }
    }
);

impl GuideActionTarget {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        unsafe { msg_send![mtm.alloc::<Self>(), init] }
    }
}

fn build_panel(mtm: MainThreadMarker) -> Retained<NSPanel> {
    let screen_frame = NSScreen::mainScreen(mtm)
        .map(|s| s.visibleFrame())
        .unwrap_or_else(|| NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(1440.0, 900.0)));

    // Position on the left side of the screen so it sits beside System Settings without overlap.
    let origin_x = screen_frame.origin.x + 72.0;
    let origin_y =
        screen_frame.origin.y + ((screen_frame.size.height - WIN_HEIGHT) * 0.56).max(40.0);
    let rect = NSRect::new(
        NSPoint::new(origin_x, origin_y),
        NSSize::new(WIN_WIDTH, WIN_HEIGHT),
    );

    let style = NSWindowStyleMask::Titled
        | NSWindowStyleMask::Closable
        | NSWindowStyleMask::FullSizeContentView
        | NSWindowStyleMask::NonactivatingPanel;
    let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
        mtm.alloc(),
        rect,
        style,
        NSBackingStoreType::Buffered,
        false,
    );
    panel.setTitle(&NSString::from_str("辅助功能权限引导"));
    panel.setTitleVisibility(NSWindowTitleVisibility::Hidden);
    panel.setTitlebarAppearsTransparent(true);
    panel.setMovableByWindowBackground(true);
    panel.setFloatingPanel(true);
    panel.setBecomesKeyOnlyIfNeeded(true);
    panel.setHidesOnDeactivate(false);
    panel.setLevel(NSFloatingWindowLevel);
    panel.setCollectionBehavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::FullScreenAuxiliary,
    );
    unsafe {
        panel.setReleasedWhenClosed(false);
    }

    let content = panel.contentView().expect("panel has contentView");
    let app_path = app_bundle_path();
    let ns_app_path = NSString::from_str(&app_path.to_string_lossy());

    // Title
    let title = NSTextField::labelWithString(&NSString::from_str("授予「辅助功能」权限"), mtm);
    title.setFrame(NSRect::new(
        NSPoint::new(24.0, WIN_HEIGHT - 56.0),
        NSSize::new(WIN_WIDTH - 48.0, 24.0),
    ));
    title.setFont(Some(&NSFont::boldSystemFontOfSize(16.0)));
    content.addSubview(&title);

    // Subtitle
    let subtitle = NSTextField::wrappingLabelWithString(
        &NSString::from_str(
            "将下方 DeepGemini.app 图标直接拖入右侧「系统设置 › 辅助功能」列表中，并开启开关。",
        ),
        mtm,
    );
    subtitle.setFrame(NSRect::new(
        NSPoint::new(24.0, WIN_HEIGHT - 102.0),
        NSSize::new(WIN_WIDTH - 48.0, 38.0),
    ));
    subtitle.setFont(Some(&NSFont::systemFontOfSize(12.5)));
    subtitle.setTextColor(Some(&NSColor::secondaryLabelColor()));
    content.addSubview(&subtitle);

    // Rounded card container
    let card_frame = NSRect::new(
        NSPoint::new(24.0, 74.0),
        NSSize::new(WIN_WIDTH - 48.0, 140.0),
    );
    let card = NSBox::initWithFrame(mtm.alloc(), card_frame);
    card.setBoxType(NSBoxType::Custom);
    card.setCornerRadius(14.0);
    card.setBorderWidth(1.0);
    card.setBorderColor(&NSColor::separatorColor());
    card.setFillColor(&NSColor::controlBackgroundColor());
    card.setTitlePosition(objc2_app_kit::NSTitlePosition::NoTitle);
    card.setContentViewMargins(NSSize::new(0.0, 0.0));
    content.addSubview(&card);

    let card_content = card
        .contentView()
        .unwrap_or_else(|| card.clone().into_super());

    // App icon inside card
    let icon = NSWorkspace::sharedWorkspace().iconForFile(&ns_app_path);
    icon.setSize(NSSize::new(64.0, 64.0));
    let icon_view = NSImageView::initWithFrame(
        mtm.alloc(),
        NSRect::new(
            NSPoint::new((card_frame.size.width - 64.0) / 2.0, 56.0),
            NSSize::new(64.0, 64.0),
        ),
    );
    icon_view.setImage(Some(&icon));
    icon_view.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);
    icon_view.setImageAlignment(NSImageAlignment::AlignCenter);
    icon_view.setEditable(false);
    card_content.addSubview(&icon_view);

    // App name label
    let is_app_bundle = app_path.extension().map(|e| e == "app").unwrap_or(false);
    let app_name = if is_app_bundle {
        app_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "DeepGemini.app".to_string())
    } else {
        "DeepGemini（建议先运行 build-app.sh）".to_string()
    };
    let name_lbl = NSTextField::labelWithString(&NSString::from_str(&app_name), mtm);
    name_lbl.setFrame(NSRect::new(
        NSPoint::new(12.0, 30.0),
        NSSize::new(card_frame.size.width - 24.0, 20.0),
    ));
    name_lbl.setAlignment(NSTextAlignment::Center);
    name_lbl.setFont(Some(&NSFont::boldSystemFontOfSize(13.0)));
    card_content.addSubview(&name_lbl);

    // Drag hint label
    let hint_lbl =
        NSTextField::labelWithString(&NSString::from_str("按住此处直接拖入系统设置列表"), mtm);
    hint_lbl.setFrame(NSRect::new(
        NSPoint::new(12.0, 10.0),
        NSSize::new(card_frame.size.width - 24.0, 16.0),
    ));
    hint_lbl.setAlignment(NSTextAlignment::Center);
    hint_lbl.setFont(Some(&NSFont::systemFontOfSize(11.5)));
    hint_lbl.setTextColor(Some(&NSColor::secondaryLabelColor()));
    card_content.addSubview(&hint_lbl);

    // Transparent NSDraggingSource overlay covering the entire card so dragging anywhere on the card works
    let drag_overlay = DraggableAppView::new(
        mtm,
        NSRect::new(
            NSPoint::new(0.0, 0.0),
            NSSize::new(card_frame.size.width, card_frame.size.height),
        ),
    );
    card_content.addSubview(&drag_overlay);

    // Action target + bottom buttons
    let target = ACTION_TARGET.with(|slot| {
        slot.borrow_mut()
            .get_or_insert_with(|| GuideActionTarget::new(mtm))
            .clone()
    });
    let target_obj: &AnyObject = &target;

    let btn_settings = unsafe {
        NSButton::buttonWithTitle_target_action(
            &NSString::from_str("重新打开系统设置"),
            Some(target_obj),
            Some(sel!(openSettings:)),
            mtm,
        )
    };
    btn_settings.setBezelStyle(NSBezelStyle::Push);
    btn_settings.setFrame(NSRect::new(
        NSPoint::new(24.0, 22.0),
        NSSize::new(146.0, 32.0),
    ));
    content.addSubview(&btn_settings);

    let btn_finder = unsafe {
        NSButton::buttonWithTitle_target_action(
            &NSString::from_str("在 Finder 中显示"),
            Some(target_obj),
            Some(sel!(revealInFinder:)),
            mtm,
        )
    };
    btn_finder.setBezelStyle(NSBezelStyle::Push);
    btn_finder.setFrame(NSRect::new(
        NSPoint::new(WIN_WIDTH - 24.0 - 146.0, 22.0),
        NSSize::new(146.0, 32.0),
    ));
    content.addSubview(&btn_finder);

    panel
}

/// Show (and bring to front) the Codex-style floating Accessibility drag window.
/// Must be called on the macOS main thread.
pub fn show(mtm: MainThreadMarker) {
    GUIDE_PANEL.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let panel = borrow.get_or_insert_with(|| build_panel(mtm));
        GUIDE_VISIBLE.store(true, Ordering::Release);
        panel.orderFrontRegardless();
    });
}

/// Close/hide the floating Accessibility drag window once permission is granted.
/// Must be called on the macOS main thread.
pub fn close(_mtm: MainThreadMarker) {
    GUIDE_VISIBLE.store(false, Ordering::Release);
    GUIDE_PANEL.with(|slot| {
        if let Some(panel) = slot.borrow().as_ref() {
            panel.orderOut(None);
        }
    });
}
