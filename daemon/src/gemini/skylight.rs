//! Private macOS SkyLight / HIServices bindings (dynamically loaded with automatic fallback)
//! and targeted `CGEventPostToPid` input delivery to minimize focus stealing without disabling SIP.

use std::ffi::{c_void, CStr};
use std::sync::OnceLock;
use std::time::Duration;

use accessibility_sys::AXUIElementRef;
use core_foundation_sys::base::{CFRelease, CFTypeRef};

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct ProcessSerialNumber {
    high_long_of_psn: u32,
    low_long_of_psn: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct CGPoint {
    x: f64,
    y: f64,
}

type CGEventSourceRef = *mut c_void;
type CGEventRef = *mut c_void;

type GetProcessForPidFn = unsafe extern "C" fn(libc::pid_t, *mut ProcessSerialNumber) -> i32;
type SlpsSetFrontProcessWithOptionsFn =
    unsafe extern "C" fn(*mut ProcessSerialNumber, u32, u32) -> i32;
type SlpsPostEventRecordToFn = unsafe extern "C" fn(*mut ProcessSerialNumber, *mut u8) -> i32;
type AxUiElementGetWindowFn = unsafe extern "C" fn(AXUIElementRef, *mut u32) -> i32;

/// `kCPSUserGenerated` — instructs SkyLight to activate the target process/window as a
/// user-initiated switch, bypassing macOS 14+ Cooperative Activation throttling from background
/// daemons while avoiding raising unrelated windows when a specific `CGWindowID` is supplied.
const K_CPS_USER_GENERATED: u32 = 0x200;

const K_CG_EVENT_SOURCE_STATE_PRIVATE: i32 = -1;
const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
const K_CG_EVENT_LEFT_MOUSE_UP: u32 = 2;
const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
const K_CG_EVENT_RIGHT_MOUSE_UP: u32 = 4;
const K_CG_MOUSE_BUTTON_LEFT: u32 = 0;
const K_CG_MOUSE_BUTTON_RIGHT: u32 = 1;
const K_CG_MOUSE_EVENT_CLICK_STATE: u32 = 1;
const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x0010_0000;
const K_VK_ANSI_V: u16 = 0x09;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceCreate(state_id: i32) -> CGEventSourceRef;
    fn CGEventCreateMouseEvent(
        source: CGEventSourceRef,
        mouse_type: u32,
        mouse_cursor_position: CGPoint,
        mouse_button: u32,
    ) -> CGEventRef;
    fn CGEventCreateKeyboardEvent(
        source: CGEventSourceRef,
        virtual_key: u16,
        key_down: bool,
    ) -> CGEventRef;
    fn CGEventSetIntegerValueField(event: CGEventRef, field: u32, value: i64);
    fn CGEventSetFlags(event: CGEventRef, flags: u64);
    fn CGEventPostToPid(pid: libc::pid_t, event: CGEventRef);
}

struct PrivateSymbols {
    get_process_for_pid: Option<GetProcessForPidFn>,
    set_front_process_with_options: Option<SlpsSetFrontProcessWithOptionsFn>,
    post_event_record_to: Option<SlpsPostEventRecordToFn>,
    ax_ui_element_get_window: Option<AxUiElementGetWindowFn>,
}

// Function pointers loaded via `dlsym` from system frameworks live for the entire process lifetime.
unsafe impl Send for PrivateSymbols {}
unsafe impl Sync for PrivateSymbols {}

unsafe fn load_sym<T: Copy>(handle: *mut c_void, name: &CStr) -> Option<T> {
    if handle.is_null() {
        return None;
    }
    let ptr = libc::dlsym(handle, name.as_ptr());
    if ptr.is_null() {
        return None;
    }
    Some(std::mem::transmute_copy::<*mut c_void, T>(&ptr))
}

