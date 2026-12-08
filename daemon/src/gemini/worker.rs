//! The driver thread: owns all AX access, runs Gemini's lifecycle and watches active chats.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tokio::sync::{mpsc as tmpsc, oneshot};

use super::app;
use super::ax;
use super::driver::{wait_for, Driver};
use super::ui::{AssistantRow, Badge, Row, SidebarEntry};
use super::virtual_display::VirtualDisplayHandle;
use crate::types::{DriverPhase, GeminiStatus, QuotaState, SelfTestItem};

pub enum Cmd {
    SendTurn {
        turn_id: i64,
        chat_id: Option<String>,
        text: String,
        images: Vec<PathBuf>,
        model: Option<String>,
        reply: oneshot::Sender<Result<String, String>>,
    },
    Watch { chat_id: String, turn_id: i64, expect: String },
    Unwatch { chat_id: String },
    Stop { chat_id: String, reply: oneshot::Sender<Result<(), String>> },
    PressCard { chat_id: String, card_key: String, button_id: String, reply: oneshot::Sender<Result<(), String>> },
    ShowWindow(bool),
    Restart,
    RefreshModels(oneshot::Sender<Result<Vec<String>, String>>),
    ListChats(oneshot::Sender<Result<Vec<SidebarEntry>, String>>),
    ReadChat { chat_id: String, reply: oneshot::Sender<Result<Vec<Row>, String>> },
    DeleteChat { chat_id: String, reply: oneshot::Sender<Result<(), String>> },
    SelfTest(oneshot::Sender<Vec<SelfTestItem>>),
    SetKeepHidden(bool),
    Shutdown { quit_gemini: bool, done: mpsc::Sender<()> },
}

#[derive(Debug, Clone)]
pub enum Event {
    Status(GeminiStatus),
    Observation {
        chat_id: String,
        turn_id: i64,
        running: bool,
        user_seen: bool,
        row: Option<AssistantRow>,
    },
    Sidebar { chat_id: String, title: String, badge: Option<Badge> },
    DriverReset { reason: String },
}

struct Watch {
    turn_id: i64,
    expect: String,
    since: Instant,
    last_hash: u64,
    last_emit: Instant,
    /// Key of the confirmation card already reported for this chat, if any.
    card_seen: Option<String>,
}

impl Watch {
    fn new(turn_id: i64, expect: String) -> Watch {
        Watch { turn_id, expect, since: Instant::now(), last_hash: 0, last_emit: Instant::now(), card_seen: None }
    }
}

pub struct Worker {
    d: Driver,
    rx: mpsc::Receiver<Cmd>,
    tx: tmpsc::UnboundedSender<Event>,
    status: GeminiStatus,
    ready: bool,
    restart_needed: bool,
    keep_hidden: bool,
    vdisp: VirtualDisplayHandle,
    hide_guard: Arc<AtomicBool>,
    saved_window_pos: Arc<Mutex<Option<(f64, f64)>>>,
    observer: Option<ax::AppObserver>,
    prompted_trust: bool,
    models_loaded: bool,
    watches: HashMap<String, Watch>,
    last_status_refresh: Instant,
    last_launch_attempt: Option<Instant>,
    last_sidebar: HashMap<String, (String, Option<Badge>)>,
    last_error_at: Option<Instant>,
}

fn norm(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn hash_obs(running: bool, user_seen: bool, row: &Option<AssistantRow>) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    running.hash(&mut h);
    user_seen.hash(&mut h);
    if let Some(r) = row {
        r.summary.hash(&mut h);
        r.heading.hash(&mut h);
        r.steps.hash(&mut h);
        r.markdown.hash(&mut h);
        r.finished.hash(&mut h);
        r.waiting_input.hash(&mut h);
        r.stopped.hash(&mut h);
        r.card.as_ref().map(|c| c.key()).hash(&mut h);
    }
    h.finish()
}

#[derive(Clone)]
pub struct GeminiHandle {
    tx: mpsc::Sender<Cmd>,
}

fn closed<T>() -> Result<T, String> {
    Err("Gemini 驱动线程已退出".into())
}

