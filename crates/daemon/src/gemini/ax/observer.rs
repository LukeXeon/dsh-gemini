use super::*;

/// Event-driven AXObserver running on a dedicated CFRunLoop thread.
/// Fires `on_event` within milliseconds whenever the target app unhides, activates, or opens a window.
pub struct AppObserver {
    pid: i32,
    stop_flag: Arc<AtomicBool>,
    runloop: Option<usize>, // CFRunLoopRef stored as usize for Send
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

unsafe extern "C" fn ax_observer_cb(
    _observer: AXObserverRef,
    _element: AXUIElementRef,
    notification: core_foundation_sys::string::CFStringRef,
    refcon: *mut c_void,
) {
    if !refcon.is_null() {
        objc2::rc::autoreleasepool(|_| {
            let notif_name = if notification.is_null() {
                String::new()
            } else {
                CFString::wrap_under_get_rule(notification).to_string()
            };
            let ctx = &*(refcon as *const ObserverCtx);
            (ctx.on_event)(&notif_name);
        });
    }
}

impl AppObserver {
    pub fn start(pid: i32, on_event: impl Fn(&str) + Send + Sync + 'static) -> Option<AppObserver> {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = stop_flag.clone();
        let (tx, rx) = std::sync::mpsc::channel::<Option<usize>>();

        let handle = std::thread::Builder::new()
            .name(format!("gemini-ax-observer-{pid}"))
            .spawn(move || unsafe {
                let mut obs: AXObserverRef = ptr::null_mut();
                if AXObserverCreate(pid, ax_observer_cb, &mut obs) != kAXErrorSuccess
                    || obs.is_null()
                {
                    let _ = tx.send(None);
                    return;
                }
                let app_el = AXUIElementCreateApplication(pid);
                let ctx = Box::into_raw(Box::new(ObserverCtx {
                    on_event: Box::new(on_event),
                }));
                for notif in OBSERVER_NOTIFICATIONS {
                    let n = cfstr(notif);
                    let _ = AXObserverAddNotification(
                        obs,
                        app_el,
                        n.as_concrete_TypeRef(),
                        ctx as *mut c_void,
                    );
                }
                let rl = CFRunLoop::get_current();
                let src = AXObserverGetRunLoopSource(obs);
                core_foundation_sys::runloop::CFRunLoopAddSource(
                    rl.as_concrete_TypeRef(),
                    src,
                    kCFRunLoopDefaultMode,
                );
                let rl_ref = rl.as_concrete_TypeRef();
                // Retain once for AppObserver (released in Drop) and keep one for this thread.
                CFRetain(rl_ref as CFTypeRef);
                let _ = tx.send(Some(rl_ref as usize));

                while !stop_clone.load(Ordering::Acquire) {
                    core_foundation_sys::runloop::CFRunLoopRunInMode(
                        kCFRunLoopDefaultMode,
                        0.15,
                        0,
                    );
                }

                for notif in OBSERVER_NOTIFICATIONS {
                    let n = cfstr(notif);
                    let _ = AXObserverRemoveNotification(obs, app_el, n.as_concrete_TypeRef());
                }
                core_foundation_sys::runloop::CFRunLoopRemoveSource(
                    rl.as_concrete_TypeRef(),
                    src,
                    kCFRunLoopDefaultMode,
                );
                CFRelease(app_el as CFTypeRef);
                CFRelease(obs as CFTypeRef);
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
        if let Some(rl) = self.runloop.take() {
            unsafe {
                core_foundation_sys::runloop::CFRunLoopStop(rl as CFRunLoopRef);
                core_foundation_sys::runloop::CFRunLoopWakeUp(rl as CFRunLoopRef);
                CFRelease(rl as CFTypeRef);
            }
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
        assert!(is_transient_ax_error(kAXErrorCannotComplete));
        assert!(!is_transient_ax_error(kAXErrorAttributeUnsupported));
        assert!(!is_transient_ax_error(kAXErrorNoValue));
        assert!(!is_transient_ax_error(kAXErrorSuccess));

        assert!(is_api_disabled_error(kAXErrorAPIDisabled));
        assert!(!is_api_disabled_error(kAXErrorCannotComplete));

        record_ax_error(kAXErrorAPIDisabled);
        assert!(was_api_disabled());
        record_ax_error(kAXErrorSuccess);
        assert!(!was_api_disabled());
    }
}
