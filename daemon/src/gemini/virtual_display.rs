//! macOS virtual display manager powered by `waterkit-automation`.
//!
//! Creates a real off-monitor `CGVirtualDisplay` on the main thread, positions it at the
//! main display's bottom-right 1px diagonal corner (cursor-safe so the user's pointer cannot
//! accidentally drift into it), and provides thread-safe bounds queries + cursor-free input
//! helpers for background Gemini.app automation.

use std::num::NonZeroU32;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use objc2_core_graphics::{
    CGBeginDisplayConfiguration, CGCancelDisplayConfiguration, CGCompleteDisplayConfiguration,
    CGConfigureDisplayOrigin, CGConfigureOption, CGDisplayBounds, CGError, CGMainDisplayID,
};
use waterkit_automation::{
    BackingScale, DisplayHost, Input, MainThreadMarker, MouseButton, MouseDown, MouseUp, Point,
    VirtualDisplay, VirtualDisplayConfig,
};

/// Stable serial so macOS reuses the same logical display identity across daemon restarts.
const VIRTUAL_DISPLAY_SERIAL: u32 = 0x4453_4801; // "DSH\x01"
const VIRTUAL_DISPLAY_NAME: &str = "DSH Gemini Virtual";
const VIRTUAL_WIDTH: u32 = 1440;
const VIRTUAL_HEIGHT: u32 = 900;

#[derive(Debug, Clone, Copy)]
pub struct DisplayRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl DisplayRect {
    pub fn contains_point(self, x: f64, y: f64) -> bool {
        x >= self.x && y >= self.y && x < self.x + self.w && y < self.y + self.h
    }
}

/// Thread-safe handle shared with the worker/driver threads.
/// The actual `VirtualDisplay` lives on the macOS main thread and is dropped on shutdown.
#[derive(Clone, Default)]
pub struct VirtualDisplayHandle {
    display_id: Arc<AtomicU32>,
}

impl VirtualDisplayHandle {
    pub fn inactive() -> Self {
        Self {
            display_id: Arc::new(AtomicU32::new(0)),
        }
    }

    pub fn display_id(&self) -> Option<u32> {
        let id = self.display_id.load(Ordering::Acquire);
        (id != 0).then_some(id)
    }

    pub fn is_active(&self) -> bool {
        self.display_id().is_some()
    }

    /// Current bounds of the virtual display in global CoreGraphics/AX screen coordinates.
    pub fn bounds(&self) -> Option<DisplayRect> {
        let id = self.display_id()?;
        let r = CGDisplayBounds(id);
        if r.size.width <= 0.0 || r.size.height <= 0.0 {
            return None;
        }
        Some(DisplayRect {
            x: r.origin.x,
            y: r.origin.y,
            w: r.size.width,
            h: r.size.height,
        })
    }

    /// Target top-left position and clamped size for placing a window comfortably inside
    /// the virtual display.
    pub fn target_window_frame(&self, current_size: Option<(f64, f64)>) -> Option<(f64, f64, f64, f64)> {
        let b = self.bounds()?;
        let max_w = (b.w - 40.0).max(800.0);
        let max_h = (b.h - 56.0).max(600.0);
        let (w, h) = current_size
            .map(|(cw, ch)| (cw.clamp(800.0, max_w), ch.clamp(600.0, max_h)))
            .unwrap_or((1280.0_f64.min(max_w), 820.0_f64.min(max_h)));
        let x = b.x + ((b.w - w) / 2.0).floor().max(0.0);
        // Leave room for the macOS menu bar at the top of the display.
        let y = b.y + 32.0;
        Some((x, y, w, h))
    }

    /// Post a cursor-free mouse click to a global AX coordinate lying on the virtual display.
    /// Does not move the user's physical cursor, though WindowServer may still activate the
    /// clicked window's owning app — callers should prefer pure-AX actions first and wrap
    /// fallback clicks with `app::FocusPreserver`.
    fn click_global(&self, global_x: f64, global_y: f64, button: MouseButton) -> Result<(), String> {
        let id = self
            .display_id()
            .ok_or_else(|| "虚拟显示器未激活".to_string())?;
        let bounds = self
            .bounds()
            .ok_or_else(|| "无法读取虚拟显示器坐标".to_string())?;
        let local_x = global_x - bounds.x;
        let local_y = global_y - bounds.y;
        if local_x < 0.0 || local_y < 0.0 || local_x >= bounds.w || local_y >= bounds.h {
            return Err(format!(
                "目标坐标 ({global_x:.0}, {global_y:.0}) 不在虚拟显示器范围内"
            ));
        }
        let pt = Point::new(local_x, local_y);
        let mut input = Input::new(id).map_err(|e| format!("初始化虚拟屏输入失败：{e}"))?;
        input.set_confirm_timeout(Duration::from_millis(1200));
        input
            .post(MouseDown::new(pt, button))
            .map_err(|e| format!("虚拟屏鼠标按下失败：{e}"))?;
        let _ = input.post(MouseUp::new(pt, button));
        Ok(())
    }

