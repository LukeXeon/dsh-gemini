//! Private macOS SkyLight / HIServices bindings (dynamically loaded with automatic fallback)
//! and targeted `CGEventPostToPid` input delivery to minimize focus stealing without disabling SIP.

use std::collections::{HashMap, HashSet};
use std::ffi::{c_void, CStr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use accessibility_sys::AXUIElementRef;
use core_foundation::array::CFArray;
use core_foundation::base::{CFType, TCFType};
use core_foundation::data::CFData;
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_foundation_sys::array::CFArrayRef;
use core_foundation_sys::base::{CFRelease, CFTypeRef};
use core_foundation_sys::data::CFDataRef;
use parking_lot::Mutex;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct ProcessSerialNumber {
    high_long_of_psn: u32,
    low_long_of_psn: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

/// Read-only WindowServer geometry & visibility snapshot for a layer-0 window.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WindowInfo {
    pub wid: u32,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub ordered_in: bool,
}

type CGEventSourceRef = *mut c_void;
type CGEventRef = *mut c_void;

type SlsMainConnectionIdFn = unsafe extern "C" fn() -> i32;
type GetProcessForPidFn = unsafe extern "C" fn(libc::pid_t, *mut ProcessSerialNumber) -> i32;
type GetProcessPidFn = unsafe extern "C" fn(*const ProcessSerialNumber, *mut libc::pid_t) -> i32;
type SlpsGetFrontProcessFn = unsafe extern "C" fn(*mut ProcessSerialNumber) -> i32;
type SlpsSetFrontProcessWithOptionsFn =
    unsafe extern "C" fn(*mut ProcessSerialNumber, u32, u32) -> i32;
type SlpsPostEventRecordToFn = unsafe extern "C" fn(*mut ProcessSerialNumber, *mut u8) -> i32;
type SlsGetWindowBoundsFn = unsafe extern "C" fn(i32, u32, *mut CGRect) -> i32;
type SlsWindowIsOrderedInFn = unsafe extern "C" fn(i32, u32, *mut u8) -> i32;
type SlsNotifyCallbackFn = unsafe extern "C" fn(u32, *mut c_void, usize, *mut c_void, i32);
type SlsRegisterConnectionNotifyProcFn =
    unsafe extern "C" fn(i32, SlsNotifyCallbackFn, u32, *mut c_void) -> i32;
type SlsSetWindowBackgroundBlurRadiusFn = unsafe extern "C" fn(i32, u32, i32) -> i32;
type AxUiElementGetWindowFn = unsafe extern "C" fn(AXUIElementRef, *mut u32) -> i32;
type AxUiElementCreateWithRemoteTokenFn = unsafe extern "C" fn(CFDataRef) -> AXUIElementRef;

/// `kCPSUserGenerated` — instructs SkyLight to activate the target process/window as a
/// user-initiated switch, bypassing macOS 14+ Cooperative Activation throttling from background
/// daemons while avoiding raising unrelated windows when a specific `CGWindowID` is supplied.
const K_CPS_USER_GENERATED: u32 = 0x200;

/// SkyLight WindowServer notification event IDs (verified on macOS 14–27).
pub const K_CGS_EVENT_SPACE_CHANGED: u32 = 1401;
pub const K_CGS_EVENT_FRONTMOST_APP_CHANGED: u32 = 1508;

/// `kCGWindowListOptionAll` — enumerate windows across all Spaces (including off-Space / virtual display).
const K_CG_WINDOW_LIST_OPTION_ALL: u32 = 0;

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
const K_VK_ESCAPE: u16 = 0x35;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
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
    main_connection_id: Option<SlsMainConnectionIdFn>,
    get_process_for_pid: Option<GetProcessForPidFn>,
    get_process_pid: Option<GetProcessPidFn>,
    get_front_process: Option<SlpsGetFrontProcessFn>,
    set_front_process_with_options: Option<SlpsSetFrontProcessWithOptionsFn>,
    post_event_record_to: Option<SlpsPostEventRecordToFn>,
    get_window_bounds: Option<SlsGetWindowBoundsFn>,
    window_is_ordered_in: Option<SlsWindowIsOrderedInFn>,
    register_connection_notify_proc: Option<SlsRegisterConnectionNotifyProcFn>,
    set_window_background_blur_radius: Option<SlsSetWindowBackgroundBlurRadiusFn>,
    ax_ui_element_get_window: Option<AxUiElementGetWindowFn>,
    ax_ui_element_create_with_remote_token: Option<AxUiElementCreateWithRemoteTokenFn>,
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
            main_connection_id: load_sym(sl, c"SLSMainConnectionID"),
            get_process_for_pid: load_sym(hi, c"GetProcessForPID"),
            get_process_pid: load_sym(hi, c"GetProcessPID"),
            get_front_process: load_sym(sl, c"_SLPSGetFrontProcess"),
            set_front_process_with_options: load_sym(sl, c"_SLPSSetFrontProcessWithOptions"),
            post_event_record_to: load_sym(sl, c"SLPSPostEventRecordTo"),
            get_window_bounds: load_sym(sl, c"SLSGetWindowBounds"),
            window_is_ordered_in: load_sym(sl, c"SLSWindowIsOrderedIn"),
            register_connection_notify_proc: load_sym(sl, c"SLSRegisterConnectionNotifyProc"),
            set_window_background_blur_radius: load_sym(sl, c"SLSSetWindowBackgroundBlurRadius"),
            ax_ui_element_get_window: load_sym(hi, c"_AXUIElementGetWindow"),
            ax_ui_element_create_with_remote_token: load_sym(
                hi,
                c"_AXUIElementCreateWithRemoteToken",
            ),
        };
        log::debug!(
            "SkyLight/HIServices symbols: cid={} front={} set_front={} post_rec={} bounds={} ordered={} notify={} ax_wid={} ax_remote={}",
            syms.main_connection_id.is_some(),
            syms.get_front_process.is_some(),
            syms.set_front_process_with_options.is_some(),
            syms.post_event_record_to.is_some(),
            syms.get_window_bounds.is_some(),
            syms.window_is_ordered_in.is_some(),
            syms.register_connection_notify_proc.is_some(),
            syms.ax_ui_element_get_window.is_some(),
            syms.ax_ui_element_create_with_remote_token.is_some(),
        );
        syms
    })
}

