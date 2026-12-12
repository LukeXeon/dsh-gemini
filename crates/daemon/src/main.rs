#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod ax_guide;
mod gemini;
mod types;

use std::cell::RefCell;
use std::fs::{self, OpenOptions, TryLockError};
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, Subcommand, ValueEnum};
use deepgemini_xpc::{XpcClient, XpcServer, DEFAULT_MACH_SERVICE_NAME};
use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};
use serde_json::json;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{ActivationPolicy, Manager, RunEvent, State, WindowEvent};
use waterkit_automation::MainThreadMarker;

use crate::api::AppState;
use crate::gemini::virtual_display::{VirtualDisplayHandle, VirtualDisplayOwner};
use crate::gemini::worker::GeminiHandle;
use crate::types::{DriverPhase, RegisterMcpResponse, SelfTestItem};

thread_local! {
    /// Virtual display owner pinned strictly to the macOS main thread.
    static VIRTUAL_DISPLAY_OWNER: RefCell<Option<VirtualDisplayOwner>> = const { RefCell::new(None) };
}

struct ManagedState {
    app_state: Arc<AppState>,
    xpc_service: String,
}

fn xpc_service_name() -> String {
    std::env::var("DEEPGEMINI_XPC_SERVICE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_MACH_SERVICE_NAME.to_string())
}

#[derive(Parser)]
#[command(name = "deepgemini-daemon ctl", no_binary_name = true)]
struct CtlCli {
    #[command(subcommand)]
    command: Option<CtlCommand>,
}

#[derive(Subcommand)]
enum CtlCommand {
    Health,
    RepairMcp,
    Panel,
    Restart,
    Window {
        #[arg(value_enum, default_value_t = WindowAction::Status)]
        action: WindowAction,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum WindowAction {
    Show,
    Hide,
    Status,
    Toggle,
}

fn run_ctl_cli(args: &[String]) -> i32 {
    let parsed = match CtlCli::try_parse_from(args) {
        Ok(cli) => cli,
        Err(e) => {
            let _ = e.print();
            return i32::from(!matches!(
                e.kind(),
                clap::error::ErrorKind::DisplayHelp | clap::error::ErrorKind::DisplayVersion
            ));
        }
    };
    let service = xpc_service_name();
    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("failed to create tokio runtime: {e}");
            return 1;
        }
    };

    rt.block_on(async move {
        let client = match XpcClient::connect_mach_service(&service) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("XPC connect failed: {e}");
                return 1;
            }
        };
        let timeout = Some(Duration::from_secs(6));
        let cmd = parsed.command.unwrap_or(CtlCommand::Health);

        let res: Result<Vec<u8>, String> = match cmd {
            CtlCommand::RepairMcp => client
                .request("mcp_repair", b"{}", timeout)
                .await
                .map_err(|e| e.to_string()),
            CtlCommand::Health => client
                .request("health", b"{}", timeout)
                .await
                .map_err(|e| e.to_string()),
            CtlCommand::Panel => client
                .request("panel_show", b"{}", timeout)
                .await
                .map_err(|e| e.to_string()),
            CtlCommand::Restart => client
                .request("restart_gemini", b"{}", timeout)
                .await
                .map_err(|e| e.to_string()),
            CtlCommand::Window { action } => match action {
                WindowAction::Show => client
                    .request("window_set", br#"{"show":true}"#, timeout)
                    .await
                    .map_err(|e| e.to_string()),
                WindowAction::Hide => client
                    .request("window_set", br#"{"show":false}"#, timeout)
                    .await
                    .map_err(|e| e.to_string()),
                WindowAction::Status => client
                    .request("health", b"{}", timeout)
                    .await
                    .map_err(|e| e.to_string()),
                WindowAction::Toggle => match client.request("health", b"{}", timeout).await {
                    Ok(bytes) => {
                        let shown = serde_json::from_slice::<serde_json::Value>(&bytes)
                            .ok()
                            .and_then(|v| v.get("showWindow").and_then(|b| b.as_bool()))
                            .unwrap_or(false);
                        let body = if shown {
                            br#"{"show":false}"#.as_slice()
                        } else {
                            br#"{"show":true}"#.as_slice()
                        };
                        client
                            .request("window_set", body, timeout)
                            .await
                            .map_err(|e| e.to_string())
                    }
                    Err(e) => Err(e.to_string()),
                },
            },
        };

        match res {
            Ok(bytes) => {
                println!("{}", String::from_utf8_lossy(&bytes));
                0
            }
            Err(e) => {
                eprintln!("{e}");
                1
            }
        }
    })
}

/// Acquire a non-blocking exclusive file lock on `~/.deepgemini/daemon.lock` so concurrent
/// auto-starts from DSH never spawn duplicate daemon processes.
fn acquire_instance_lock() -> anyhow::Result<Option<std::fs::File>> {
    let dir = types::data_dir();
    fs::create_dir_all(&dir)?;
    let lock_path = dir.join("daemon.lock");
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(err)) => Err(err.into()),
    }
}