impl GeminiHandle {
    pub fn spawn(
        restart_needed: bool,
        keep_hidden: bool,
        vdisp: VirtualDisplayHandle,
    ) -> (GeminiHandle, tmpsc::UnboundedReceiver<Event>) {
        let (tx, rx) = mpsc::channel();
        let (etx, erx) = tmpsc::unbounded_channel();
        std::thread::Builder::new()
            .name("gemini-driver".into())
            .spawn(move || {
                let status = GeminiStatus {
                    keep_hidden,
                    virtual_display: vdisp.is_active(),
                    ..Default::default()
                };
                let w = Worker {
                    d: Driver::new(),
                    rx,
                    tx: etx,
                    status,
                    ready: false,
                    restart_needed,
                    keep_hidden,
                    vdisp,
                    hide_guard: Arc::new(AtomicBool::new(keep_hidden)),
                    saved_window_pos: Arc::new(Mutex::new(None)),
                    observer: None,
                    prompted_trust: false,
                    models_loaded: false,
                    watches: HashMap::new(),
                    last_status_refresh: Instant::now() - Duration::from_secs(60),
                    last_launch_attempt: None,
                    last_sidebar: HashMap::new(),
                    last_error_at: None,
                };
                w.run();
            })
            .expect("spawn driver thread");
        (GeminiHandle { tx }, erx)
    }

    fn send(&self, c: Cmd) -> bool {
        self.tx.send(c).is_ok()
    }

    pub async fn send_turn(
        &self,
        turn_id: i64,
        chat_id: Option<String>,
        text: String,
        images: Vec<PathBuf>,
        model: Option<String>,
    ) -> Result<String, String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::SendTurn { turn_id, chat_id, text, images, model, reply }) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub fn watch(&self, chat_id: &str, turn_id: i64, expect: &str) {
        self.send(Cmd::Watch { chat_id: chat_id.into(), turn_id, expect: expect.into() });
    }

    pub fn unwatch(&self, chat_id: &str) {
        self.send(Cmd::Unwatch { chat_id: chat_id.into() });
    }

    pub async fn stop(&self, chat_id: &str) -> Result<(), String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::Stop { chat_id: chat_id.into(), reply }) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn press_card(&self, chat_id: &str, card_key: &str, button_id: &str) -> Result<(), String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::PressCard { chat_id: chat_id.into(), card_key: card_key.into(), button_id: button_id.into(), reply }) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub fn show_window(&self, show: bool) {
        self.send(Cmd::ShowWindow(show));
    }

    pub fn restart(&self) {
        self.send(Cmd::Restart);
    }

    pub fn set_keep_hidden(&self, v: bool) {
        self.send(Cmd::SetKeepHidden(v));
    }

    pub async fn refresh_models(&self) -> Result<Vec<String>, String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::RefreshModels(reply)) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn list_chats(&self) -> Result<Vec<SidebarEntry>, String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::ListChats(reply)) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn read_chat(&self, chat_id: &str) -> Result<Vec<Row>, String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::ReadChat { chat_id: chat_id.into(), reply }) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn delete_chat(&self, chat_id: &str) -> Result<(), String> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::DeleteChat { chat_id: chat_id.into(), reply }) {
            return closed();
        }
        rx.await.unwrap_or_else(|_| closed())
    }

    pub async fn selftest(&self) -> Vec<SelfTestItem> {
        let (reply, rx) = oneshot::channel();
        if !self.send(Cmd::SelfTest(reply)) {
            return vec![];
        }
        rx.await.unwrap_or_default()
    }

    /// Blocking: used from the app's exit handler.
    pub fn shutdown(&self, quit_gemini: bool) {
        let (done, wait) = mpsc::channel();
        if self.send(Cmd::Shutdown { quit_gemini, done }) {
            let _ = wait.recv_timeout(Duration::from_secs(10));
        }
    }
}

impl Worker {
    fn should_hide(&self) -> bool {
        self.keep_hidden && !self.status.show_window
    }