/// Query WindowServer directly for the PID of the currently frontmost application via
/// `_SLPSGetFrontProcess` + `GetProcessPID`. Never blocks on the target app's main thread and
/// never lags behind main-thread AppKit caches.
pub fn frontmost_pid() -> Option<i32> {
    let syms = symbols();
    let (Some(get_front), Some(get_pid)) = (syms.get_front_process, syms.get_process_pid) else {
        return None;
    };
    let mut psn = ProcessSerialNumber::default();
    if unsafe { get_front(&mut psn) } != 0 {
        return None;
    }
    let mut pid: libc::pid_t = 0;
    if unsafe { get_pid(&psn, &mut pid) } != 0 || pid <= 0 {
        return None;
    }
    Some(pid)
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

/// Read-only WindowServer inspection of all layer-0 windows owned by `pid` across all Spaces
/// (zero AX IPC to the target process). Uses `CGWindowListCopyWindowInfo` plus SkyLight
/// `SLSGetWindowBounds` & `SLSWindowIsOrderedIn` when available.
pub fn process_layer0_windows(pid: i32) -> Vec<WindowInfo> {
    if pid <= 0 {
        return Vec::new();
    }
    let raw = unsafe { CGWindowListCopyWindowInfo(K_CG_WINDOW_LIST_OPTION_ALL, 0) };
    if raw.is_null() {
        return Vec::new();
    }
    let arr: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(raw) };
    let syms = symbols();
    let cid = syms.main_connection_id.map(|f| unsafe { f() }).unwrap_or(0);

    let k_owner_pid = CFString::from_static_string("kCGWindowOwnerPID");
    let k_layer = CFString::from_static_string("kCGWindowLayer");
    let k_number = CFString::from_static_string("kCGWindowNumber");
    let k_bounds = CFString::from_static_string("kCGWindowBounds");
    let k_is_onscreen = CFString::from_static_string("kCGWindowIsOnscreen");
    let k_x = CFString::from_static_string("X");
    let k_y = CFString::from_static_string("Y");
    let k_w = CFString::from_static_string("Width");
    let k_h = CFString::from_static_string("Height");

    let dict_i64 = |d: &CFDictionary<CFString, CFType>, k: &CFString| -> Option<i64> {
        d.find(k)
            .and_then(|v| v.downcast::<CFNumber>())
            .and_then(|n| n.to_i64())
    };
    let dict_f64 = |d: &CFDictionary<CFString, CFType>, k: &CFString| -> Option<f64> {
        d.find(k)
            .and_then(|v| v.downcast::<CFNumber>())
            .and_then(|n| n.to_f64())
    };

    let mut out = Vec::new();
    for item in arr.iter() {
        let Some(dict) = item.downcast::<CFDictionary>() else {
            continue;
        };
        let dict: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_get_rule(dict.as_concrete_TypeRef()) };
        if dict_i64(&dict, &k_owner_pid) != Some(pid as i64) {
            continue;
        }
        if dict_i64(&dict, &k_layer) != Some(0) {
            continue;
        }
        let Some(wid_i64) = dict_i64(&dict, &k_number) else {
            continue;
        };
        if wid_i64 <= 0 || wid_i64 > u32::MAX as i64 {
            continue;
        }
        let wid = wid_i64 as u32;

        // Prefer live SkyLight bounds & ordered-in state; fall back to CGWindowList dictionary.
        let mut rect = CGRect::default();
        let got_sls_bounds = cid != 0
            && syms
                .get_window_bounds
                .map(|f| unsafe { f(cid, wid, &mut rect) == 0 })
                .unwrap_or(false);
        if !got_sls_bounds {
            if let Some(b_raw) = dict
                .find(&k_bounds)
                .and_then(|v| v.downcast::<CFDictionary>())
            {
                let bd: CFDictionary<CFString, CFType> =
                    unsafe { CFDictionary::wrap_under_get_rule(b_raw.as_concrete_TypeRef()) };
                rect.x = dict_f64(&bd, &k_x).unwrap_or(0.0);
                rect.y = dict_f64(&bd, &k_y).unwrap_or(0.0);
                rect.w = dict_f64(&bd, &k_w).unwrap_or(0.0);
                rect.h = dict_f64(&bd, &k_h).unwrap_or(0.0);
            }
        }

        let mut ordered_in = dict
            .find(&k_is_onscreen)
            .and_then(|v| v.downcast::<core_foundation::boolean::CFBoolean>())
            .map(bool::from)
            .unwrap_or(false);
        if cid != 0 {
            if let Some(is_ordered) = syms.window_is_ordered_in {
                let mut sls_ord: u8 = 0;
                if unsafe { is_ordered(cid, wid, &mut sls_ord) } == 0 {
                    ordered_in = sls_ord != 0;
                }
            }
        }

        out.push(WindowInfo {
            wid,
            x: rect.x,
            y: rect.y,
            w: rect.w,
            h: rect.h,
            ordered_in,
        });
    }
    out
}

