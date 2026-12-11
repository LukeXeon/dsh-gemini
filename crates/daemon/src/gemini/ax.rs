//! Thin safe wrapper over the macOS Accessibility API (AXUIElement).

use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use objc2_application_services::{
    kAXTrustedCheckOptionPrompt, AXCopyMultipleAttributeOptions, AXError, AXIsProcessTrusted,
    AXIsProcessTrustedWithOptions, AXUIElement, AXValue, AXValueType,
};
use objc2_core_foundation::{
    CFArray, CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType, CGPoint, CGSize, Type,
};

const DEFAULT_AX_TIMEOUT_SECS: f32 = 1.5;
const DEFAULT_TREE_DEADLINE: Duration = Duration::from_millis(3500);

static LAST_API_DISABLED: AtomicBool = AtomicBool::new(false);

/// Returns true if a recent AX IPC call returned `AXError::APIDisabled` (-25211),
/// indicating Accessibility permission was revoked or the Accessibility server is unavailable.
pub fn was_api_disabled() -> bool {
    LAST_API_DISABLED.load(Ordering::Acquire)
}

/// Only `AXError::CannotComplete` (-25204) is a transient IPC / layout-in-progress error worth
/// retrying. Missing attributes (`AttributeUnsupported` / `NoValue`) must NOT be retried.
pub fn is_transient_ax_error(err: AXError) -> bool {
    err == AXError::CannotComplete
}

pub fn is_api_disabled_error(err: AXError) -> bool {
    err == AXError::APIDisabled
}

#[inline]
fn record_ax_error(err: AXError) {
    if err == AXError::Success {
        LAST_API_DISABLED.store(false, Ordering::Release);
    } else if is_api_disabled_error(err) {
        LAST_API_DISABLED.store(true, Ordering::Release);
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct El(CFRetained<AXUIElement>);

// AXUIElement is a CFType; retain/release are thread-safe. The daemon only uses elements on
// the driver thread, but the type must be movable into it.
unsafe impl Send for El {}

impl std::fmt::Debug for El {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "El({:p})", std::ptr::from_ref(&*self.0))
    }
}

