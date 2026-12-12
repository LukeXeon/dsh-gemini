//! macOS power & scheduler hygiene for background daemon stability:
//! 1. Disables App Nap process-wide via `NSProcessInfo.beginActivityWithOptions:reason:` so
//!    macOS never throttles background timers or HTTP/SSE streaming.
//! 2. Holds an IOKit `PreventUserIdleSystemSleep` assertion strictly while active DSH sessions
//!    are running, releasing it automatically the moment all sessions go idle.

use std::sync::atomic::{AtomicBool, Ordering};

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_core_foundation::CFString;
use objc2_foundation::{NSActivityOptions, NSObjectProtocol, NSProcessInfo, NSString};
use objc2_io_kit::{
    kIOPMAssertionLevelOn, IOPMAssertionCreateWithName, IOPMAssertionID, IOPMAssertionRelease,
};
use parking_lot::Mutex;

struct SendActivity(Retained<ProtocolObject<dyn NSObjectProtocol>>);
unsafe impl Send for SendActivity {}

static APP_NAP_TOKEN: Mutex<Option<SendActivity>> = Mutex::new(None);
static APP_NAP_DISABLED: AtomicBool = AtomicBool::new(false);
static SLEEP_ASSERTION_ID: Mutex<Option<IOPMAssertionID>> = Mutex::new(None);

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
    objc2::rc::autoreleasepool(|_| {
        let info = NSProcessInfo::processInfo();
        let reason = NSString::from_str("DeepGemini daemon background MCP & AX bridge");
        let token = info.beginActivityWithOptions_reason(
            NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
            &reason,
        );
        *guard = Some(SendActivity(token));
        APP_NAP_DISABLED.store(true, Ordering::Release);
        log::debug!("disabled macOS App Nap via NSProcessInfo activity token");
        true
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
        let ty = CFString::from_static_str("PreventUserIdleSystemSleep");
        let name = CFString::from_static_str("DeepGemini active session");
        let mut id: IOPMAssertionID = 0;
        let rc = unsafe {
            IOPMAssertionCreateWithName(Some(&ty), kIOPMAssertionLevelOn, Some(&name), &mut id)
        };
        if rc == 0 {
            *slot = Some(id);
            log::debug!("acquired IOKit PreventUserIdleSystemSleep assertion (id={id})");
        } else {
            log::warn!("IOPMAssertionCreateWithName failed (rc={rc})");
        }
    } else if let Some(id) = slot.take() {
        let rc = IOPMAssertionRelease(id);
        log::debug!("released IOKit PreventUserIdleSystemSleep assertion (id={id}, rc={rc})");
    }
}

/// Release all held power assertions and App Nap activity tokens cleanly on daemon exit.
pub fn release_all() {
    set_active_sessions(0);
    if let Some(SendActivity(tok)) = APP_NAP_TOKEN.lock().take() {
        APP_NAP_DISABLED.store(false, Ordering::Release);
        let info = NSProcessInfo::processInfo();
        unsafe { info.endActivity(&tok) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn iokit_sleep_assertion_acquires_and_releases_cleanly() {
        let _guard = TEST_LOCK.lock();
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
        let _guard = TEST_LOCK.lock();
        assert!(disable_app_nap());
        assert!(APP_NAP_DISABLED.load(Ordering::Acquire));
        release_all();
        assert!(!APP_NAP_DISABLED.load(Ordering::Acquire));
    }
}
