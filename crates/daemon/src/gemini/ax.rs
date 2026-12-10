//! Thin safe wrapper over the macOS Accessibility API (AXUIElement).

use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const DEFAULT_AX_TIMEOUT_SECS: f32 = 1.5;
const DEFAULT_TREE_DEADLINE: Duration = Duration::from_millis(3500);

static LAST_API_DISABLED: AtomicBool = AtomicBool::new(false);

/// Returns true if a recent AX IPC call returned `kAXErrorAPIDisabled` (-25211),
/// indicating Accessibility permission was revoked or the Accessibility server is unavailable.
pub fn was_api_disabled() -> bool {
    LAST_API_DISABLED.load(Ordering::Acquire)
}

/// Only `kAXErrorCannotComplete` (-25204) is a transient IPC / layout-in-progress error worth
/// retrying. Missing attributes (`kAXErrorAttributeUnsupported` / `kAXErrorNoValue`) must NOT
/// be retried.
pub fn is_transient_ax_error(err: AXError) -> bool {
    err == kAXErrorCannotComplete
}

pub fn is_api_disabled_error(err: AXError) -> bool {
    err == kAXErrorAPIDisabled
}

#[inline]
fn record_ax_error(err: AXError) {
    if err == kAXErrorSuccess {
        LAST_API_DISABLED.store(false, Ordering::Release);
    } else if is_api_disabled_error(err) {
        LAST_API_DISABLED.store(true, Ordering::Release);
    }
}

use accessibility_sys::*;
use core_foundation::array::{CFArray, CFArrayRef};
use core_foundation::base::{CFGetTypeID, CFRelease, CFRetain, CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::runloop::{kCFRunLoopDefaultMode, CFRunLoop, CFRunLoopRef};
use core_foundation::string::CFString;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct CGSize {
    w: f64,
    h: f64,
}

pub struct El(AXUIElementRef);

// AXUIElementRef is a CFType; retain/release are thread-safe. The daemon only uses elements on
// the driver thread, but the type must be movable into it.
unsafe impl Send for El {}

impl Drop for El {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0 as CFTypeRef) }
        }
    }
}

impl Clone for El {
    fn clone(&self) -> Self {
        if !self.0.is_null() {
            unsafe { CFRetain(self.0 as CFTypeRef) };
        }
        El(self.0)
    }
}

impl PartialEq for El {
    fn eq(&self, other: &Self) -> bool {
        self.0 == other.0
            || (!self.0.is_null()
                && !other.0.is_null()
                && unsafe {
                    core_foundation_sys::base::CFEqual(
                        self.0 as core_foundation_sys::base::CFTypeRef,
                        other.0 as core_foundation_sys::base::CFTypeRef,
                    ) != 0
                })
    }
}

impl Eq for El {}

impl std::fmt::Debug for El {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "El({:p})", self.0)
    }
}

impl El {
    pub fn window_id(&self) -> Option<u32> {
        super::skylight::ax_element_window_id(self.0)
    }
}

/// Attributes fetched in one IPC round trip for every node.
const BATCH: &[&str] = &[
    "AXRole",
    "AXSubrole",
    "AXIdentifier",
    "AXTitle",
    "AXDescription",
    "AXValue",
    "AXHelp",
    "AXSelected",
    "AXEnabled",
    "AXChildren",
];

#[derive(Clone, Debug, Default)]
pub struct Node {
    pub role: String,
    pub subrole: String,
    pub id: String,
    pub title: String,
    pub desc: String,
    pub value: String,
    pub help: String,
    pub selected: bool,
    pub enabled: bool,
}

#[derive(Clone, Debug)]
pub struct Tree {
    pub node: Node,
    pub el: El,
    pub kids: Vec<Tree>,
}

impl Tree {
    /// Depth-first search.
    pub fn find(&self, pred: &dyn Fn(&Node) -> bool) -> Option<&Tree> {
        if pred(&self.node) {
            return Some(self);
        }
        self.kids.iter().find_map(|k| k.find(pred))
    }