    fn sync_hide_guard(&mut self) {
        // When a virtual display is active, Gemini lives visibly on the off-monitor display —
        // no AXHidden / AXObserver hide guard is needed at all.
        if self.vdisp.is_active() {
            self.hide_guard.store(false, Ordering::Relaxed);
            self.observer = None;
            return;
        }
        let hide = self.should_hide();
        self.hide_guard.store(hide, Ordering::Relaxed);
        if !hide {
            self.observer = None;
            return;
        }
        let Some(pid) = app::pid() else {
            self.observer = None;
            return;
        };
        if self.observer.as_ref().map(|o| o.pid()) == Some(pid) {
            return;
        }
        let guard = self.hide_guard.clone();
        let saved = self.saved_window_pos.clone();
        self.observer = ax::AppObserver::start(pid, move || {
            if guard.load(Ordering::Relaxed) {
                app::park_and_hide(&saved);
            }
        });
    }

    fn park_and_hide_if_needed(&mut self) {
        self.sync_hide_guard();
        if !self.should_hide() {
            return;
        }
        if self.vdisp.is_active() {
            app::park_on_virtual_display(&self.vdisp, &self.saved_window_pos);
        } else {
            app::park_and_hide(&self.saved_window_pos);
        }
    }

    fn is_currently_hidden(&self) -> bool {
        if self.vdisp.is_active() {
            app::is_on_virtual_display(&self.vdisp)
        } else {
            app::is_hidden()
        }
    }

    /// Delete a Gemini conversation cleanly. When the virtual display is active, the window is
    /// already visible on the virtual display so `AXShowMenu` and cursor-free right-click work
    /// without ever touching the user's physical monitor. In legacy fallback mode, temporarily
    /// pause the hide guard and unhide if needed.
    fn delete_chat_guarded(&mut self, chat_id: &str) -> Result<(), String> {
        if self.vdisp.is_active() {
            if self.should_hide() {
                app::park_on_virtual_display(&self.vdisp, &self.saved_window_pos);
            }
            return self
                .d
                .delete_chat(chat_id, Some(&self.vdisp))
                .map_err(|e| e.to_string());
        }
        let was_guarded = self.should_hide();
        self.hide_guard.store(false, Ordering::Relaxed);
        let mut res = self.d.delete_chat(chat_id, None).map_err(|e| e.to_string());
        if let Err(ref e) = res {
            if was_guarded && !e.contains("侧栏里找不到这个对话") {
                log::warn!("delete_chat({chat_id}) failed while parked ({e}); retrying with restored window position");
                app::restore_to_primary_display(None, &self.saved_window_pos);
                std::thread::sleep(Duration::from_millis(80));
                res = self.d.delete_chat(chat_id, None).map_err(|e| e.to_string());
            }
        }
        self.park_and_hide_if_needed();
        res
    }

    fn emit_status(&mut self) {
        self.status.running = app::is_running();
        self.status.virtual_display = self.vdisp.is_active();
        self.status.hidden = self.status.running && self.is_currently_hidden();
        let _ = self.tx.send(Event::Status(self.status.clone()));
    }

    fn set_phase(&mut self, phase: DriverPhase, message: Option<String>) {
        let changed = self.status.phase != phase || self.status.message != message;
        self.status.phase = phase;
        self.status.message = message;
        if changed {
            self.emit_status();
        }
    }

