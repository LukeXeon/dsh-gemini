//! macOS virtual display manager powered by `waterkit-automation`.
//!
//! Creates a real off-monitor `CGVirtualDisplay` on the main thread, positions it at the
//! main display's bottom-right 1px diagonal corner (cursor-safe so the user's pointer cannot
//! accidentally drift into it), and provides thread-safe bounds queries + cursor-free input
//! helpers for background Gemini.app automation.

use std::collections::HashMap;
use std::ffi::c_void;
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use objc2_core_graphics::{
    CGBeginDisplayConfiguration, CGCancelDisplayConfiguration, CGCompleteDisplayConfiguration,
    CGConfigureDisplayOrigin, CGConfigureOption, CGDisplayBounds, CGError, CGMainDisplayID,
};
use parking_lot::Mutex;
use waterkit_automation::{
    BackingScale, DisplayHost, Input, MainThreadMarker, MouseButton, MouseDown, MouseUp, Point,
    VirtualDisplay, VirtualDisplayConfig,
};

/// Stable serial so macOS reuses the same logical display identity across daemon restarts.
const VIRTUAL_DISPLAY_SERIAL: u32 = 0x4453_4801; // "DSH\x01"
const VIRTUAL_DISPLAY_NAME: &str = "DSH Gemini Virtual";
const VIRTUAL_WIDTH: u32 = 1440;
const VIRTUAL_HEIGHT: u32 = 900;

#[derive(Debug, Clone, Copy, PartialEq)]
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

    pub fn intersects(self, other: DisplayRect) -> bool {
        self.w > 0.0
            && self.h > 0.0
            && other.w > 0.0
            && other.h > 0.0
            && self.x < other.x + other.w
            && self.x + self.w > other.x
            && self.y < other.y + other.h
            && self.y + self.h > other.y
    }
}

const K_CG_DISPLAY_BEGIN_CONFIGURATION_FLAG: u32 = 1 << 0;

type DisplayReconfigCallback = unsafe extern "C" fn(u32, u32, *mut c_void);

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGGetActiveDisplayList(
        max_displays: u32,
        active_displays: *mut u32,
        display_count: *mut u32,
    ) -> i32;
    fn CGDisplayRegisterReconfigurationCallback(
        callback: DisplayReconfigCallback,
        user_info: *mut c_void,
    ) -> i32;
    fn CGDisplayRemoveReconfigurationCallback(
        callback: DisplayReconfigCallback,
        user_info: *mut c_void,
    ) -> i32;
}

static REARRANGING_DISPLAY: AtomicBool = AtomicBool::new(false);
static NEXT_RECONFIG_TOKEN: AtomicUsize = AtomicUsize::new(1);
static RECONFIG_REGISTRY: OnceLock<Mutex<HashMap<usize, VirtualDisplayHandle>>> = OnceLock::new();

fn reconfig_registry() -> &'static Mutex<HashMap<usize, VirtualDisplayHandle>> {
    RECONFIG_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn register_reconfig_handle(handle: VirtualDisplayHandle) -> usize {
    let token = loop {
        let t = NEXT_RECONFIG_TOKEN.fetch_add(1, Ordering::Relaxed);
        if t != 0 {
            break t;
        }
    };
    reconfig_registry().lock().insert(token, handle);
    token
}

fn unregister_reconfig_handle(token: usize) {
    if token != 0 {
        reconfig_registry().lock().remove(&token);
    }
}

fn lookup_reconfig_handle(token: usize) -> Option<VirtualDisplayHandle> {
    if token == 0 {
        return None;
    }
    reconfig_registry().lock().get(&token).cloned()
}

struct RearrangeGuard;