fn symbols() -> &'static PrivateSymbols {
    static SYMS: OnceLock<PrivateSymbols> = OnceLock::new();
    SYMS.get_or_init(|| unsafe {
        let sl_path = c"/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight";
        let hi_path = c"/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices";
        let sl = libc::dlopen(sl_path.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
        let hi = libc::dlopen(hi_path.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);

        let syms = PrivateSymbols {
            get_process_for_pid: load_sym(hi, c"GetProcessForPID"),
            set_front_process_with_options: load_sym(sl, c"_SLPSSetFrontProcessWithOptions"),
            post_event_record_to: load_sym(sl, c"SLPSPostEventRecordTo"),
            ax_ui_element_get_window: load_sym(hi, c"_AXUIElementGetWindow"),
        };
        log::debug!(
            "SkyLight/HIServices dynamic symbols: psn={} set_front={} post_rec={} ax_wid={}",
            syms.get_process_for_pid.is_some(),
            syms.set_front_process_with_options.is_some(),
            syms.post_event_record_to.is_some(),
            syms.ax_ui_element_get_window.is_some(),
        );
        syms
    })
}

/// Resolve the `CGWindowID` backing an `AXUIElementRef` (typically an `AXWindow`).
/// Returns `None` if `_AXUIElementGetWindow` is unavailable or the element has no window ID.
pub fn ax_element_window_id(el: AXUIElementRef) -> Option<u32> {
    if el.is_null() {
        return None;
    }
    let f = symbols().ax_ui_element_get_window?;
    let mut wid: u32 = 0;
    let err = unsafe { f(el, &mut wid) };
    (err == 0 && wid != 0).then_some(wid)
}

/// Build the 0xf8-byte SkyLight event record used by `SLPSPostEventRecordTo` to instruct
/// WindowServer to make a specific `CGWindowID` the key window (`phase` = `0x01` then `0x02`).
pub(crate) fn build_make_key_event_record(wid: u32, phase: u8) -> [u8; 0xf8] {
    let mut bytes = [0u8; 0xf8];
    bytes[0x04] = 0xf8;
    bytes[0x08] = phase;
    bytes[0x3a] = 0x10;
    bytes[0x3c..0x40].copy_from_slice(&wid.to_ne_bytes());
    bytes[0x20..0x30].fill(0xff);
    bytes
}

/// Activate `pid` (and, when `wid` is known, make that exact `CGWindowID` the key window without
/// raising unrelated windows of the same app) via SkyLight private APIs.
///
/// Returns `true` if SkyLight accepted the request, or `false` if private symbols are unavailable
/// or returned an error (callers should automatically fall back to `NSRunningApplication`).
pub fn activate_window_or_process(pid: i32, wid: Option<u32>) -> bool {
    if pid <= 0 {
        return false;
    }
    let syms = symbols();
    let (Some(get_psn), Some(set_front)) = (
        syms.get_process_for_pid,
        syms.set_front_process_with_options,
    ) else {
        return false;
    };

    let mut psn = ProcessSerialNumber::default();
    let psn_err = unsafe { get_psn(pid, &mut psn) };
    if psn_err != 0 {
        return false;
    }

    let target_wid = wid.unwrap_or(0);
    let front_err = unsafe { set_front(&mut psn, target_wid, K_CPS_USER_GENERATED) };
    if front_err != 0 {
        return false;
    }

    if target_wid != 0 {
        if let Some(post_rec) = syms.post_event_record_to {
            let mut down = build_make_key_event_record(target_wid, 0x01);
            let mut up = build_make_key_event_record(target_wid, 0x02);
            unsafe {
                let _ = post_rec(&mut psn, down.as_mut_ptr());
                let _ = post_rec(&mut psn, up.as_mut_ptr());
            }
        }
    }
    true
}