    fn run(mut self) {
        self.status.installed = self.d.app_path.is_some();
        self.status.version = self.d.app_path.as_deref().and_then(app::version);
        self.emit_status();
        loop {
            if !self.ready {
                self.bootstrap();
            }
            let timeout = if !self.ready {
                Duration::from_millis(1000)
            } else if self.watches.is_empty() {
                Duration::from_millis(1500)
            } else {
                Duration::from_millis(350)
            };
            match self.rx.recv_timeout(timeout) {
                Ok(cmd) => {
                    if self.handle(cmd) {
                        return;
                    }
                    while let Ok(cmd) = self.rx.try_recv() {
                        if self.handle(cmd) {
                            return;
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
            if self.ready {
                self.tick();
            }
        }
    }

    /// Advance the startup state machine by one step.
    fn bootstrap(&mut self) {
        // Back off after an error so a persistent problem doesn't spin.
        if let Some(t) = self.last_error_at {
            if t.elapsed() < Duration::from_secs(8) {
                return;
            }
        }
        self.bootstrap_step();
        self.last_error_at = (self.status.phase == DriverPhase::Error).then(Instant::now);
    }

    fn bootstrap_step(&mut self) {
        if self.d.app_path.is_none() {
            self.d.app_path = app::app_path();
            self.status.installed = self.d.app_path.is_some();
            if self.d.app_path.is_none() {
                self.set_phase(DriverPhase::GeminiMissing, Some("没有找到 Gemini.app。请先安装 Gemini 桌面版。".into()));
                return;
            }
            self.status.version = self.d.app_path.as_deref().and_then(app::version);
        }
        self.status.ax_trusted = ax::is_trusted();
        if !self.status.ax_trusted {
            if !self.prompted_trust {
                self.prompted_trust = true;
                ax::prompt_trust();
            }
            self.set_phase(
                DriverPhase::NeedsAccessibility,
                Some("dsh-gemini 需要“辅助功能”权限来操作 Gemini。请在“系统设置 › 隐私与安全性 › 辅助功能”中授权。".into()),
            );
            return;
        }
        if self.restart_needed && app::is_running() {
            self.set_phase(DriverPhase::Launching, Some("正在重启 Gemini 以加载 DSH MCP 工具…".into()));
            app::quit(Duration::from_secs(8));
            std::thread::sleep(Duration::from_millis(800));
        }
        self.restart_needed = false;
        if !app::is_running() {
            if let Some(t) = self.last_launch_attempt {
                if t.elapsed() < Duration::from_secs(5) {
                    return;
                }
            }
            self.last_launch_attempt = Some(Instant::now());
            self.set_phase(DriverPhase::Launching, Some("正在后台启动 Gemini…".into()));
            if let Err(e) = app::launch_hidden() {
                self.set_phase(DriverPhase::Error, Some(e));
                return;
            }
            let ok = wait_for(Duration::from_secs(40), Duration::from_millis(300), || {
                (self.d.attach() && self.d.main_window().is_some()).then_some(())
            });
            if ok.is_none() {
                self.set_phase(DriverPhase::Error, Some("Gemini 启动后没有出现主窗口".into()));
                return;
            }
            // Gemini restores the last chat; give it a moment to settle.
            std::thread::sleep(Duration::from_millis(1500));
        }
        if !self.d.attach() {
            return;
        }
        if self.d.sel.is_none() {
            if let Err(e) = self.d.load_selectors() {
                self.set_phase(DriverPhase::Error, Some(e.to_string()));
                return;
            }
            self.status.ui_language = self.d.sel.as_ref().map(|s| s.lang().to_string());
        }
        let pane = match self.d.pane() {
            Ok(p) => p,
            Err(_) => {
                self.set_phase(DriverPhase::Launching, Some("等待 Gemini 主窗口…".into()));
                return;
            }
        };
        if pane.login_needed || pane.input.is_none() {
            self.set_phase(DriverPhase::NeedsLogin, Some("Gemini 尚未登录。请显示 Gemini 窗口完成登录。".into()));
            return;
        }
        self.park_and_hide_if_needed();
        if !self.models_loaded {
            self.set_phase(DriverPhase::Starting, Some("正在等待 Gemini 加载账号并读取模型列表…".into()));
            match self.load_models() {
                Ok(()) => {}
                Err(e) => {
                    self.status.task_mode_available = Some(false);
                    self.set_phase(DriverPhase::Error, Some(e));
                    return;
                }
            }
        }
        self.ready = true;
        self.set_phase(DriverPhase::Ready, None);
    }

    fn load_models(&mut self) -> Result<(), String> {
        self.d.press_new_chat().map_err(|e| e.to_string())?;
        if self.d.ensure_task_mode().is_err() {
            return Err("当前 Gemini 账号无法使用任务模式（新对话里没有“任务”选项）。dsh-gemini 依赖任务模式工作。".into());
        }
        self.status.task_mode_available = Some(true);
        let models = self.d.list_models().map_err(|e| e.to_string())?;
        self.status.current_model = self.d.current_model();
        self.status.models = models;
        self.models_loaded = true;
        Ok(())
    }

    fn not_ready_err(&self) -> String {
        format!(
            "Gemini 尚未就绪：{}",
            self.status.message.clone().unwrap_or_else(|| format!("{:?}", self.status.phase))
        )
    }

    /// Returns true on shutdown.
    fn handle(&mut self, cmd: Cmd) -> bool {
        match cmd {
            Cmd::SendTurn { turn_id, chat_id, text, images, model, reply } => {
                if !self.ready {
                    let _ = reply.send(Err(self.not_ready_err()));
                    return false;
                }
                self.set_phase(DriverPhase::Busy, Some("正在向 Gemini 发送消息…".into()));
                let res = match &chat_id {
                    None => self.d.new_task(&text, &images, model.as_deref()),
                    Some(c) => self.d.send_in_chat(c, &text, &images, model.as_deref()).map(|_| c.clone()),
                };
                self.status.current_model = self.d.current_model().or(self.status.current_model.take());
                self.park_and_hide_if_needed();
                self.set_phase(DriverPhase::Ready, None);
                match res {
                    Ok(cid) => {
                        self.watches.insert(cid.clone(), Watch::new(turn_id, text));
                        let _ = reply.send(Ok(cid));
                    }
                    Err(e) => {
                        let _ = reply.send(Err(e.to_string()));
                    }
                }
            }
            Cmd::Watch { chat_id, turn_id, expect } => {
                self.watches.insert(chat_id, Watch::new(turn_id, expect));
            }
            Cmd::Unwatch { chat_id } => {
                self.watches.remove(&chat_id);
            }
            Cmd::Stop { chat_id, reply } => {
                let r = if self.ready { self.d.stop(&chat_id).map_err(|e| e.to_string()) } else { Err(self.not_ready_err()) };
                let _ = reply.send(r);
            }
            Cmd::PressCard { chat_id, card_key, button_id, reply } => {
                let r = if self.ready {
                    self.d.press_card(&chat_id, &card_key, &button_id).map_err(|e| e.to_string())
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::ShowWindow(show) => {
                self.status.show_window = show;
                self.sync_hide_guard();
                if show {
                    app::restore_to_primary_display(Some(&self.vdisp), &self.saved_window_pos);
                    app::unhide_and_activate();
                } else {
                    self.park_and_hide_if_needed();
                }
                self.emit_status();
            }
            Cmd::SetKeepHidden(v) => {
                self.keep_hidden = v;
                self.sync_hide_guard();
                if v && !self.status.show_window {
                    self.park_and_hide_if_needed();
                } else if !v {
                    app::restore_to_primary_display(Some(&self.vdisp), &self.saved_window_pos);
                }
            }
            Cmd::Restart => {
                self.last_error_at = None;
                self.ready = false;
                self.models_loaded = false;
                self.restart_needed = true;
                self.d.sel = None;
                self.watches.clear();
                let _ = self.tx.send(Event::DriverReset { reason: "Gemini 正在重启".into() });
                self.set_phase(DriverPhase::Launching, Some("正在重启 Gemini…".into()));
            }
            Cmd::RefreshModels(reply) => {
                let r = if self.ready {
                    self.models_loaded = false;
                    let r = self.load_models();
                    self.emit_status();
                    r.map(|_| self.status.models.clone())
                } else {
                    Err(self.not_ready_err())
                };
                let _ = reply.send(r);
            }
            Cmd::ListChats(reply) => {
                let r = if self.d.sel.is_some() && self.d.attach() { Ok(self.d.sidebar()) } else { Err(self.not_ready_err()) };
                let _ = reply.send(r);
            }
            Cmd::ReadChat { chat_id, reply } => {
                let r = if self.ready { self.d.read_chat(&chat_id).map_err(|e| e.to_string()) } else { Err(self.not_ready_err()) };
                let _ = reply.send(r);
            }
            Cmd::DeleteChat { chat_id, reply } => {
                let r = if self.ready { self.delete_chat_guarded(&chat_id) } else { Err(self.not_ready_err()) };
                let _ = reply.send(r);
            }
            Cmd::SelfTest(reply) => {
                let items = self.selftest();
                self.status.selftest = items.clone();
                self.emit_status();
                let _ = reply.send(items);
            }
            Cmd::Shutdown { quit_gemini, done } => {
                self.hide_guard.store(false, Ordering::Relaxed);
                self.observer = None;
                if quit_gemini {
                    app::quit(Duration::from_secs(6));
                } else {
                    app::restore_to_primary_display(Some(&self.vdisp), &self.saved_window_pos);
                }
                let _ = done.send(());
                return true;
            }
        }
        false
    }

    fn tick(&mut self) {
        if !self.d.attach() {
            // Gemini quit or crashed: relaunch on the next bootstrap step.
            self.observer = None;
            self.ready = false;
            self.models_loaded = false;
            self.d.sel = None;
            self.watches.clear();
            let _ = self.tx.send(Event::DriverReset { reason: "Gemini 已意外退出，正在重新启动".into() });
            self.set_phase(DriverPhase::Launching, Some("Gemini 已退出，正在重新启动…".into()));
            return;
        }
        self.sync_hide_guard();
        if self.should_hide() && !self.is_currently_hidden() {
            self.park_and_hide_if_needed();
        }
        if self.last_status_refresh.elapsed() > Duration::from_secs(5) {
            self.last_status_refresh = Instant::now();
            if let Ok(p) = self.d.pane() {
                let quota = if p.quota_exhausted {
                    QuotaState::Exhausted
                } else if p.quota_low {
                    QuotaState::Low
                } else {
                    QuotaState::Ok
                };
                let model = p.model.map(|(_, m)| m);
                let hidden = self.is_currently_hidden();
                if quota != self.status.quota || model != self.status.current_model || hidden != self.status.hidden {
                    self.status.quota = quota;
                    if model.is_some() {
                        self.status.current_model = model;
                    }
                    self.emit_status();
                }
                if p.login_needed {
                    self.ready = false;
                    self.set_phase(DriverPhase::NeedsLogin, Some("Gemini 已退出登录。请显示 Gemini 窗口重新登录。".into()));
                    return;
                }
            }
        }
        if self.watches.is_empty() {
            return;
        }
        let entries = self.d.sidebar();
        let displayed = entries.iter().find(|e| e.selected).map(|e| e.chat_id.clone());
        for e in &entries {
            if self.watches.contains_key(&e.chat_id) {
                let cur = (e.title.clone(), e.badge.clone());
                if self.last_sidebar.get(&e.chat_id) != Some(&cur) {
                    self.last_sidebar.insert(e.chat_id.clone(), cur);
                    let _ = self.tx.send(Event::Sidebar { chat_id: e.chat_id.clone(), title: e.title.clone(), badge: e.badge.clone() });
                }
            }
        }

        if let Some(cid) = displayed.clone().filter(|c| self.watches.contains_key(c)) {
            self.observe(&cid);
            // Visit another watched chat when it needs a decision we haven't seen yet, or when it
            // finished in the background and its final answer still has to be read.
            let other = entries.iter().find(|e| {
                if e.chat_id == cid {
                    return false;
                }
                let Some(w) = self.watches.get(&e.chat_id) else { return false };
                match &e.badge {
                    Some(Badge::NeedsAttention) => w.card_seen.is_none(),
                    Some(Badge::Ready) => w.since.elapsed() > Duration::from_secs(3),
                    None => w.since.elapsed() > Duration::from_secs(10),
                    _ => false,
                }
            });
            if let Some(o) = other {
                let id = o.chat_id.clone();
                if self.d.open_chat(&id).is_ok() {
                    self.observe(&id);
                }
            }
            return;
        }

        // The displayed chat is not one we are waiting on: pick the most relevant watched chat.
        let pick = entries
            .iter()
            .filter(|e| self.watches.contains_key(&e.chat_id))
            .max_by_key(|e| match e.badge {
                Some(Badge::NeedsAttention) => 3,
                Some(Badge::Ready) | None => 2,
                Some(Badge::InProgress) => 1,
                Some(Badge::Other(_)) => 0,
            })
            .map(|e| e.chat_id.clone())
            .or_else(|| self.watches.keys().next().cloned());
        if let Some(id) = pick {
            if self.d.open_chat(&id).is_ok() {
                self.observe(&id);
            }
        }
    }

    fn observe(&mut self, chat_id: &str) {
        let Some(w) = self.watches.get(chat_id) else { return };
        let expect = norm(&w.expect);
        let expect_head: String = expect.chars().take(120).collect();
        let Ok(pane) = self.d.pane() else { return };
        let running = pane.stop.is_some();
        let rows = match self.d.transcript_from(&pane, 6) {
            Ok(r) => r,
            Err(_) => return,
        };
        // Our message is the last non-empty user row whose normalized text matches what we sent
        // (comparing up to 120 chars covers the unique `[DSH sid=... turn=...]` header + body).
        let user_idx = rows.iter().rposition(|r| match r {
            Row::User(t) => {
                let n = norm(t);
                if n.is_empty() || expect_head.is_empty() {
                    return false;
                }
                let n_head: String = n.chars().take(120).collect();
                n.starts_with(&expect_head) || (n_head.len() >= 16 && expect.starts_with(&n_head))
            }
            _ => false,
        });
        let (user_seen, row) = match user_idx {
            Some(i) => (
                true,
                rows[i + 1..].iter().find_map(|r| match r {
                    Row::Assistant(a) => Some(a.clone()),
                    _ => None,
                }),
            ),
            None => (false, None),
        };
        let h = hash_obs(running, user_seen, &row);
        let w = self.watches.get_mut(chat_id).unwrap();
        w.card_seen = row.as_ref().and_then(|r| r.card.as_ref()).map(|c| c.key());
        if h == w.last_hash && w.last_emit.elapsed() < Duration::from_secs(5) {
            return;
        }
        w.last_hash = h;
        w.last_emit = Instant::now();
        let turn_id = w.turn_id;
        let _ = self.tx.send(Event::Observation { chat_id: chat_id.to_string(), turn_id, running, user_seen, row });
    }

    fn selftest(&mut self) -> Vec<SelfTestItem> {
        let mut v = Vec::new();
        let mut push = |name: &str, ok: bool, detail: String| v.push(SelfTestItem { name: name.into(), ok, detail });
        push("辅助功能权限", ax::is_trusted(), if ax::is_trusted() { "已授权".into() } else { "未授权".into() });
        push(
            "Gemini 已安装",
            self.d.app_path.is_some(),
            self.d.app_path.as_ref().map(|p| format!("{}（{}）", p.display(), self.status.version.clone().unwrap_or_default())).unwrap_or_else(|| "未找到".into()),
        );
        let running = self.d.attach();
        let vd_detail = match self.vdisp.bounds() {
            Some(b) => format!("已启用（{:.0}×{:.0} @ {:.0},{:.0}）", b.w, b.h, b.x, b.y),
            None => "未启用（回退模式）".into(),
        };
        push("虚拟显示器", self.vdisp.is_active(), vd_detail);
        push(
            "Gemini 正在运行",
            running,
            if running {
                if self.vdisp.is_active() {
                    format!("位于虚拟屏：{}", app::is_on_virtual_display(&self.vdisp))
                } else {
                    format!("隐藏：{}", app::is_hidden())
                }
            } else {
                "未运行".into()
            },
        );
        let lang = self.d.sel.as_ref().map(|s| s.lang().to_string());
        push("识别界面语言", lang.is_some(), lang.unwrap_or_else(|| "未识别".into()));
        match self.d.pane() {
            Ok(p) => {
                push("输入框", p.input.is_some(), String::new());
                push("模型选择器", p.model.is_some(), p.model.as_ref().map(|m| m.1.clone()).unwrap_or_default());
                let (send_stop_ok, send_stop_detail) = if p.stop.is_some() {
                    (true, "停止按钮可见（运行中）".into())
                } else if p.send.is_some() {
                    (true, "发送按钮可见".into())
                } else if p.input.is_some() && p.input_value.trim().is_empty() {
                    // Gemini hides send_button when idle with an empty composer.
                    (true, "空闲（输入内容后显示发送按钮）".into())
                } else {
                    (false, "未找到发送或停止按钮".into())
                };
                push("发送/停止按钮", send_stop_ok, send_stop_detail);
                push("登录状态", !p.login_needed, if p.login_needed { "需要登录".into() } else { "已登录".into() });
            }
            Err(e) => push("Gemini 主窗口", false, e.to_string()),
        }
        let entries = self.d.sidebar();
        push("侧栏对话列表", !entries.is_empty(), format!("{} 个对话", entries.len()));
        push(
            "任务模式",
            self.status.task_mode_available == Some(true),
            match self.status.task_mode_available {
                Some(true) => "可用".into(),
                Some(false) => "不可用".into(),
                None => "未检测".into(),
            },
        );
        push("模型列表", !self.status.models.is_empty(), self.status.models.join("、"));
        v
    }
}