    pub fn find_all<'a>(&'a self, pred: &dyn Fn(&Node) -> bool, out: &mut Vec<&'a Tree>) {
        if pred(&self.node) {
            out.push(self);
        }
        for k in &self.kids {
            k.find_all(pred, out);
        }
    }

    pub fn all(&self, pred: &dyn Fn(&Node) -> bool) -> Vec<&Tree> {
        let mut v = Vec::new();
        self.find_all(pred, &mut v);
        v
    }

    pub fn by_id(&self, id: &str) -> Option<&Tree> {
        self.find(&|n| n.id == id)
    }

    pub fn walk<'a>(&'a self, f: &mut dyn FnMut(&'a Tree, usize), depth: usize) {
        f(self, depth);
        for k in &self.kids {
            k.walk(f, depth + 1);
        }
    }
}

fn cfstr(s: &str) -> CFString {
    CFString::new(s)
}

fn cf_to_string(v: &CFType) -> Option<String> {
    if let Some(s) = v.downcast::<CFString>() {
        return Some(s.to_string());
    }
    if let Some(n) = v.downcast::<CFNumber>() {
        if let Some(i) = n.to_i64() {
            return Some(i.to_string());
        }
        return n.to_f64().map(|f| f.to_string());
    }
    if let Some(b) = v.downcast::<CFBoolean>() {
        return Some(if bool::from(b) {
            "1".into()
        } else {
            "0".into()
        });
    }
    None
}

fn is_ax_element(r: CFTypeRef) -> bool {
    unsafe { CFGetTypeID(r) == AXUIElementGetTypeID() }
}

fn is_ax_error_value(r: CFTypeRef) -> bool {
    unsafe {
        CFGetTypeID(r) == AXValueGetTypeID()
            && AXValueGetType(r as AXValueRef) == kAXValueTypeAXError
    }
}

pub fn is_trusted() -> bool {
    unsafe { AXIsProcessTrusted() }
}

/// Query WindowServer/HIServices directly via Mach IPC for the PID of the application
/// currently holding system-wide accessibility focus. Never lags behind main-thread AppKit caches.
pub fn system_focused_pid() -> Option<i32> {
    if !is_trusted() {
        return None;
    }
    unsafe {
        let sys = AXUIElementCreateSystemWide();
        if sys.is_null() {
            return None;
        }
        AXUIElementSetMessagingTimeout(sys, 0.25);
        let attr = cfstr("AXFocusedApplication");
        let mut app_ref: CFTypeRef = ptr::null();
        let err = AXUIElementCopyAttributeValue(sys, attr.as_concrete_TypeRef(), &mut app_ref);
        CFRelease(sys as CFTypeRef);
        if err != kAXErrorSuccess || app_ref.is_null() {
            return None;
        }
        let mut pid: libc::pid_t = 0;
        let pid_err = if is_ax_element(app_ref) {
            AXUIElementGetPid(app_ref as AXUIElementRef, &mut pid)
        } else {
            kAXErrorFailure
        };
        CFRelease(app_ref);
        (pid_err == kAXErrorSuccess && pid > 0).then_some(pid)
    }
}