impl RearrangeGuard {
    fn try_acquire() -> Option<Self> {
        REARRANGING_DISPLAY
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for RearrangeGuard {
    fn drop(&mut self) {
        REARRANGING_DISPLAY.store(false, Ordering::Release);
    }
}

unsafe extern "C" fn on_display_reconfigured(_display: u32, flags: u32, user_info: *mut c_void) {
    if (flags & K_CG_DISPLAY_BEGIN_CONFIGURATION_FLAG) != 0 || user_info.is_null() {
        return;
    }
    if REARRANGING_DISPLAY.load(Ordering::Acquire) {
        return;
    }
    let Some(handle) = lookup_reconfig_handle(user_info as usize) else {
        return;
    };
    handle.ensure_cursor_safe();
    super::app::on_display_topology_or_wake();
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

    /// Re-apply cursor-safe diagonal arrangement if a display sleep/wake or topology change caused
    /// WindowServer to overlap the virtual display with any physical display.
    pub fn ensure_cursor_safe(&self) {
        let Some(id) = self.display_id() else {
            return;
        };
        let Some(vb) = self.bounds() else {
            return;
        };
        let overlapping = physical_display_rects(id)
            .into_iter()
            .any(|pb| vb.intersects(pb));
        if overlapping {
            let Some(_guard) = RearrangeGuard::try_acquire() else {
                return;
            };
            if let Err(e) = arrange_cursor_safe(id) {
                log::debug!("virtual display re-arrangement skipped: {e}");
            }
        }
    }

    /// Target top-left position and clamped size for placing a window comfortably inside
    /// the virtual display.
    pub fn target_window_frame(
        &self,
        current_size: Option<(f64, f64)>,
    ) -> Option<(f64, f64, f64, f64)> {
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
    fn click_global(
        &self,
        global_x: f64,
        global_y: f64,
        button: MouseButton,
    ) -> Result<(), String> {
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
        std::thread::sleep(Duration::from_millis(12));
        if input.post(MouseUp::new(pt, button)).is_err() {
            std::thread::sleep(Duration::from_millis(20));
            let _ = input.post(MouseUp::new(pt, button));
        }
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
/// Dropping this cleanly removes the virtual display and its CoreGraphics topology callback.
pub struct VirtualDisplayOwner {
    _display: VirtualDisplay,
    _host: DisplayHost,
    handle: VirtualDisplayHandle,
    reconfig_token: usize,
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

        let arrange_res = if let Some(_guard) = RearrangeGuard::try_acquire() {
            arrange_cursor_safe(id)
        } else {
            Ok(())
        };
        if let Err(e) = arrange_res {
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
        let reconfig_token = register_reconfig_handle(handle.clone());
        let rc = unsafe {
            CGDisplayRegisterReconfigurationCallback(
                on_display_reconfigured,
                reconfig_token as *mut c_void,
            )
        };
        let reconfig_token = if rc == 0 {
            reconfig_token
        } else {
            log::warn!("CGDisplayRegisterReconfigurationCallback failed (rc={rc})");
            unregister_reconfig_handle(reconfig_token);
            0
        };

        Ok(Self {
            _display: display,
            _host: host,
            handle,
            reconfig_token,
        })
    }

    pub fn handle(&self) -> VirtualDisplayHandle {
        self.handle.clone()
    }
}

impl Drop for VirtualDisplayOwner {
    fn drop(&mut self) {
        if self.reconfig_token != 0 {
            let token = self.reconfig_token;
            self.reconfig_token = 0;
            unregister_reconfig_handle(token);
            unsafe {
                let _ = CGDisplayRemoveReconfigurationCallback(
                    on_display_reconfigured,
                    token as *mut c_void,
                );
            }
        }
        self.handle.display_id.store(0, Ordering::Release);
    }
}

fn physical_display_rects(virtual_id: u32) -> Vec<DisplayRect> {
    let mut ids = [0u32; 16];
    let mut count: u32 = 0;
    let ok = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) } == 0
        && count > 0;
    let mut out = Vec::new();
    let slice: &[u32] = if ok { &ids[..count as usize] } else { &[] };
    for &d in slice {
        if d == 0 || d == virtual_id {
            continue;
        }
        let b = CGDisplayBounds(d);
        if b.size.width > 0.0 && b.size.height > 0.0 {
            out.push(DisplayRect {
                x: b.origin.x,
                y: b.origin.y,
                w: b.size.width,
                h: b.size.height,
            });
        }
    }
    if out.is_empty() {
        let main_id = CGMainDisplayID();
        if main_id != 0 && main_id != virtual_id {
            let b = CGDisplayBounds(main_id);
            if b.size.width > 0.0 && b.size.height > 0.0 {
                out.push(DisplayRect {
                    x: b.origin.x,
                    y: b.origin.y,
                    w: b.size.width,
                    h: b.size.height,
                });
            }
        }
    }
    out
}

/// Compute the cursor-safe origin `(target_x, target_y)` touching the rightmost physical display
/// only at its bottom-right 1px diagonal corner, while staying strictly outside every physical
/// display's bounding box.
fn compute_cursor_safe_origin(physical: &[DisplayRect]) -> (i32, i32) {
    let Some(anchor) = physical.iter().copied().max_by(|a, b| {
        let ar = a.x + a.w;
        let br = b.x + b.w;
        ar.partial_cmp(&br)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                (a.y + a.h)
                    .partial_cmp(&(b.y + b.h))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    }) else {
        return (1440, 899);
    };
    let target_x = (anchor.x + anchor.w).round() as i32;
    // Touch `anchor` at 1px vertical overlap `(anchor.y + anchor.h - 1)` when safe; if another
    // physical display extends further down at `x >= target_x`, push `target_y` below all displays.
    let mut target_y = (anchor.y + anchor.h - 1.0).round() as i32;
    let candidate = DisplayRect {
        x: target_x as f64,
        y: target_y as f64,
        w: VIRTUAL_WIDTH as f64,
        h: VIRTUAL_HEIGHT as f64,
    };
    if physical.iter().any(|p| candidate.intersects(*p)) {
        let max_bottom = physical
            .iter()
            .map(|p| (p.y + p.h).round() as i32)
            .max()
            .unwrap_or(target_y);
        target_y = max_bottom;
    }
    (target_x, target_y)
}

/// Place the virtual display touching the rightmost physical display only at its bottom-right 1px
/// diagonal corner so all four edges of the user's physical screens stay solid cursor stops and
/// the hardware pointer won't accidentally slip into the virtual display.
fn arrange_cursor_safe(virtual_id: u32) -> Result<(), String> {
    let physical = physical_display_rects(virtual_id);
    let (target_x, target_y) = compute_cursor_safe_origin(&physical);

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_safe_origin_places_virtual_display_at_bottom_right_diagonal_of_single_screen() {
        let main = DisplayRect {
            x: 0.0,
            y: 0.0,
            w: 1512.0,
            h: 982.0,
        };
        let (tx, ty) = compute_cursor_safe_origin(&[main]);
        assert_eq!((tx, ty), (1512, 981));
        let vd = DisplayRect {
            x: tx as f64,
            y: ty as f64,
            w: VIRTUAL_WIDTH as f64,
            h: VIRTUAL_HEIGHT as f64,
        };
        assert!(!vd.intersects(main));
    }

    #[test]
    fn cursor_safe_origin_avoids_overlapping_right_hand_external_monitor() {
        let main = DisplayRect {
            x: 0.0,
            y: 0.0,
            w: 1512.0,
            h: 982.0,
        };
        let external_right = DisplayRect {
            x: 1512.0,
            y: 0.0,
            w: 2560.0,
            h: 1440.0,
        };
        let (tx, ty) = compute_cursor_safe_origin(&[main, external_right]);
        assert_eq!((tx, ty), (4072, 1439));
        let vd = DisplayRect {
            x: tx as f64,
            y: ty as f64,
            w: VIRTUAL_WIDTH as f64,
            h: VIRTUAL_HEIGHT as f64,
        };
        assert!(!vd.intersects(main));
        assert!(!vd.intersects(external_right));
    }

    #[test]
    fn reconfig_registry_safely_drops_stale_tokens_without_uaf() {
        let handle = VirtualDisplayHandle {
            display_id: Arc::new(AtomicU32::new(42)),
        };
        let token = register_reconfig_handle(handle.clone());
        assert_ne!(token, 0);
        assert_eq!(
            lookup_reconfig_handle(token).and_then(|h| h.display_id()),
            Some(42)
        );

        unregister_reconfig_handle(token);
        assert!(lookup_reconfig_handle(token).is_none());
        assert!(lookup_reconfig_handle(0).is_none());

        // Invoking the C callback with a stale unregistered token must be a safe no-op.
        unsafe {
            on_display_reconfigured(42, 0, token as *mut c_void);
        }
    }

    #[test]
    fn rearrange_guard_prevents_concurrent_reentry_and_releases_on_drop() {
        let guard = RearrangeGuard::try_acquire().expect("first acquire should succeed");
        assert!(
            RearrangeGuard::try_acquire().is_none(),
            "second concurrent acquire must be rejected"
        );
        drop(guard);
        let guard2 = RearrangeGuard::try_acquire().expect("acquire after drop should succeed");
        drop(guard2);
    }
}