/// Build the 20-byte macOS HIServices remote accessibility token used by
/// `_AXUIElementCreateWithRemoteToken` to reach windows on non-active Spaces / full-screen desktops.
pub(crate) fn build_remote_ax_token(pid: i32, elem_id: u64) -> [u8; 20] {
    let mut buf = [0u8; 20];
    buf[0..4].copy_from_slice(&pid.to_ne_bytes());
    // bytes 4..8 are 0i32
    buf[8..12].copy_from_slice(&0x636f_636f_i32.to_ne_bytes()); // "coco"
    buf[12..20].copy_from_slice(&elem_id.to_ne_bytes());
    buf
}

static REMOTE_ELEM_CACHE: OnceLock<Mutex<HashMap<i32, Vec<u64>>>> = OnceLock::new();

fn remote_cache() -> &'static Mutex<HashMap<i32, Vec<u64>>> {
    REMOTE_ELEM_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Cross-Space fallback for `AXWindows`: discovers owned `AXUIElementRef`s for layer-0 windows
/// of `pid` even when those windows reside on another Space or full-screen desktop.
///
/// Caller owns every returned `AXUIElementRef` (must wrap with `El::from_owned` or `CFRelease`).
pub fn discover_remote_ax_windows(pid: i32) -> Vec<AXUIElementRef> {
    if pid <= 0 {
        return Vec::new();
    }
    let syms = symbols();
    let (Some(create_remote), Some(get_wid)) = (
        syms.ax_ui_element_create_with_remote_token,
        syms.ax_ui_element_get_window,
    ) else {
        return Vec::new();
    };

    // Only probe when WindowServer confirms this PID actually owns at least one real layer-0 window.
    let target_wids: HashSet<u32> = process_layer0_windows(pid)
        .into_iter()
        .filter(|w| w.w >= 100.0 && w.h >= 100.0)
        .map(|w| w.wid)
        .collect();
    if target_wids.is_empty() {
        return Vec::new();
    }

    let mut found_wids: HashSet<u32> = HashSet::with_capacity(target_wids.len());
    let mut found_els: Vec<AXUIElementRef> = Vec::with_capacity(target_wids.len());
    let mut found_elem_ids: Vec<u64> = Vec::with_capacity(target_wids.len());

    let try_elem = |elem_id: u64,
                    found_wids: &mut HashSet<u32>,
                    found_els: &mut Vec<AXUIElementRef>,
                    found_elem_ids: &mut Vec<u64>| {
        let token = build_remote_ax_token(pid, elem_id);
        let data = CFData::from_buffer(&token);
        let el = unsafe { create_remote(data.as_concrete_TypeRef()) };
        if el.is_null() {
            return;
        }
        let mut wid: u32 = 0;
        let err = unsafe { get_wid(el, &mut wid) };
        if err == 0 && wid != 0 && target_wids.contains(&wid) && found_wids.insert(wid) {
            found_els.push(el);
            found_elem_ids.push(elem_id);
        } else {
            unsafe { CFRelease(el as CFTypeRef) };
        }
    };

    // 1. Check previously observed element IDs for this PID first (sub-millisecond hit).
    let cached_ids: Vec<u64> = remote_cache().lock().get(&pid).cloned().unwrap_or_default();
    for &elem_id in &cached_ids {
        try_elem(
            elem_id,
            &mut found_wids,
            &mut found_els,
            &mut found_elem_ids,
        );
        if found_wids.len() == target_wids.len() {
            return found_els;
        }
    }

    // 2. Bounded scan across low element IDs (capped at 100ms) until all target windows are found.
    let deadline = Instant::now() + Duration::from_millis(100);
    for elem_id in 0u64..1000 {
        if cached_ids.contains(&elem_id) {
            continue;
        }
        if elem_id % 32 == 0 && Instant::now() >= deadline {
            break;
        }
        try_elem(
            elem_id,
            &mut found_wids,
            &mut found_els,
            &mut found_elem_ids,
        );
        if found_wids.len() == target_wids.len() {
            break;
        }
    }

    if !found_elem_ids.is_empty() {
        let mut cache = remote_cache().lock();
        if cache.len() > 8 {
            cache.clear();
        }
        cache.insert(pid, found_elem_ids);
    }
    found_els
}