/// Query WindowServer/HIServices via Mach IPC for both the currently focused application PID
/// and its focused window's `CGWindowID` (via `_AXUIElementGetWindow`), enabling precise
/// single-window focus restoration via SkyLight without raising unrelated windows.
pub fn system_focused_target() -> Option<(i32, Option<u32>)> {
    if !is_trusted() {
        return None;
    }
    unsafe {
        let sys = AXUIElementCreateSystemWide();
        if sys.is_null() {
            return None;
        }
        AXUIElementSetMessagingTimeout(sys, 0.25);
        let attr = cfstr("AXFocusedApplication");
        let mut app_ref: CFTypeRef = ptr::null();
        let err = AXUIElementCopyAttributeValue(sys, attr.as_concrete_TypeRef(), &mut app_ref);
        CFRelease(sys as CFTypeRef);
        if err != kAXErrorSuccess || app_ref.is_null() {
            return None;
        }
        if !is_ax_element(app_ref) {
            CFRelease(app_ref);
            return None;
        }
        let app_el = app_ref as AXUIElementRef;
        let mut pid: libc::pid_t = 0;
        let pid_err = AXUIElementGetPid(app_el, &mut pid);
        if pid_err != kAXErrorSuccess || pid <= 0 {
            CFRelease(app_ref);
            return None;
        }
        AXUIElementSetMessagingTimeout(app_el, 0.2);
        let win_attr = cfstr("AXFocusedWindow");
        let mut win_ref: CFTypeRef = ptr::null();
        let wid =
            if AXUIElementCopyAttributeValue(app_el, win_attr.as_concrete_TypeRef(), &mut win_ref)
                == kAXErrorSuccess
                && !win_ref.is_null()
            {
                let w = if is_ax_element(win_ref) {
                    super::skylight::ax_element_window_id(win_ref as AXUIElementRef)
                } else {
                    None
                };
                CFRelease(win_ref);
                w
            } else {
                None
            };
        CFRelease(app_ref);
        Some((pid, wid))
    }
}

/// Query the currently focused `CGWindowID` of `pid` with a short non-blocking timeout.
pub fn focused_window_id(pid: i32) -> Option<u32> {
    if pid <= 0 || !is_trusted() {
        return None;
    }
    unsafe {
        let app_el = AXUIElementCreateApplication(pid);
        if app_el.is_null() {
            return None;
        }
        AXUIElementSetMessagingTimeout(app_el, 0.15);
        let win_attr = cfstr("AXFocusedWindow");
        let mut win_ref: CFTypeRef = ptr::null();
        let wid =
            if AXUIElementCopyAttributeValue(app_el, win_attr.as_concrete_TypeRef(), &mut win_ref)
                == kAXErrorSuccess
                && !win_ref.is_null()
            {
                let w = if is_ax_element(win_ref) {
                    super::skylight::ax_element_window_id(win_ref as AXUIElementRef)
                } else {
                    None
                };
                CFRelease(win_ref);
                w
            } else {
                None
            };
        CFRelease(app_el as CFTypeRef);
        wid
    }
}

/// Ask macOS to show the Accessibility permission prompt for this process.
pub fn prompt_trust() -> bool {
    unsafe {
        let key = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
        let dict = CFDictionary::from_CFType_pairs(&[(
            key.as_CFType(),
            CFBoolean::true_value().as_CFType(),
        )]);
        AXIsProcessTrustedWithOptions(dict.as_concrete_TypeRef() as _)
    }
}

impl El {
    pub fn app(pid: i32) -> El {
        let e = unsafe { AXUIElementCreateApplication(pid) };
        if !e.is_null() {
            unsafe { AXUIElementSetMessagingTimeout(e, DEFAULT_AX_TIMEOUT_SECS) };
        }
        El(e)
    }

    /// Per-element IPC timeout (seconds). Short timeouts are needed for actions such as
    /// AXShowMenu that block until the menu closes.
    pub fn set_timeout(&self, secs: f32) {
        if !self.0.is_null() {
            unsafe { AXUIElementSetMessagingTimeout(self.0, secs) };
        }
    }

    /// Wrap a +0 reference by retaining it and clamping its IPC timeout so child nodes never
    /// fall back to macOS's 6-second default timeout and freeze the driver thread.
    unsafe fn retain_from(r: CFTypeRef) -> El {
        if !r.is_null() {
            CFRetain(r);
        }
        let e = r as AXUIElementRef;
        if !e.is_null() {
            AXUIElementSetMessagingTimeout(e, DEFAULT_AX_TIMEOUT_SECS);
        }
        El(e)
    }

