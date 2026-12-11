use super::*;

use objc2_application_services::AXObserver;
use objc2_core_foundation::{kCFRunLoopDefaultMode, CFRunLoop};

struct SendRunLoop(CFRetained<CFRunLoop>);
unsafe impl Send for SendRunLoop {}

/// Event-driven AXObserver running on a dedicated CFRunLoop thread.
/// Fires `on_event` within milliseconds whenever the target app unhides, activates, or opens a window.
pub struct AppObserver {
    pid: i32,
    stop_flag: Arc<AtomicBool>,
    runloop: Option<SendRunLoop>,
    handle: Option<std::thread::JoinHandle<()>>,
}

const OBSERVER_NOTIFICATIONS: &[&str] = &[
    "AXApplicationShown",
    "AXApplicationActivated",
    "AXWindowCreated",
    "AXFocusedWindowChanged",
    "AXMainWindowChanged",
    "AXWindowMoved",
    "AXWindowResized",
    "AXWindowDeminiaturized",
];

struct ObserverCtx {
    on_event: Box<dyn Fn(&str) + Send + Sync>,
}

unsafe extern "C-unwind" fn ax_observer_cb(
    _observer: NonNull<AXObserver>,
    _element: NonNull<AXUIElement>,
    notification: NonNull<CFString>,
    refcon: *mut c_void,
) {
    if let Err(payload) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if !refcon.is_null() {
            objc2::rc::autoreleasepool(|_| {
                let notif_name = notification.as_ref().to_string();
                let ctx = &*(refcon as *const ObserverCtx);
                (ctx.on_event)(&notif_name);
            });
        }
    })) {
        log::error!("panic caught in ax_observer_cb: {payload:?}");
    }
}

impl AppObserver {
    pub fn start(pid: i32, on_event: impl Fn(&str) + Send + Sync + 'static) -> Option<AppObserver> {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = stop_flag.clone();
        let (tx, rx) = std::sync::mpsc::channel::<Option<SendRunLoop>>();

        let handle = std::thread::Builder::new()
            .name(format!("gemini-ax-observer-{pid}"))
            .spawn(move || unsafe {
                let mut obs_ptr: *mut AXObserver = ptr::null_mut();
                if AXObserver::create(pid, Some(ax_observer_cb), NonNull::from(&mut obs_ptr))
                    != AXError::Success
                {
                    let _ = tx.send(None);
                    return;
                }
                let Some(obs_nn) = NonNull::new(obs_ptr) else {
                    let _ = tx.send(None);
                    return;
                };
                let obs = CFRetained::from_raw(obs_nn);
                let app_el = AXUIElement::new_application(pid);
                let ctx = Box::into_raw(Box::new(ObserverCtx {
                    on_event: Box::new(on_event),
                }));
                for notif in OBSERVER_NOTIFICATIONS {
                    let n = cfstr(notif);
                    let _ = obs.add_notification(&app_el, &n, ctx as *mut c_void);
                }
                let Some(rl) = CFRunLoop::current() else {
                    let _ = tx.send(None);
                    drop(Box::from_raw(ctx));
                    return;
                };
                let src = obs.run_loop_source();
                rl.add_source(Some(&src), kCFRunLoopDefaultMode);
                let _ = tx.send(Some(SendRunLoop(rl.clone())));

                while !stop_clone.load(Ordering::Acquire) {
                    CFRunLoop::run_in_mode(kCFRunLoopDefaultMode, 0.15, false);
                }

                for notif in OBSERVER_NOTIFICATIONS {
                    let n = cfstr(notif);
                    let _ = obs.remove_notification(&app_el, &n);
                }
                rl.remove_source(Some(&src), kCFRunLoopDefaultMode);
                drop(obs);
                drop(app_el);
                drop(Box::from_raw(ctx));
            })
            .ok()?;

        let Some(runloop) = rx.recv().ok().flatten() else {
            let _ = handle.join();
            return None;
        };
        Some(AppObserver {
            pid,
            stop_flag,
            runloop: Some(runloop),
            handle: Some(handle),
        })
    }

    pub fn pid(&self) -> i32 {
        self.pid
    }
}

impl Drop for AppObserver {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        if let Some(SendRunLoop(rl)) = self.runloop.take() {
            rl.stop();
            rl.wake_up();
        }
        if let Some(handle) = self.handle.take() {
            if handle.thread().id() != std::thread::current().id() {
                let _ = handle.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_transient_and_api_disabled_ax_errors() {
        assert!(is_transient_ax_error(AXError::CannotComplete));
        assert!(!is_transient_ax_error(AXError::AttributeUnsupported));
        assert!(!is_transient_ax_error(AXError::NoValue));
        assert!(!is_transient_ax_error(AXError::Success));

        assert!(is_api_disabled_error(AXError::APIDisabled));
        assert!(!is_api_disabled_error(AXError::CannotComplete));

        record_ax_error(AXError::APIDisabled);
        assert!(was_api_disabled());
        record_ax_error(AXError::Success);
        assert!(!was_api_disabled());
    }
}