static WS_NOTIFY_CALLBACK: OnceLock<fn(u32)> = OnceLock::new();
static WS_NOTIFY_INSTALLED: AtomicBool = AtomicBool::new(false);

unsafe extern "C" fn sls_notify_trampoline(
    event: u32,
    _data: *mut c_void,
    _data_len: usize,
    _context: *mut c_void,
    _cid: i32,
) {
    if let Some(cb) = WS_NOTIFY_CALLBACK.get() {
        cb(event);
    }
}

/// Subscribe to WindowServer-level frontmost-application and Space-change notifications via
/// `SLSRegisterConnectionNotifyProc`. Fires directly on SkyLight's event thread without waiting
/// for the AppKit main run loop. Safe to call multiple times (installs once).
pub fn register_window_server_observer(on_event: fn(u32)) -> bool {
    if WS_NOTIFY_INSTALLED.load(Ordering::Acquire) {
        return true;
    }
    let syms = symbols();
    let (Some(main_cid), Some(register_proc)) = (
        syms.main_connection_id,
        syms.register_connection_notify_proc,
    ) else {
        return false;
    };
    let cid = unsafe { main_cid() };
    if cid == 0 {
        return false;
    }
    let _ = WS_NOTIFY_CALLBACK.set(on_event);
    let e1 = unsafe {
        register_proc(
            cid,
            sls_notify_trampoline,
            K_CGS_EVENT_FRONTMOST_APP_CHANGED,
            std::ptr::null_mut(),
        )
    };
    let e2 = unsafe {
        register_proc(
            cid,
            sls_notify_trampoline,
            K_CGS_EVENT_SPACE_CHANGED,
            std::ptr::null_mut(),
        )
    };
    if e1 == 0 || e2 == 0 {
        WS_NOTIFY_INSTALLED.store(true, Ordering::Release);
        log::debug!(
            "registered SkyLight WindowServer observer (frontmost_err={e1}, space_err={e2})"
        );
        true
    } else {
        false
    }
}