/// Configure the menu-bar control panel so it floats over full-screen Spaces without kicking
/// the user back to Desktop and applies a subtle SkyLight compositor blur radius.
fn configure_control_panel_window(win: &tauri::WebviewWindow) {
    if let Ok(raw) = win.ns_window() {
        let ptr = raw as *const NSWindow;
        if !ptr.is_null() {
            let ns_win = unsafe { &*ptr };
            ns_win.setCollectionBehavior(
                NSWindowCollectionBehavior::CanJoinAllSpaces
                    | NSWindowCollectionBehavior::FullScreenAuxiliary,
            );
            let wid = ns_win.windowNumber();
            if wid > 0 {
                gemini::app::set_own_panel_window_id(wid as u32);
                let _ = gemini::skylight::set_window_background_blur_radius(wid as u32, 24);
            }
        }
    }
}

fn show_control_panel(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        gemini::app::set_own_panel_visible(true);
        let _ = win.unminimize();
        let _ = win.show();
        configure_control_panel_window(&win);
        let _ = win.set_focus();
        gemini::app::record_own_panel_focused();
    }
}

#[tauri::command]
fn get_dashboard(state: State<'_, ManagedState>) -> serde_json::Value {
    let status = state.app_state.status.lock().clone();
    let telemetry = state.app_state.telemetry.lock().clone();
    json!({
        "status": status,
        "telemetry": telemetry,
        "xpcService": state.xpc_service,
    })
}

#[tauri::command]
async fn set_window(state: State<'_, ManagedState>, show: bool) -> Result<(), String> {
    state.app_state.set_window_visibility(show).await;
    Ok(())
}

#[tauri::command]
fn restart_gemini(state: State<'_, ManagedState>) {
    state.app_state.gemini.restart();
}

#[tauri::command]
async fn refresh_models(state: State<'_, ManagedState>) -> Result<Vec<String>, String> {
    state.app_state.gemini.refresh_models().await
}

#[tauri::command]
async fn select_model(state: State<'_, ManagedState>, model: String) -> Result<String, String> {
    state.app_state.gemini.select_model(&model).await
}

#[tauri::command]
async fn run_selftest(state: State<'_, ManagedState>) -> Result<Vec<SelfTestItem>, String> {
    Ok(state.app_state.gemini.selftest().await)
}

#[tauri::command]
async fn open_accessibility() -> Result<(), String> {
    ax_guide::open_system_settings_accessibility()?;
    ax_guide::show_async();
    Ok(())
}

#[tauri::command]
async fn list_chats(state: State<'_, ManagedState>) -> Result<serde_json::Value, String> {
    let chats = state.app_state.gemini.list_chats().await?;
    serde_json::to_value(chats).map_err(|e| e.to_string())
}

#[tauri::command]
async fn stop_chat(state: State<'_, ManagedState>, chat_id: String) -> Result<Vec<i64>, String> {
    state.app_state.stop_chat_by_id(&chat_id).await
}

#[tauri::command]
async fn press_card(
    state: State<'_, ManagedState>,
    chat_id: String,
    card_key: String,
    button_id: String,
) -> Result<(), String> {
    state
        .app_state
        .gemini
        .press_card(&chat_id, &card_key, &button_id, None)
        .await
}

#[tauri::command]
async fn delete_chat(state: State<'_, ManagedState>, chat_id: String) -> Result<(), String> {
    state.app_state.delete_chat_by_id(&chat_id).await
}

#[tauri::command]
async fn cleanup_chats(state: State<'_, ManagedState>) -> Result<usize, String> {
    state.app_state.cleanup_dsh_chats().await
}

#[tauri::command]
fn reset_token_usage(state: State<'_, ManagedState>) -> u64 {
    state.app_state.reset_token_usage()
}

#[tauri::command]
async fn repair_mcp_config(state: State<'_, ManagedState>) -> Result<RegisterMcpResponse, String> {
    state.app_state.repair_mcp_registration()
}