    pub fn left_click_global(&self, global_x: f64, global_y: f64) -> Result<(), String> {
        self.click_global(global_x, global_y, MouseButton::Left)
    }

    pub fn right_click_global(&self, global_x: f64, global_y: f64) -> Result<(), String> {
        self.click_global(global_x, global_y, MouseButton::Right)
    }
}

/// Main-thread owner of the `VirtualDisplay` + `DisplayHost`.
/// Dropping this cleanly removes the virtual display from macOS.
pub struct VirtualDisplayOwner {
    _display: VirtualDisplay,
    _host: DisplayHost,
    handle: VirtualDisplayHandle,
}

impl VirtualDisplayOwner {
    /// Create a cursor-safe virtual display on the macOS main thread.
    pub fn create(mtm: MainThreadMarker) -> Result<Self, String> {
        let mut host = DisplayHost::new(mtm);
        let config = VirtualDisplayConfig::new(
            VIRTUAL_DISPLAY_NAME,
            NonZeroU32::new(VIRTUAL_WIDTH).expect("non-zero width"),
            NonZeroU32::new(VIRTUAL_HEIGHT).expect("non-zero height"),
            VIRTUAL_DISPLAY_SERIAL,
        )
        .scale(BackingScale::X1)
        .online_timeout(Duration::from_secs(5));

        let display = VirtualDisplay::new(&config, &mut host)
            .map_err(|e| format!("创建虚拟显示器失败：{e}"))?;
        let id = display.id();

        if let Err(e) = arrange_cursor_safe(id) {
            log::warn!("virtual display cursor-safe arrangement failed (continuing): {e}");
        }

        let b = CGDisplayBounds(id);
        log::info!(
            "virtual display active: id={id}, bounds=({:.0}, {:.0}, {:.0}x{:.0})",
            b.origin.x,
            b.origin.y,
            b.size.width,
            b.size.height
        );

        let handle = VirtualDisplayHandle {
            display_id: Arc::new(AtomicU32::new(id)),
        };
        Ok(Self {
            _display: display,
            _host: host,
            handle,
        })
    }

    pub fn handle(&self) -> VirtualDisplayHandle {
        self.handle.clone()
    }
}

impl Drop for VirtualDisplayOwner {
    fn drop(&mut self) {
        self.handle.display_id.store(0, Ordering::Release);
    }
}

/// Place the virtual display touching the main display only at its bottom-right 1px diagonal
/// corner `(main_w, main_h - 1)` so all four edges of the user's primary screen stay solid
/// cursor stops and the hardware pointer won't accidentally slip into the virtual display.
fn arrange_cursor_safe(virtual_id: u32) -> Result<(), String> {
    let main_id = CGMainDisplayID();
    let main_bounds = CGDisplayBounds(main_id);
    let target_x = (main_bounds.origin.x + main_bounds.size.width).round() as i32;
    let target_y = (main_bounds.origin.y + main_bounds.size.height - 1.0).round() as i32;

    let mut config_ref = std::ptr::null_mut();
    let err = unsafe { CGBeginDisplayConfiguration(&mut config_ref) };
    if err != CGError::Success || config_ref.is_null() {
        return Err(format!("CGBeginDisplayConfiguration failed: {err:?}"));
    }
    let err = unsafe { CGConfigureDisplayOrigin(config_ref, virtual_id, target_x, target_y) };
    if err != CGError::Success {
        let _ = unsafe { CGCancelDisplayConfiguration(config_ref) };
        return Err(format!("CGConfigureDisplayOrigin failed: {err:?}"));
    }
    let err = unsafe { CGCompleteDisplayConfiguration(config_ref, CGConfigureOption::ForSession) };
    if err != CGError::Success {
        return Err(format!("CGCompleteDisplayConfiguration failed: {err:?}"));
    }
    Ok(())
}