/// Apply a custom SkyLight compositor blur radius to a window owned by this process
/// (e.g. the menu-bar control panel). Silently returns `false` if unavailable.
pub fn set_window_background_blur_radius(wid: u32, radius: i32) -> bool {
    if wid == 0 || radius < 0 {
        return false;
    }
    let syms = symbols();
    let (Some(main_cid), Some(set_blur)) = (
        syms.main_connection_id,
        syms.set_window_background_blur_radius,
    ) else {
        return false;
    };
    let cid = unsafe { main_cid() };
    if cid == 0 {
        return false;
    }
    unsafe { set_blur(cid, wid, radius) == 0 }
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

/// Post an `Escape` keystroke directly to `pid`'s event queue via `CGEventPostToPid` without
/// activating the process, used as a zero-focus fallback to dismiss lingering floating menus.
pub fn post_escape_to_pid(pid: i32) -> Result<(), String> {
    if pid <= 0 {
        return Err("无效的目标进程 PID".into());
    }
    unsafe {
        let source = CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_PRIVATE);
        let down = CGEventCreateKeyboardEvent(source, K_VK_ESCAPE, true);
        let up = CGEventCreateKeyboardEvent(source, K_VK_ESCAPE, false);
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
            return Err("创建 CGEvent Escape 事件失败".into());
        }
        CGEventPostToPid(pid, down);
        std::thread::sleep(Duration::from_millis(8));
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
        assert!(syms.main_connection_id.is_some());
        assert!(syms.get_process_for_pid.is_some());
        assert!(syms.get_process_pid.is_some());
        assert!(syms.get_front_process.is_some());
        assert!(syms.set_front_process_with_options.is_some());
        assert!(syms.post_event_record_to.is_some());
        assert!(syms.get_window_bounds.is_some());
        assert!(syms.window_is_ordered_in.is_some());
        assert!(syms.register_connection_notify_proc.is_some());
        assert!(syms.set_window_background_blur_radius.is_some());
        assert!(syms.ax_ui_element_get_window.is_some());
        assert!(syms.ax_ui_element_create_with_remote_token.is_some());
    }

    #[test]
    fn frontmost_pid_returns_live_positive_pid() {
        let fp = frontmost_pid();
        assert!(fp.is_some_and(|p| p > 0));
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
    fn remote_ax_token_encodes_pid_magic_and_elem_id() {
        let token = build_remote_ax_token(89024, 42);
        assert_eq!(&token[0..4], &89024_i32.to_ne_bytes());
        assert_eq!(&token[4..8], &0_i32.to_ne_bytes());
        assert_eq!(&token[8..12], &0x636f_636f_i32.to_ne_bytes());
        assert_eq!(&token[12..20], &42_u64.to_ne_bytes());
    }

    #[test]
    fn invalid_pids_are_rejected_cleanly() {
        assert!(!activate_window_or_process(0, None));
        assert!(!activate_window_or_process(-1, Some(42)));
        assert!(process_layer0_windows(0).is_empty());
        assert!(discover_remote_ax_windows(-1).is_empty());
        assert!(post_mouse_click_to_pid(0, 10.0, 10.0, false).is_err());
        assert!(post_cmd_v_to_pid(-5).is_err());
    }
}