    fn copy_attr_with_retry(&self, name: &str, max_retries: usize) -> Option<CFType> {
        let n = cfstr(name);
        for attempt in 0..=max_retries {
            let mut v: CFTypeRef = ptr::null();
            let err =
                unsafe { AXUIElementCopyAttributeValue(self.0, n.as_concrete_TypeRef(), &mut v) };
            record_ax_error(err);
            if err == kAXErrorSuccess && !v.is_null() {
                return Some(unsafe { CFType::wrap_under_create_rule(v) });
            }
            if is_transient_ax_error(err) && attempt < max_retries {
                std::thread::sleep(Duration::from_millis(40 * (attempt as u64 + 1)));
                continue;
            }
            return None;
        }
        None
    }

    fn copy_attr(&self, name: &str) -> Option<CFType> {
        self.copy_attr_with_retry(name, 0)
    }

    pub fn str_attr(&self, name: &str) -> Option<String> {
        self.copy_attr(name).and_then(|v| cf_to_string(&v))
    }

    pub fn bool_attr(&self, name: &str) -> Option<bool> {
        self.copy_attr(name)
            .and_then(|v| v.downcast::<CFBoolean>().map(bool::from))
    }

    pub fn num_attr(&self, name: &str) -> Option<f64> {
        self.copy_attr(name)
            .and_then(|v| v.downcast::<CFNumber>().and_then(|n| n.to_f64()))
    }

    pub fn point_attr(&self, name: &str) -> Option<(f64, f64)> {
        let v = self.copy_attr(name)?;
        let r = v.as_CFTypeRef();
        if unsafe { CFGetTypeID(r) != AXValueGetTypeID() } {
            return None;
        }
        let mut pt = CGPoint { x: 0.0, y: 0.0 };
        let ok = unsafe {
            AXValueGetValue(
                r as AXValueRef,
                kAXValueTypeCGPoint,
                &mut pt as *mut CGPoint as *mut c_void,
            )
        };
        if ok {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }

    pub fn size_attr(&self, name: &str) -> Option<(f64, f64)> {
        let v = self.copy_attr(name)?;
        let r = v.as_CFTypeRef();
        if unsafe { CFGetTypeID(r) != AXValueGetTypeID() } {
            return None;
        }
        let mut sz = CGSize { w: 0.0, h: 0.0 };
        let ok = unsafe {
            AXValueGetValue(
                r as AXValueRef,
                kAXValueTypeCGSize,
                &mut sz as *mut CGSize as *mut c_void,
            )
        };
        if ok {
            Some((sz.w, sz.h))
        } else {
            None
        }
    }

    pub fn el_attr(&self, name: &str) -> Option<El> {
        let v = self.copy_attr(name)?;
        let r = v.as_CFTypeRef();
        if is_ax_element(r) {
            Some(unsafe { El::retain_from(r) })
        } else {
            None
        }
    }

    pub fn els_attr(&self, name: &str) -> Vec<El> {
        let Some(v) = self.copy_attr(name) else {
            return vec![];
        };
        els_from_array(&v)
    }

    pub fn children(&self) -> Vec<El> {
        self.els_attr("AXChildren")
    }

    /// Wrap an already-owned (+1) `AXUIElementRef`, clamping its IPC timeout.
    unsafe fn from_owned(e: AXUIElementRef) -> El {
        if !e.is_null() {
            AXUIElementSetMessagingTimeout(e, DEFAULT_AX_TIMEOUT_SECS);
        }
        El(e)
    }

    pub fn windows(&self) -> Vec<El> {
        if let Some(v) = self.copy_attr_with_retry("AXWindows", 2) {
            let wins = els_from_array(&v);
            if !wins.is_empty() {
                return wins;
            }
        }
        // Cross-Space / full-screen fallback: macOS's `AXWindows` only returns windows on the
        // currently active Space. Recover off-Space windows via `_AXUIElementCreateWithRemoteToken`.
        let mut pid: libc::pid_t = 0;
        if unsafe { AXUIElementGetPid(self.0, &mut pid) } == kAXErrorSuccess && pid > 0 {
            let remote = super::skylight::discover_remote_ax_windows(pid);
            if !remote.is_empty() {
                return remote
                    .into_iter()
                    .map(|raw| unsafe { El::from_owned(raw) })
                    .collect();
            }
        }
        vec![]
    }

    pub fn parent(&self) -> Option<El> {
        self.el_attr("AXParent")
    }

    /// Fetch the common attributes plus children in one call.
    pub fn fetch(&self) -> (Node, Vec<El>) {
        let names: Vec<CFString> = BATCH.iter().map(|s| cfstr(s)).collect();
        let arr = CFArray::from_CFTypes(&names);
        let mut out: CFArrayRef = ptr::null();
        let mut err = unsafe {
            AXUIElementCopyMultipleAttributeValues(self.0, arr.as_concrete_TypeRef(), 0, &mut out)
        };
        if is_transient_ax_error(err) {
            std::thread::sleep(Duration::from_millis(40));
            out = ptr::null();
            err = unsafe {
                AXUIElementCopyMultipleAttributeValues(
                    self.0,
                    arr.as_concrete_TypeRef(),
                    0,
                    &mut out,
                )
            };
        }
        record_ax_error(err);
        let mut node = Node {
            enabled: true,
            ..Default::default()
        };
        let mut kids = Vec::new();
        if err != kAXErrorSuccess || out.is_null() {
            return (node, kids);
        }
        let values: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(out) };
        for (i, v) in values.iter().enumerate() {
            let r = v.as_CFTypeRef();
            if r.is_null() || is_ax_error_value(r) {
                continue;
            }
            match BATCH[i] {
                "AXChildren" => kids = els_from_array(&v),
                "AXSelected" => {
                    node.selected = v.downcast::<CFBoolean>().map(bool::from).unwrap_or(false)
                }
                "AXEnabled" => {
                    node.enabled = v.downcast::<CFBoolean>().map(bool::from).unwrap_or(true)
                }
                name => {
                    let s = cf_to_string(&v).unwrap_or_default();
                    match name {
                        "AXRole" => node.role = s,
                        "AXSubrole" => node.subrole = s,
                        "AXIdentifier" => node.id = s,
                        "AXTitle" => node.title = s,
                        "AXDescription" => node.desc = s,
                        "AXValue" => node.value = s,
                        "AXHelp" => node.help = s,
                        _ => {}
                    }
                }
            }
        }
        (node, kids)
    }

