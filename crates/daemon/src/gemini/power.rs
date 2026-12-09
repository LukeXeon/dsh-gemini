//! macOS power & scheduler hygiene for background daemon stability:
//! 1. Disables App Nap process-wide via `NSProcessInfo.beginActivityWithOptions:reason:` so
//!    macOS never throttles background timers or HTTP/SSE streaming.
//! 2. Holds an IOKit `PreventUserIdleSystemSleep` assertion strictly while active DSH sessions
//!    are running, releasing it automatically the moment all sessions go idle.

use std::sync::atomic::{AtomicBool, Ordering};

use core_foundation::base::TCFType;
use core_foundation::string::CFString;
use core_foundation_sys::string::CFStringRef;
use objc2::msg_send;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject};
use objc2_foundation::NSString;
use parking_lot::Mutex;

const K_IOPM_ASSERTION_LEVEL_ON: u32 = 255;
/// `NSActivityUserInitiatedAllowingIdleSystemSleep` — prevents App Nap and timer coalescing
/// while still permitting idle system sleep when no IOKit assertion is held.
const NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP: u64 = 0x00FF_FFFF;

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOPMAssertionCreateWithName(
        assertion_type: CFStringRef,
        assertion_level: u32,
        assertion_name: CFStringRef,
        assertion_id: *mut u32,
    ) -> i32;
    fn IOPMAssertionRelease(assertion_id: u32) -> i32;
}

struct SendObject(*mut AnyObject);
unsafe impl Send for SendObject {}

static APP_NAP_TOKEN: Mutex<Option<SendObject>> = Mutex::new(None);
static APP_NAP_DISABLED: AtomicBool = AtomicBool::new(false);
static SLEEP_ASSERTION_ID: Mutex<Option<u32>> = Mutex::new(None);

/// Disable macOS App Nap for this daemon process (idempotent).
pub fn disable_app_nap() -> bool {
    if APP_NAP_DISABLED.load(Ordering::Acquire) {
        return true;
    }
    let mut guard = APP_NAP_TOKEN.lock();
    if guard.is_some() {
        APP_NAP_DISABLED.store(true, Ordering::Release);
        return true;
    }
    let Some(cls) = AnyClass::get(c"NSProcessInfo") else {
        return false;
    };
    objc2::rc::autoreleasepool(|_| unsafe {
        let info: Option<Retained<AnyObject>> = msg_send![cls, processInfo];
        let Some(info) = info else {
            return false;
        };
        let reason = NSString::from_str("DSH Gemini daemon background MCP & AX bridge");
        let token: Option<Retained<AnyObject>> = msg_send![
            &*info,
            beginActivityWithOptions: NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP,
            reason: &*reason
        ];
        if let Some(tok) = token {
            let raw = Retained::into_raw(tok);
            *guard = Some(SendObject(raw));
            APP_NAP_DISABLED.store(true, Ordering::Release);
            log::debug!("disabled macOS App Nap via NSProcessInfo activity token");
            return true;
        }
        false
    })
}

/// Update the active DSH session count. Automatically acquires an IOKit
/// `PreventUserIdleSystemSleep` assertion when `count > 0` (allowing display sleep while keeping
/// the system awake for long-running agent turns) and releases it immediately when `count == 0`.
pub fn set_active_sessions(count: usize) {
    let mut slot = SLEEP_ASSERTION_ID.lock();
    if count > 0 {
        if slot.is_some() {
            return;
        }
        let ty = CFString::from_static_string("PreventUserIdleSystemSleep");
        let name = CFString::from_static_string("DSH Gemini active session");
        let mut id: u32 = 0;
        let rc = unsafe {
            IOPMAssertionCreateWithName(
                ty.as_concrete_TypeRef(),
                K_IOPM_ASSERTION_LEVEL_ON,
                name.as_concrete_TypeRef(),
                &mut id,
            )
        };
        if rc == 0 {
            *slot = Some(id);
            log::debug!("acquired IOKit PreventUserIdleSystemSleep assertion (id={id})");
        } else {
            log::warn!("IOPMAssertionCreateWithName failed (rc={rc})");
        }
    } else if let Some(id) = slot.take() {
        let rc = unsafe { IOPMAssertionRelease(id) };
        log::debug!("released IOKit PreventUserIdleSystemSleep assertion (id={id}, rc={rc})");
    }
}

/// Release all held power assertions and App Nap activity tokens cleanly on daemon exit.
pub fn release_all() {
    set_active_sessions(0);
    if let Some(SendObject(raw)) = APP_NAP_TOKEN.lock().take() {
        APP_NAP_DISABLED.store(false, Ordering::Release);
        if let Some(cls) = AnyClass::get(c"NSProcessInfo") {
            unsafe {
                let info: Option<Retained<AnyObject>> = msg_send![cls, processInfo];
                let tok = Retained::from_raw(raw);
                if let (Some(info), Some(tok)) = (info, tok) {
                    let _: () = msg_send![&*info, endActivity: &*tok];
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iokit_sleep_assertion_acquires_and_releases_cleanly() {
        set_active_sessions(0);
        assert!(SLEEP_ASSERTION_ID.lock().is_none());

        set_active_sessions(2);
        let first_id = *SLEEP_ASSERTION_ID.lock();
        assert!(first_id.is_some());

        // Staying active reuses the existing assertion without leaking a new one.
        set_active_sessions(3);
        assert_eq!(*SLEEP_ASSERTION_ID.lock(), first_id);

        // Returning to 0 active sessions releases the assertion immediately.
        set_active_sessions(0);
        assert!(SLEEP_ASSERTION_ID.lock().is_none());
    }

    #[test]
    fn app_nap_token_toggles_cleanly() {
        assert!(disable_app_nap());
        assert!(APP_NAP_DISABLED.load(Ordering::Acquire));
        release_all();
        assert!(!APP_NAP_DISABLED.load(Ordering::Acquire));
    }
}