/// Post a mouse click directly to `pid`'s event queue via `CGEventPostToPid`, bypassing
/// WindowServer global hit-test activation and leaving the user's physical cursor untouched.
pub fn post_mouse_click_to_pid(
    pid: i32,
    global_x: f64,
    global_y: f64,
    right_button: bool,
) -> Result<(), String> {
    if pid <= 0 {
        return Err("无效的目标进程 PID".into());
    }
    let (down_ty, up_ty, btn) = if right_button {
        (
            K_CG_EVENT_RIGHT_MOUSE_DOWN,
            K_CG_EVENT_RIGHT_MOUSE_UP,
            K_CG_MOUSE_BUTTON_RIGHT,
        )
    } else {
        (
            K_CG_EVENT_LEFT_MOUSE_DOWN,
            K_CG_EVENT_LEFT_MOUSE_UP,
            K_CG_MOUSE_BUTTON_LEFT,
        )
    };
    let pt = CGPoint {
        x: global_x,
        y: global_y,
    };

    unsafe {
        let source = CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_PRIVATE);
        let down = CGEventCreateMouseEvent(source, down_ty, pt, btn);
        let up = CGEventCreateMouseEvent(source, up_ty, pt, btn);
        if down.is_null() || up.is_null() {
            if !down.is_null() {
                CFRelease(down as CFTypeRef);
            }
            if !up.is_null() {
                CFRelease(up as CFTypeRef);
            }
            if !source.is_null() {
                CFRelease(source as CFTypeRef);
            }
            return Err("创建 CGEvent 鼠标事件失败".into());
        }
        CGEventSetIntegerValueField(down, K_CG_MOUSE_EVENT_CLICK_STATE, 1);
        CGEventSetIntegerValueField(up, K_CG_MOUSE_EVENT_CLICK_STATE, 1);
        CGEventPostToPid(pid, down);
        std::thread::sleep(Duration::from_millis(18));
        CGEventPostToPid(pid, up);
        CFRelease(down as CFTypeRef);
        CFRelease(up as CFTypeRef);
        if !source.is_null() {
            CFRelease(source as CFTypeRef);
        }
    }
    Ok(())
}

/// Post a `Cmd+V` keystroke directly to `pid`'s event queue via `CGEventPostToPid` without
/// activating the process or disturbing the user's current foreground application.
pub fn post_cmd_v_to_pid(pid: i32) -> Result<(), String> {
    if pid <= 0 {
        return Err("无效的目标进程 PID".into());
    }
    unsafe {
        let source = CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_PRIVATE);
        let down = CGEventCreateKeyboardEvent(source, K_VK_ANSI_V, true);
        let up = CGEventCreateKeyboardEvent(source, K_VK_ANSI_V, false);
        if down.is_null() || up.is_null() {
            if !down.is_null() {
                CFRelease(down as CFTypeRef);
            }
            if !up.is_null() {
                CFRelease(up as CFTypeRef);
            }
            if !source.is_null() {
                CFRelease(source as CFTypeRef);
            }
            return Err("创建 CGEvent 键盘事件失败".into());
        }
        CGEventSetFlags(down, K_CG_EVENT_FLAG_MASK_COMMAND);
        CGEventSetFlags(up, K_CG_EVENT_FLAG_MASK_COMMAND);
        CGEventPostToPid(pid, down);
        std::thread::sleep(Duration::from_millis(12));
        CGEventPostToPid(pid, up);
        CFRelease(down as CFTypeRef);
        CFRelease(up as CFTypeRef);
        if !source.is_null() {
            CFRelease(source as CFTypeRef);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_symbols_load_on_this_macos() {
        let syms = symbols();
        assert!(syms.get_process_for_pid.is_some());
        assert!(syms.set_front_process_with_options.is_some());
        assert!(syms.post_event_record_to.is_some());
        assert!(syms.ax_ui_element_get_window.is_some());
    }

    #[test]
    fn make_key_event_record_encodes_wid_and_phase() {
        let wid: u32 = 0x1234_5678;
        let rec = build_make_key_event_record(wid, 0x01);
        assert_eq!(rec[0x04], 0xf8);
        assert_eq!(rec[0x08], 0x01);
        assert_eq!(rec[0x3a], 0x10);
        assert_eq!(&rec[0x3c..0x40], &wid.to_ne_bytes());
        assert!(rec[0x20..0x30].iter().all(|&b| b == 0xff));
    }

    #[test]
    fn invalid_pids_are_rejected_cleanly() {
        assert!(!activate_window_or_process(0, None));
        assert!(!activate_window_or_process(-1, Some(42)));
        assert!(post_mouse_click_to_pid(0, 10.0, 10.0, false).is_err());
        assert!(post_cmd_v_to_pid(-5).is_err());
    }
}