impl El {
    pub fn window_id(&self) -> Option<u32> {
        super::skylight::ax_element_window_id(&self.0)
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

fn cfstr(s: &str) -> CFRetained<CFString> {
    CFString::from_str(s)
}

fn cf_to_string(v: &CFType) -> Option<String> {
    if let Some(s) = v.downcast_ref::<CFString>() {
        return Some(s.to_string());
    }
    if let Some(n) = v.downcast_ref::<CFNumber>() {
        if let Some(i) = n.as_i64() {
            return Some(i.to_string());
        }
        return n.as_f64().map(|f| f.to_string());
    }
    if let Some(b) = v.downcast_ref::<CFBoolean>() {
        return Some(if b.value() { "1".into() } else { "0".into() });
    }
    None
}

fn is_ax_error_value(v: &CFType) -> bool {
    v.downcast_ref::<AXValue>()
        .map(|val| unsafe { val.r#type() == AXValueType::AXError })
        .unwrap_or(false)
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
        let sys = AXUIElement::new_system_wide();
        sys.set_messaging_timeout(0.25);
        let attr = cfstr("AXFocusedApplication");
        let mut raw: *const CFType = ptr::null();
        let err = sys.copy_attribute_value(&attr, NonNull::from(&mut raw));
        if err != AXError::Success {
            return None;
        }
        let app_val = CFRetained::from_raw(NonNull::new(raw as *mut CFType)?);
        let app_el = app_val.downcast_ref::<AXUIElement>()?;
        let mut pid: libc::pid_t = 0;
        let pid_err = app_el.pid(NonNull::from(&mut pid));
        (pid_err == AXError::Success && pid > 0).then_some(pid)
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
        let sys = AXUIElement::new_system_wide();
        sys.set_messaging_timeout(0.25);
        let attr = cfstr("AXFocusedApplication");
        let mut raw: *const CFType = ptr::null();
        if sys.copy_attribute_value(&attr, NonNull::from(&mut raw)) != AXError::Success {
            return None;
        }
        let app_val = CFRetained::from_raw(NonNull::new(raw as *mut CFType)?);
        let app_el = app_val.downcast_ref::<AXUIElement>()?;
        let mut pid: libc::pid_t = 0;
        if app_el.pid(NonNull::from(&mut pid)) != AXError::Success || pid <= 0 {
            return None;
        }
        app_el.set_messaging_timeout(0.2);
        let win_attr = cfstr("AXFocusedWindow");
        let mut win_raw: *const CFType = ptr::null();
        let wid = if app_el.copy_attribute_value(&win_attr, NonNull::from(&mut win_raw))
            == AXError::Success
        {
            NonNull::new(win_raw as *mut CFType).and_then(|nn| {
                let win_val = CFRetained::from_raw(nn);
                win_val
                    .downcast_ref::<AXUIElement>()
                    .and_then(super::skylight::ax_element_window_id)
            })
        } else {
            None
        };
        Some((pid, wid))
    }
}

/// Query the currently focused `CGWindowID` of `pid` with a short non-blocking timeout.
pub fn focused_window_id(pid: i32) -> Option<u32> {
    if pid <= 0 || !is_trusted() {
        return None;
    }
    unsafe {
        let app_el = AXUIElement::new_application(pid);
        app_el.set_messaging_timeout(0.15);
        let win_attr = cfstr("AXFocusedWindow");
        let mut win_raw: *const CFType = ptr::null();
        if app_el.copy_attribute_value(&win_attr, NonNull::from(&mut win_raw)) != AXError::Success {
            return None;
        }
        let win_val = CFRetained::from_raw(NonNull::new(win_raw as *mut CFType)?);
        win_val
            .downcast_ref::<AXUIElement>()
            .and_then(super::skylight::ax_element_window_id)
    }
}

/// Ask macOS to show the Accessibility permission prompt for this process.
pub fn prompt_trust() -> bool {
    unsafe {
        let key = kAXTrustedCheckOptionPrompt;
        let val = CFBoolean::new(true);
        let dict = CFDictionary::from_slices(&[key], &[val]);
        AXIsProcessTrustedWithOptions(Some(dict.as_opaque()))
    }
}

impl El {
    pub fn app(pid: i32) -> El {
        let e = unsafe { AXUIElement::new_application(pid) };
        unsafe { e.set_messaging_timeout(DEFAULT_AX_TIMEOUT_SECS) };
        El(e)
    }

    /// Per-element IPC timeout (seconds). Short timeouts are needed for actions such as
    /// AXShowMenu that block until the menu closes.
    pub fn set_timeout(&self, secs: f32) {
        unsafe { self.0.set_messaging_timeout(secs) };
    }

    /// Wrap an owned `CFRetained<AXUIElement>` and clamp its IPC timeout so child nodes never
    /// fall back to macOS's 6-second default timeout and freeze the driver thread.
    fn from_retained(e: CFRetained<AXUIElement>) -> El {
        unsafe { e.set_messaging_timeout(DEFAULT_AX_TIMEOUT_SECS) };
        El(e)
    }

    fn copy_attr_with_retry(&self, name: &str, max_retries: usize) -> Option<CFRetained<CFType>> {
        let n = cfstr(name);
        for attempt in 0..=max_retries {
            let mut v: *const CFType = ptr::null();
            let err = unsafe { self.0.copy_attribute_value(&n, NonNull::from(&mut v)) };
            record_ax_error(err);
            if err == AXError::Success {
                if let Some(nn) = NonNull::new(v as *mut CFType) {
                    return Some(unsafe { CFRetained::from_raw(nn) });
                }
            }
            if is_transient_ax_error(err) && attempt < max_retries {
                std::thread::sleep(Duration::from_millis(40 * (attempt as u64 + 1)));
                continue;
            }
            return None;
        }
        None
    }

    fn copy_attr(&self, name: &str) -> Option<CFRetained<CFType>> {
        self.copy_attr_with_retry(name, 0)
    }

    pub fn str_attr(&self, name: &str) -> Option<String> {
        self.copy_attr(name).and_then(|v| cf_to_string(&v))
    }

    pub fn bool_attr(&self, name: &str) -> Option<bool> {
        self.copy_attr(name)
            .and_then(|v| v.downcast_ref::<CFBoolean>().map(|b| b.value()))
    }

    pub fn num_attr(&self, name: &str) -> Option<f64> {
        self.copy_attr(name)
            .and_then(|v| v.downcast_ref::<CFNumber>().and_then(|n| n.as_f64()))
    }

    pub fn point_attr(&self, name: &str) -> Option<(f64, f64)> {
        let v = self.copy_attr(name)?;
        let val = v.downcast_ref::<AXValue>()?;
        let mut pt = CGPoint::ZERO;
        let ok = unsafe {
            val.value(
                AXValueType::CGPoint,
                NonNull::from(&mut pt).cast::<c_void>(),
            )
        };
        ok.then_some((pt.x, pt.y))
    }

    pub fn size_attr(&self, name: &str) -> Option<(f64, f64)> {
        let v = self.copy_attr(name)?;
        let val = v.downcast_ref::<AXValue>()?;
        let mut sz = CGSize::ZERO;
        let ok = unsafe { val.value(AXValueType::CGSize, NonNull::from(&mut sz).cast::<c_void>()) };
        ok.then_some((sz.width, sz.height))
    }

    pub fn el_attr(&self, name: &str) -> Option<El> {
        let v = self.copy_attr(name)?;
        let ax_el = v.downcast::<AXUIElement>().ok()?;
        Some(El::from_retained(ax_el))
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
        if unsafe { self.0.pid(NonNull::from(&mut pid)) } == AXError::Success && pid > 0 {
            let remote = super::skylight::discover_remote_ax_windows(pid);
            if !remote.is_empty() {
                return remote.into_iter().map(El::from_retained).collect();
            }
        }
        vec![]
    }

    pub fn parent(&self) -> Option<El> {
        self.el_attr("AXParent")
    }

    /// Fetch the common attributes plus children in one call.
    pub fn fetch(&self) -> (Node, Vec<El>) {
        let names: Vec<CFRetained<CFString>> = BATCH.iter().map(|s| cfstr(s)).collect();
        let name_refs: Vec<&CFString> = names.iter().map(|s| &**s).collect();
        let arr = CFArray::from_objects(&name_refs);
        let mut out: *const CFArray = ptr::null();
        let mut err = unsafe {
            self.0.copy_multiple_attribute_values(
                arr.as_opaque(),
                AXCopyMultipleAttributeOptions(0),
                NonNull::from(&mut out),
            )
        };
        if is_transient_ax_error(err) {
            std::thread::sleep(Duration::from_millis(40));
            out = ptr::null();
            err = unsafe {
                self.0.copy_multiple_attribute_values(
                    arr.as_opaque(),
                    AXCopyMultipleAttributeOptions(0),
                    NonNull::from(&mut out),
                )
            };
        }
        record_ax_error(err);
        let mut node = Node {
            enabled: true,
            ..Default::default()
        };
        let mut kids = Vec::new();
        if err != AXError::Success {
            return (node, kids);
        }
        let Some(out_nn) = NonNull::new(out as *mut CFArray) else {
            return (node, kids);
        };
        let values = unsafe { CFRetained::from_raw(out_nn) };
        let count = values.count();
        for i in 0..count {
            let Some(&name) = BATCH.get(i as usize) else {
                break;
            };
            let raw = unsafe { values.value_at_index(i) };
            if raw.is_null() {
                continue;
            }
            let v = unsafe { &*raw.cast::<CFType>() };
            if is_ax_error_value(v) {
                continue;
            }
            match name {
                "AXChildren" => kids = els_from_array(v),
                "AXSelected" => {
                    node.selected = v
                        .downcast_ref::<CFBoolean>()
                        .map(|b| b.value())
                        .unwrap_or(false)
                }
                "AXEnabled" => {
                    node.enabled = v
                        .downcast_ref::<CFBoolean>()
                        .map(|b| b.value())
                        .unwrap_or(true)
                }
                other => {
                    let s = cf_to_string(v).unwrap_or_default();
                    match other {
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
        let mut out: *const CFArray = ptr::null();
        let err = unsafe { self.0.copy_action_names(NonNull::from(&mut out)) };
        if err != AXError::Success {
            return vec![];
        }
        let Some(nn) = NonNull::new(out as *mut CFArray) else {
            return vec![];
        };
        let arr = unsafe { CFRetained::from_raw(nn) };
        let mut res = Vec::with_capacity(arr.count() as usize);
        for i in 0..arr.count() {
            let raw = unsafe { arr.value_at_index(i) };
            if !raw.is_null() {
                let v = unsafe { &*raw.cast::<CFType>() };
                if let Some(s) = cf_to_string(v) {
                    res.push(s);
                }
            }
        }
        res
    }

    pub fn perform(&self, action: &str) -> Result<(), i32> {
        let a = cfstr(action);
        let max_retries = if action == "AXShowMenu" { 0 } else { 2 };
        let mut last_err = AXError::Failure;
        for attempt in 0..=max_retries {
            let err = unsafe { self.0.perform_action(&a) };
            record_ax_error(err);
            if err == AXError::Success {
                return Ok(());
            }
            last_err = err;
            if is_transient_ax_error(err) && attempt < max_retries {
                std::thread::sleep(Duration::from_millis(30 * (attempt as u64 + 1)));
                continue;
            }
            break;
        }
        Err(last_err.0)
    }

    pub fn press(&self) -> Result<(), i32> {
        self.perform("AXPress")
    }

    fn set_raw(&self, attr: &str, value: &CFType) -> Result<(), i32> {
        let a = cfstr(attr);
        let mut last_err = AXError::Failure;
        for attempt in 0..=2usize {
            let err = unsafe { self.0.set_attribute_value(&a, value) };
            record_ax_error(err);
            if err == AXError::Success {
                return Ok(());
            }
            last_err = err;
            if is_transient_ax_error(err) && attempt < 2 {
                std::thread::sleep(Duration::from_millis(30 * (attempt as u64 + 1)));
                continue;
            }
            break;
        }
        Err(last_err.0)
    }

    pub fn set_num(&self, attr: &str, value: f64) -> Result<(), i32> {
        let num = CFNumber::new_f64(value);
        self.set_raw(attr, num.as_ref())
    }

    pub fn set_str(&self, attr: &str, value: &str) -> Result<(), i32> {
        let v = cfstr(value);
        self.set_raw(attr, v.as_ref())
    }

    pub fn set_bool(&self, attr: &str, value: bool) -> Result<(), i32> {
        let v = CFBoolean::new(value);
        self.set_raw(attr, v.as_ref())
    }

    pub fn set_point(&self, attr: &str, x: f64, y: f64) -> Result<(), i32> {
        let pt = CGPoint::new(x, y);
        let Some(val) =
            (unsafe { AXValue::new(AXValueType::CGPoint, NonNull::from(&pt).cast::<c_void>()) })
        else {
            return Err(AXError::Failure.0);
        };
        self.set_raw(attr, val.as_ref())
    }

    pub fn set_size(&self, attr: &str, w: f64, h: f64) -> Result<(), i32> {
        let sz = CGSize::new(w, h);
        let Some(val) =
            (unsafe { AXValue::new(AXValueType::CGSize, NonNull::from(&sz).cast::<c_void>()) })
        else {
            return Err(AXError::Failure.0);
        };
        self.set_raw(attr, val.as_ref())
    }
}

fn els_from_array(v: &CFType) -> Vec<El> {
    let Some(arr) = v.downcast_ref::<CFArray>() else {
        return vec![];
    };
    let count = arr.count();
    let mut out = Vec::with_capacity(count as usize);
    for i in 0..count {
        let raw = unsafe { arr.value_at_index(i) };
        if raw.is_null() {
            continue;
        }
        let item = unsafe { &*raw.cast::<CFType>() };
        if let Some(ax_el) = item.downcast_ref::<AXUIElement>() {
            out.push(El::from_retained(ax_el.retain()));
        }
    }
    out
}

mod observer;
pub use observer::AppObserver;