    pub fn node(&self) -> Node {
        self.fetch().0
    }

    /// Snapshot a subtree with a wall-clock deadline so a stalled UI node cannot hang AX.
    /// `skip` prunes subtrees (their root is kept without children).
    pub fn tree(&self, max_depth: usize, budget: &mut usize, skip: &dyn Fn(&Node) -> bool) -> Tree {
        let deadline = Instant::now() + DEFAULT_TREE_DEADLINE;
        self.tree_until(max_depth, budget, deadline, skip)
    }

    fn tree_until(
        &self,
        max_depth: usize,
        budget: &mut usize,
        deadline: Instant,
        skip: &dyn Fn(&Node) -> bool,
    ) -> Tree {
        let (node, kids) = self.fetch();
        *budget = budget.saturating_sub(1);
        let mut t = Tree {
            node,
            el: self.clone(),
            kids: vec![],
        };
        if max_depth == 0 || *budget == 0 || Instant::now() >= deadline || skip(&t.node) {
            return t;
        }
        for k in kids {
            if *budget == 0 || Instant::now() >= deadline {
                break;
            }
            t.kids
                .push(k.tree_until(max_depth - 1, budget, deadline, skip));
        }
        t
    }

    pub fn actions(&self) -> Vec<String> {
        let mut out: CFArrayRef = ptr::null();
        let err = unsafe { AXUIElementCopyActionNames(self.0, &mut out) };
        if err != kAXErrorSuccess || out.is_null() {
            return vec![];
        }
        let arr: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(out) };
        arr.iter().filter_map(|v| cf_to_string(&v)).collect()
    }

    pub fn perform(&self, action: &str) -> Result<(), i32> {
        if self.0.is_null() {
            return Err(kAXErrorFailure);
        }
        let a = cfstr(action);
        let max_retries = if action == "AXShowMenu" { 0 } else { 2 };
        let mut last_err = kAXErrorFailure;
        for attempt in 0..=max_retries {
            let err = unsafe { AXUIElementPerformAction(self.0, a.as_concrete_TypeRef()) };
            record_ax_error(err);
            if err == kAXErrorSuccess {
                return Ok(());
            }
            last_err = err;
            if is_transient_ax_error(err) && attempt < max_retries {
                std::thread::sleep(Duration::from_millis(30 * (attempt as u64 + 1)));
                continue;
            }
            break;
        }
        Err(last_err)
    }

    pub fn press(&self) -> Result<(), i32> {
        self.perform("AXPress")
    }

    fn set_raw(&self, attr: &str, value: CFTypeRef) -> Result<(), i32> {
        if self.0.is_null() {
            return Err(kAXErrorFailure);
        }
        let a = cfstr(attr);
        let mut last_err = kAXErrorFailure;
        for attempt in 0..=2usize {
            let err =
                unsafe { AXUIElementSetAttributeValue(self.0, a.as_concrete_TypeRef(), value) };
            record_ax_error(err);
            if err == kAXErrorSuccess {
                return Ok(());
            }
            last_err = err;
            if is_transient_ax_error(err) && attempt < 2 {
                std::thread::sleep(Duration::from_millis(30 * (attempt as u64 + 1)));
                continue;
            }
            break;
        }
        Err(last_err)
    }

    pub fn set_num(&self, attr: &str, value: f64) -> Result<(), i32> {
        let num = CFNumber::from(value);
        self.set_raw(attr, num.as_CFTypeRef())
    }

    pub fn set_str(&self, attr: &str, value: &str) -> Result<(), i32> {
        let v = cfstr(value);
        self.set_raw(attr, v.as_CFTypeRef())
    }

    pub fn set_bool(&self, attr: &str, value: bool) -> Result<(), i32> {
        let v = if value {
            CFBoolean::true_value()
        } else {
            CFBoolean::false_value()
        };
        self.set_raw(attr, v.as_CFTypeRef())
    }

    pub fn set_point(&self, attr: &str, x: f64, y: f64) -> Result<(), i32> {
        let pt = CGPoint { x, y };
        let val =
            unsafe { AXValueCreate(kAXValueTypeCGPoint, &pt as *const CGPoint as *const c_void) };
        if val.is_null() {
            return Err(kAXErrorFailure);
        }
        let res = self.set_raw(attr, val as CFTypeRef);
        unsafe { CFRelease(val as CFTypeRef) };
        res
    }

    pub fn set_size(&self, attr: &str, w: f64, h: f64) -> Result<(), i32> {
        let sz = CGSize { w, h };
        let val =
            unsafe { AXValueCreate(kAXValueTypeCGSize, &sz as *const CGSize as *const c_void) };
        if val.is_null() {
            return Err(kAXErrorFailure);
        }
        let res = self.set_raw(attr, val as CFTypeRef);
        unsafe { CFRelease(val as CFTypeRef) };
        res
    }
}

fn els_from_array(v: &CFType) -> Vec<El> {
    let Some(untyped) = v.downcast::<CFArray>() else {
        return vec![];
    };
    let arr: CFArray<CFType> =
        unsafe { CFArray::wrap_under_get_rule(untyped.as_concrete_TypeRef()) };
    let mut out = Vec::with_capacity(arr.len() as usize);
    for item in arr.iter() {
        let r = item.as_CFTypeRef();
        if !r.is_null() && is_ax_element(r) {
            out.push(unsafe { El::retain_from(r) });
        }
    }
    out
}

mod observer;
pub use observer::AppObserver;