fn main() {
    let cli_args: Vec<String> = std::env::args().collect();
    if cli_args.get(1).map(String::as_str) == Some("ctl") {
        let code = run_ctl_cli(&cli_args[2..]);
        std::process::exit(code);
    }

    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    let background_launch = cli_args.iter().any(|a| a == "--background")
        || std::env::var("DEEPGEMINI_BACKGROUND")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);

    let instance_lock = match acquire_instance_lock() {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            if !background_launch {
                let _ = run_ctl_cli(&["panel".to_string()]);
            }
            log::info!("another deepgemini-daemon instance is already running; exiting cleanly");
            return;
        }
        Err(e) => {
            log::error!("failed to acquire daemon lock: {e}");
            return;
        }
    };

    let xpc_service = xpc_service_name();
    let keep_hidden = std::env::var("DEEPGEMINI_KEEP_HIDDEN")
        .map(|v| v != "0" && v.to_lowercase() != "false")
        .unwrap_or(true);
    let use_virtual_display = std::env::var("DEEPGEMINI_VIRTUAL_DISPLAY")
        .map(|v| v != "0" && v.to_lowercase() != "false")
        .unwrap_or(true);

    // CoreGraphics virtual displays require the macOS main thread + CFRunLoop.
    // Creating VirtualDisplayOwner right here on the main thread before Tauri takes over the
    // NSApplication run loop guarantees topology callbacks and clean teardown on exit.
    let mtm =
        MainThreadMarker::new().expect("deepgemini-daemon must start on the macOS main thread");
    gemini::power::disable_app_nap();
    gemini::app::set_background_guard_active(keep_hidden);
    gemini::app::install_workspace_focus_tracker();
    let vdisp_owner = if keep_hidden && use_virtual_display {
        match VirtualDisplayOwner::create(mtm) {
            Ok(owner) => Some(owner),
            Err(e) => {
                log::warn!("virtual display unavailable ({e}); parking the window offscreen");
                None
            }
        }
    } else {
        None
    };
    let vdisp_handle = vdisp_owner
        .as_ref()
        .map(VirtualDisplayOwner::handle)
        .unwrap_or_else(VirtualDisplayHandle::inactive);

    VIRTUAL_DISPLAY_OWNER.with(|slot| {
        *slot.borrow_mut() = vdisp_owner;
    });

    let (gemini, mut events) = GeminiHandle::spawn(false, keep_hidden, vdisp_handle);
    let app_state =
        AppState::with_token_usage_path(gemini.clone(), Some(types::token_usage_path()));
    let server_state = app_state.clone();
    let server_xpc_service = xpc_service.clone();
    let shutdown_gemini = gemini.clone();

    let app = tauri::Builder::default()
        // tao activates the app on launch by default; a background launch must not take focus.
        .activate_ignoring_other_apps(!background_launch)
        .manage(ManagedState {
            app_state: app_state.clone(),
            xpc_service,
        })
        .invoke_handler(tauri::generate_handler![
            get_dashboard,
            set_window,
            restart_gemini,
            refresh_models,
            select_model,
            run_selftest,
            open_accessibility,
            list_chats,
            stop_chat,
            press_card,
            delete_chat,
            cleanup_chats,
            reset_token_usage,
            repair_mcp_config,
        ])
        .setup(move |app| {
            // Run as a clean macOS menu-bar accessory app (no Dock clutter); users can open
            // the control panel anytime from the menu bar tray icon or by opening the .app.
            app.set_activation_policy(ActivationPolicy::Accessory);

            let app_handle = app.handle().clone();
            ax_guide::register_app_handle(app_handle.clone());
            let panel_handle = app_handle.clone();
            server_state.set_show_panel_callback(Arc::new(move || {
                let h = panel_handle.clone();
                let _ = panel_handle.run_on_main_thread(move || {
                    show_control_panel(&h);
                });
            }));
            let pump_state = server_state.clone();

            // Start the native macOS XPC MachService listener + driver event pump on a background Tokio runtime.
            std::thread::Builder::new()
                .name("deepgemini-xpc".into())
                .spawn(move || {
                    let rt = match tokio::runtime::Builder::new_multi_thread()
                        .enable_all()
                        .build()
                    {
                        Ok(rt) => rt,
                        Err(e) => {
                            log::error!("failed to build tokio runtime: {e}");
                            app_handle.exit(1);
                            return;
                        }
                    };
                    rt.block_on(async move {
                        let sig_handle = app_handle.clone();
                        tokio::spawn(async move {
                            use tokio::signal::unix::{signal, SignalKind};
                            let mut sigterm = signal(SignalKind::terminate()).ok();
                            let mut sigint = signal(SignalKind::interrupt()).ok();
                            tokio::select! {
                                _ = async {
                                    match sigterm.as_mut() {
                                        Some(s) => { s.recv().await; }
                                        None => std::future::pending::<()>().await,
                                    }
                                } => {}
                                _ = async {
                                    match sigint.as_mut() {
                                        Some(s) => { s.recv().await; }
                                        None => std::future::pending::<()>().await,
                                    }
                                } => {}
                            }
                            log::info!("received termination signal; triggering graceful Tauri exit");
                            sig_handle.exit(0);
                        });

                        let ev_state = pump_state.clone();
                        let ev_handle = app_handle.clone();
                        tokio::spawn(async move {
                            let mut last_blocking = false;
                            while let Some(ev) = events.recv().await {
                                if let crate::gemini::worker::Event::Status(ref st) = ev {
                                    let st = st.as_ref();
                                    gemini::power::set_active_sessions(st.scheduler.active_sessions);
                                    let is_blocking = matches!(
                                        st.phase,
                                        DriverPhase::NeedsAccessibility
                                            | DriverPhase::NeedsLogin
                                            | DriverPhase::GeminiMissing
                                    );
                                    if is_blocking && !last_blocking {
                                        let h = ev_handle.clone();
                                        let _ = ev_handle.run_on_main_thread(move || {
                                            show_control_panel(&h);
                                        });
                                    }
                                    if st.ax_trusted {
                                        ax_guide::close_async();
                                    }
                                    last_blocking = is_blocking;
                                }
                                ev_state.on_driver_event(ev);
                            }
                        });

                        let disconnect_hook = api::xpc_disconnect_hook(pump_state.clone());
                        let handler = api::xpc_handler(pump_state);
                        match XpcServer::bind_mach_service_with_disconnect(
                            &server_xpc_service,
                            tokio::runtime::Handle::current(),
                            handler,
                            Some(disconnect_hook),
                        ) {
                            Ok(_server) => {
                                log::info!(
                                    "deepgemini-daemon listening on macOS XPC MachService: {server_xpc_service}"
                                );
                                std::future::pending::<()>().await;
                            }
                            Err(e) => {
                                log::error!(
                                    "failed to bind XPC MachService {server_xpc_service}: {e}"
                                );
                                app_handle.exit(1);
                            }
                        }
                    });
                })
                .expect("spawn xpc thread");

            // Build macOS menu bar tray icon and menu.
            let show_panel_item = MenuItem::with_id(app, "show_panel", "打开控制面板", true, None::<&str>)?;
            let show_gemini_item = MenuItem::with_id(app, "show_gemini", "显示 Gemini 窗口", true, None::<&str>)?;
            let hide_gemini_item = MenuItem::with_id(app, "hide_gemini", "隐藏 Gemini 到后台", true, None::<&str>)?;
            let restart_item = MenuItem::with_id(app, "restart_gemini", "重启 Gemini", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 DeepGemini", true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[
                    &show_panel_item,
                    &sep,
                    &show_gemini_item,
                    &hide_gemini_item,
                    &restart_item,
                    &PredefinedMenuItem::separator(app)?,
                    &quit_item,
                ],
            )?;

            let tray_icon = Image::from_bytes(include_bytes!("../icons/tray.png"))?;
            let tray_state = app_state.clone();
            let _tray = TrayIconBuilder::with_id("deepgemini-tray")
                .icon_templated(tray_icon)
                .tooltip("DeepGemini")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "show_panel" => show_control_panel(app),
                    "show_gemini" => tray_state.set_window_visibility_async(true),
                    "hide_gemini" => tray_state.set_window_visibility_async(false),
                    "restart_gemini" => tray_state.gemini.restart(),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_control_panel(tray.app_handle());
                    }
                })
                .build(app)?;

            if let Some(win) = app.get_webview_window("main") {
                configure_control_panel_window(&win);
            }
            if !background_launch {
                show_control_panel(app.handle());
            }

            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Closing the control panel hides it instead of terminating the daemon.
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                gemini::app::set_own_panel_visible(false);
                let _ = window.hide();
            }
            WindowEvent::Focused(true) => {
                gemini::app::record_own_panel_focused();
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("failed to build DeepGemini Tauri application");

    app.run(move |app_handle, event| match event {
        RunEvent::Reopen { .. } => {
            show_control_panel(app_handle);
        }
        RunEvent::Exit => {
            log::info!("shutting down DeepGemini daemon...");
            gemini::power::release_all();
            shutdown_gemini.shutdown(false);
            VIRTUAL_DISPLAY_OWNER.with(|slot| {
                drop(slot.borrow_mut().take());
            });
            let _ = &instance_lock;
        }
        _ => {}
    });
}
