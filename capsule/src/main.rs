#![windows_subsystem = "windows"]

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tao::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Window, WindowBuilder};
use wry::{WebContext, WebViewBuilder};

use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS, HWND, POINT};
use windows_sys::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT,
    MOD_SHIFT, VK_LBUTTON, VK_SPACE,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetMessageW, GetWindowLongPtrW, SetForegroundWindow, SetWindowLongPtrW,
    SetWindowPos, GWL_EXSTYLE, HWND_TOPMOST, MSG, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SWP_SHOWWINDOW, WM_HOTKEY, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TRANSPARENT,
};

extern "system" {
    fn CreateMutexW(
        lp_mutex_attributes: *const core::ffi::c_void,
        b_initial_owner: i32,
        lp_name: *const u16,
    ) -> isize;
}

const BRIDGE_PORT: u16 = 19222;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const HOTKEY_ID: i32 = 0xFC30;
const EDGE_THRESHOLD_PX: i32 = 18;

// Fixed transparent canvas eliminates all Win32/WebView2 resize flicker permanently.
// The pill stays anchored at the exact center (CANVAS_W/2, CANVAS_H/2) in all modes.
const CANVAS_W: f64 = 384.0;
const CANVAS_H: f64 = 520.0;
const PILL_IDLE_HALF_W: f64 = 45.0;
const PILL_IDLE_HALF_H: f64 = 20.0;
const PILL_EXPANDED_HALF_W: f64 = 176.0;

#[derive(Debug, Clone)]
enum UserEvent {
    HotkeyPressed,
    DragFinished,
    Ipc(IpcMessage),
}

#[derive(Debug, Clone, Deserialize)]
struct HitRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum IpcMessage {
    StartDrag,
    HitRects { rects: Vec<HitRect> },
    Activate,
    Deactivate,
    Hide,
    Show,
    ResetPos,
    Quit,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SavedState {
    center_x: Option<i32>,
    center_y: Option<i32>,
    // Legacy migration fields
    anchor_right: Option<i32>,
    anchor_bottom: Option<i32>,
    monitor_x: Option<i32>,
    monitor_y: Option<i32>,
}

#[derive(Debug, Clone)]
struct HitState {
    win_x: i32,
    win_y: i32,
    scale: f64,
    visible: bool,
    force_interactive: bool,
    rects: Vec<(i32, i32, i32, i32)>, // physical relative (left, top, right, bottom)
}

fn wide_str(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn app_data_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("FastChromeCapsule");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn state_file_path() -> PathBuf {
    app_data_dir().join("window-state.json")
}

fn load_saved_state() -> SavedState {
    fs::read_to_string(state_file_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_state(state: &SavedState) {
    if let Ok(json) = serde_json::to_string_pretty(state) {
        let _ = fs::write(state_file_path(), json);
    }
}

fn http_health_ok() -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], BRIDGE_PORT).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(260)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{BRIDGE_PORT}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    buf.contains("fast-chrome-bridge")
}

fn http_post_json(path: &str, json_body: &str) {
    let addr: SocketAddr = ([127, 0, 0, 1], BRIDGE_PORT).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{BRIDGE_PORT}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json_body}",
        json_body.len()
    );
    let _ = stream.write_all(req.as_bytes());
    let mut discard = [0u8; 256];
    let _ = stream.read(&mut discard);
}

fn find_bridge_script() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..5 {
            if let Some(dir) = cur {
                candidates.push(dir.join("daemon").join("bridge-server.mjs"));
                cur = dir.parent();
            } else {
                break;
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("daemon").join("bridge-server.mjs"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn ensure_bridge_running() {
    if http_health_ok() {
        return;
    }
    if let Some(script) = find_bridge_script() {
        let work_dir = script
            .parent()
            .and_then(|p| p.parent())
            .map(|p| p.to_path_buf());
        let mut cmd = Command::new("node");
        cmd.arg(&script).creation_flags(CREATE_NO_WINDOW);
        if let Some(dir) = work_dir {
            cmd.current_dir(dir);
        }
        let _ = cmd.spawn();

        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            if http_health_ok() {
                return;
            }
            thread::sleep(Duration::from_millis(120));
        }
    }
}

fn acquire_single_instance() -> bool {
    let name = wide_str("Local\\FastChromeCapsule_Singleton_v3");
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 1, name.as_ptr());
        if handle == 0 {
            return true;
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            return false;
        }
        true
    }
}

fn set_no_activate(hwnd: HWND, no_activate: bool) {
    unsafe {
        let cur = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let mut next = cur | (WS_EX_TOOLWINDOW as isize) | (WS_EX_LAYERED as isize);
        if no_activate {
            next |= WS_EX_NOACTIVATE as isize;
        } else {
            next &= !(WS_EX_NOACTIVATE as isize);
        }
        if next != cur {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
        }
    }
}

fn set_click_through(hwnd: HWND, pass_through: bool) {
    unsafe {
        let cur = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let mut next = cur | (WS_EX_LAYERED as isize) | (WS_EX_TOOLWINDOW as isize);
        if pass_through {
            next |= WS_EX_TRANSPARENT as isize;
        } else {
            next &= !(WS_EX_TRANSPARENT as isize);
        }
        if next != cur {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
        }
    }
}

fn reassert_topmost(hwnd: HWND) {
    unsafe {
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }
}

fn default_bottom_right_position(window: &Window, win_size: PhysicalSize<u32>) -> PhysicalPosition<i32> {
    if let Some(monitor) = window.current_monitor().or_else(|| window.primary_monitor()) {
        let m_pos = monitor.position();
        let m_size = monitor.size();
        let scale = monitor.scale_factor();
        let pill_center_x = m_pos.x + m_size.width as i32 - ((PILL_EXPANDED_HALF_W + 24.0) * scale).round() as i32;
        let pill_center_y = m_pos.y + m_size.height as i32 - ((88.0 + PILL_IDLE_HALF_H) * scale).round() as i32;
        return PhysicalPosition::new(
            pill_center_x - (win_size.width as i32) / 2,
            pill_center_y - (win_size.height as i32) / 2,
        );
    }
    PhysicalPosition::new(900, 420)
}

fn clamp_pill_center_to_monitor(
    window: &Window,
    win_pos: PhysicalPosition<i32>,
    win_size: PhysicalSize<u32>,
) -> PhysicalPosition<i32> {
    // Allow transparent canvas margin to overhang screen edges so the visible pill can dock flush.
    if let Some(monitor) = window.current_monitor().or_else(|| window.primary_monitor()) {
        let m_pos = monitor.position();
        let m_size = monitor.size();
        let scale = monitor.scale_factor();
        let half_w = (PILL_IDLE_HALF_W * scale).round() as i32;
        let half_h = (PILL_IDLE_HALF_H * scale).round() as i32;

        let cx = win_pos.x + (win_size.width as i32) / 2;
        let cy = win_pos.y + (win_size.height as i32) / 2;

        let min_cx = m_pos.x + half_w;
        let max_cx = m_pos.x + m_size.width as i32 - half_w;
        let min_cy = m_pos.y + half_h;
        let max_cy = m_pos.y + m_size.height as i32 - half_h;

        let clamped_cx = cx.clamp(min_cx, max_cx.max(min_cx));
        let clamped_cy = cy.clamp(min_cy, max_cy.max(min_cy));
        return PhysicalPosition::new(
            clamped_cx - (win_size.width as i32) / 2,
            clamped_cy - (win_size.height as i32) / 2,
        );
    }
    win_pos
}

fn is_edge_docked(window: &Window) -> bool {
    let Ok(pos) = window.outer_position() else { return false };
    let size = window.outer_size();
    let Some(monitor) = window.current_monitor().or_else(|| window.primary_monitor()) else {
        return false;
    };
    let scale = monitor.scale_factor();
    let half_w = (PILL_IDLE_HALF_W * scale).round() as i32;
    let half_h = (PILL_IDLE_HALF_H * scale).round() as i32;
    let cx = pos.x + (size.width as i32) / 2;
    let cy = pos.y + (size.height as i32) / 2;
    let m_pos = monitor.position();
    let m_size = monitor.size();

    let dist_left = (cx - half_w - m_pos.x).abs();
    let dist_right = ((m_pos.x + m_size.width as i32) - (cx + half_w)).abs();
    let dist_top = (cy - half_h - m_pos.y).abs();
    let dist_bottom = ((m_pos.y + m_size.height as i32) - (cy + half_h)).abs();
    dist_left <= EDGE_THRESHOLD_PX
        || dist_right <= EDGE_THRESHOLD_PX
        || dist_top <= EDGE_THRESHOLD_PX
        || dist_bottom <= EDGE_THRESHOLD_PX
}

fn persist_window_anchor(window: &Window) {
    if let Ok(pos) = window.outer_position() {
        let size = window.outer_size();
        let mut st = SavedState {
            center_x: Some(pos.x + (size.width as i32) / 2),
            center_y: Some(pos.y + (size.height as i32) / 2),
            anchor_right: None,
            anchor_bottom: None,
            monitor_x: None,
            monitor_y: None,
        };
        if let Some(m) = window.current_monitor() {
            st.monitor_x = Some(m.position().x);
            st.monitor_y = Some(m.position().y);
        }
        save_state(&st);
    }
}

fn default_idle_hit_rect(scale: f64) -> (i32, i32, i32, i32) {
    let cx = (CANVAS_W * 0.5 * scale).round() as i32;
    let cy = (CANVAS_H * 0.5 * scale).round() as i32;
    let hw = ((PILL_IDLE_HALF_W + 6.0) * scale).round() as i32;
    let hh = ((PILL_IDLE_HALF_H + 6.0) * scale).round() as i32;
    (cx - hw, cy - hh, cx + hw, cy + hh)
}

fn clamp_pos_by_monitor_at_point(
    cursor_x: i32,
    cursor_y: i32,
    raw_x: i32,
    raw_y: i32,
    win_w: i32,
    win_h: i32,
    scale: f64,
) -> (i32, i32) {
    let half_w = (PILL_IDLE_HALF_W * scale).round() as i32;
    let half_h = (PILL_IDLE_HALF_H * scale).round() as i32;
    let mut cx = raw_x + win_w / 2;
    let mut cy = raw_y + win_h / 2;

    unsafe {
        let hmon = MonitorFromPoint(POINT { x: cursor_x, y: cursor_y }, MONITOR_DEFAULTTONEAREST);
        if !hmon.is_null() {
            let mut info: MONITORINFO = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            if GetMonitorInfoW(hmon, &mut info) != 0 {
                let rc = info.rcMonitor;
                let min_cx = rc.left + half_w;
                let max_cx = rc.right - half_w;
                let min_cy = rc.top + half_h;
                let max_cy = rc.bottom - half_h;
                cx = cx.clamp(min_cx, max_cx.max(min_cx));
                cy = cy.clamp(min_cy, max_cy.max(min_cy));
            }
        }
    }

    (cx - win_w / 2, cy - win_h / 2)
}

fn spawn_drag_thread(
    hwnd_raw: isize,
    win_size: PhysicalSize<u32>,
    scale: f64,
    offset_x: i32,
    offset_y: i32,
    is_dragging: Arc<AtomicBool>,
    hit_state: Arc<Mutex<HitState>>,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
) {
    thread::spawn(move || {
        let hwnd = hwnd_raw as HWND;
        let win_w = win_size.width as i32;
        let win_h = win_size.height as i32;
        let mut last_pos: Option<(i32, i32)> = None;

        loop {
            let down = unsafe { (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0 };
            if !down {
                break;
            }
            let mut pt = POINT { x: 0, y: 0 };
            if unsafe { GetCursorPos(&mut pt) != 0 } {
                let raw_x = pt.x - offset_x;
                let raw_y = pt.y - offset_y;
                let (nx, ny) = clamp_pos_by_monitor_at_point(pt.x, pt.y, raw_x, raw_y, win_w, win_h, scale);
                if last_pos != Some((nx, ny)) {
                    last_pos = Some((nx, ny));
                    unsafe {
                        SetWindowPos(
                            hwnd,
                            HWND_TOPMOST,
                            nx,
                            ny,
                            0,
                            0,
                            SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                        );
                    }
                    if let Ok(mut st) = hit_state.lock() {
                        st.win_x = nx;
                        st.win_y = ny;
                    }
                }
            }
            thread::sleep(Duration::from_millis(8));
        }

        if let Ok(mut st) = hit_state.lock() {
            st.force_interactive = false;
        }
        is_dragging.store(false, Ordering::SeqCst);
        let _ = proxy.send_event(UserEvent::DragFinished);
    });
}

fn spawn_hit_test_thread(hwnd_raw: isize, shared: Arc<Mutex<HitState>>) {
    thread::spawn(move || {
        let hwnd = hwnd_raw as HWND;
        let mut last_pass_through: Option<bool> = None;
        loop {
            let pass_through = {
                let st = shared.lock().unwrap();
                if !st.visible {
                    true
                } else if st.force_interactive {
                    false
                } else {
                    let mut pt = POINT { x: 0, y: 0 };
                    let ok = unsafe { GetCursorPos(&mut pt) != 0 };
                    if !ok {
                        false
                    } else {
                        let rx = pt.x - st.win_x;
                        let ry = pt.y - st.win_y;
                        let hit = st
                            .rects
                            .iter()
                            .any(|&(l, t, r, b)| rx >= l && rx <= r && ry >= t && ry <= b);
                        !hit
                    }
                }
            };

            if last_pass_through != Some(pass_through) {
                last_pass_through = Some(pass_through);
                set_click_through(hwnd, pass_through);
            }
            thread::sleep(Duration::from_millis(16));
        }
    });
}

fn spawn_hotkey_thread(proxy: tao::event_loop::EventLoopProxy<UserEvent>) -> String {
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    thread::spawn(move || unsafe {
        let mut chosen = String::new();
        if RegisterHotKey(std::ptr::null_mut(), HOTKEY_ID, MOD_ALT | MOD_NOREPEAT, VK_SPACE as u32) != 0 {
            chosen = "Alt+Space".to_string();
        } else if RegisterHotKey(
            std::ptr::null_mut(),
            HOTKEY_ID,
            MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT,
            VK_SPACE as u32,
        ) != 0
        {
            chosen = "Ctrl+Shift+Space".to_string();
        }
        let _ = tx.send(chosen.clone());

        if chosen.is_empty() {
            return;
        }

        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            if msg.message == WM_HOTKEY && msg.wParam as i32 == HOTKEY_ID {
                let _ = proxy.send_event(UserEvent::HotkeyPressed);
            }
        }
        UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID);
    });

    rx.recv_timeout(Duration::from_millis(800))
        .unwrap_or_default()
}

fn main() {
    if !acquire_single_instance() {
        http_post_json("/action", r#"{"type":"show-capsule","focus":true}"#);
        return;
    }

    ensure_bridge_running();

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let active_hotkey = spawn_hotkey_thread(proxy.clone());
    if !active_hotkey.is_empty() {
        let hk_payload = serde_json::json!({
            "type": "capsule-hotkey",
            "hotkey": active_hotkey
        })
        .to_string();
        thread::spawn(move || http_post_json("/action", &hk_payload));
    }

    let window = WindowBuilder::new()
        .with_title("Fast Chrome Capsule")
        .with_inner_size(LogicalSize::new(CANVAS_W, CANVAS_H))
        .with_transparent(true)
        .with_decorations(false)
        .with_undecorated_shadow(false)
        .with_always_on_top(true)
        .with_skip_taskbar(true)
        .with_resizable(false)
        .with_visible(true)
        .build(&event_loop)
        .expect("Failed to create capsule window");

    let hwnd = window.hwnd() as HWND;
    set_no_activate(hwnd, true);

    let win_size = window.outer_size();
    let scale = window.scale_factor();
    let saved = load_saved_state();
    let initial_pos = if let (Some(cx), Some(cy)) = (saved.center_x, saved.center_y) {
        let candidate = PhysicalPosition::new(
            cx - (win_size.width as i32) / 2,
            cy - (win_size.height as i32) / 2,
        );
        clamp_pill_center_to_monitor(&window, candidate, win_size)
    } else if let (Some(ar), Some(ab)) = (saved.anchor_right, saved.anchor_bottom) {
        let cx = ar - (PILL_IDLE_HALF_W * scale).round() as i32;
        let cy = ab - (PILL_IDLE_HALF_H * scale).round() as i32;
        let candidate = PhysicalPosition::new(
            cx - (win_size.width as i32) / 2,
            cy - (win_size.height as i32) / 2,
        );
        clamp_pill_center_to_monitor(&window, candidate, win_size)
    } else {
        default_bottom_right_position(&window, win_size)
    };
    window.set_outer_position(initial_pos);
    reassert_topmost(hwnd);

    let cur_pos = window.outer_position().unwrap_or(initial_pos);
    let hit_state = Arc::new(Mutex::new(HitState {
        win_x: cur_pos.x,
        win_y: cur_pos.y,
        scale,
        visible: true,
        force_interactive: false,
        rects: vec![default_idle_hit_rect(scale)],
    }));
    spawn_hit_test_thread(hwnd as isize, hit_state.clone());

    let mut web_context = WebContext::new(Some(app_data_dir().join("WebView2")));
    let ipc_proxy = proxy.clone();
    let url = format!("http://127.0.0.1:{BRIDGE_PORT}/capsule");

    let webview = WebViewBuilder::with_web_context(&mut web_context)
        .with_url(&url)
        .with_transparent(true)
        .with_ipc_handler(move |req| {
            let body = req.body();
            if let Ok(msg) = serde_json::from_str::<IpcMessage>(body) {
                let _ = ipc_proxy.send_event(UserEvent::Ipc(msg));
            }
        })
        .build(&window)
        .expect("Failed to build WebView2 for capsule");

    if !active_hotkey.is_empty() {
        let _ = webview.evaluate_script(&format!(
            "window.__fcSetHotkey && window.__fcSetHotkey({});",
            serde_json::to_string(&active_hotkey).unwrap_or_else(|_| "\"Alt+Space\"".to_string())
        ));
    }

    let mut last_docked = is_edge_docked(&window);
    let mut last_move_save = Instant::now();
    let is_dragging = Arc::new(AtomicBool::new(false));

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::UserEvent(UserEvent::HotkeyPressed) => {
                window.set_visible(true);
                {
                    let mut st = hit_state.lock().unwrap();
                    st.visible = true;
                }
                set_no_activate(hwnd, false);
                unsafe {
                    SetForegroundWindow(hwnd);
                }
                window.set_focus();
                let _ = webview.evaluate_script("window.__fcOnHotkey && window.__fcOnHotkey();");
            }
            Event::UserEvent(UserEvent::DragFinished) => {
                if let Ok(p) = window.outer_position() {
                    let mut st = hit_state.lock().unwrap();
                    st.win_x = p.x;
                    st.win_y = p.y;
                    st.force_interactive = false;
                }
                persist_window_anchor(&window);
                reassert_topmost(hwnd);
                let docked = is_edge_docked(&window);
                if docked != last_docked {
                    last_docked = docked;
                    let _ = webview.evaluate_script(&format!(
                        "window.__fcSetEdgeDocked && window.__fcSetEdgeDocked({docked});"
                    ));
                }
            }
            Event::UserEvent(UserEvent::Ipc(msg)) => match msg {
                IpcMessage::StartDrag => {
                    if is_dragging.swap(true, Ordering::SeqCst) {
                        return;
                    }
                    let mut start_pt = POINT { x: 0, y: 0 };
                    let ok = unsafe { GetCursorPos(&mut start_pt) != 0 };
                    let Ok(win_pos) = window.outer_position() else {
                        is_dragging.store(false, Ordering::SeqCst);
                        return;
                    };
                    if !ok {
                        is_dragging.store(false, Ordering::SeqCst);
                        return;
                    }
                    {
                        let mut st = hit_state.lock().unwrap();
                        st.win_x = win_pos.x;
                        st.win_y = win_pos.y;
                        st.force_interactive = true;
                    }
                    set_click_through(hwnd, false);
                    let offset_x = start_pt.x - win_pos.x;
                    let offset_y = start_pt.y - win_pos.y;
                    spawn_drag_thread(
                        hwnd as isize,
                        window.outer_size(),
                        window.scale_factor(),
                        offset_x,
                        offset_y,
                        is_dragging.clone(),
                        hit_state.clone(),
                        proxy.clone(),
                    );
                }
                IpcMessage::HitRects { rects } => {
                    let s = window.scale_factor();
                    let pad = (6.0 * s).round() as i32;
                    let mut phys: Vec<(i32, i32, i32, i32)> = rects
                        .into_iter()
                        .filter(|r| r.w > 1.0 && r.h > 1.0)
                        .map(|r| {
                            let l = (r.x * s).floor() as i32 - pad;
                            let t = (r.y * s).floor() as i32 - pad;
                            let rr = ((r.x + r.w) * s).ceil() as i32 + pad;
                            let b = ((r.y + r.h) * s).ceil() as i32 + pad;
                            (l, t, rr, b)
                        })
                        .collect();
                    if phys.is_empty() {
                        phys.push(default_idle_hit_rect(s));
                    }
                    let mut st = hit_state.lock().unwrap();
                    st.scale = s;
                    st.rects = phys;
                    if let Ok(p) = window.outer_position() {
                        st.win_x = p.x;
                        st.win_y = p.y;
                    }
                }
                IpcMessage::Activate => {
                    set_no_activate(hwnd, false);
                    unsafe {
                        SetForegroundWindow(hwnd);
                    }
                    window.set_focus();
                }
                IpcMessage::Deactivate => {
                    if !is_dragging.load(Ordering::SeqCst) {
                        let mut st = hit_state.lock().unwrap();
                        st.force_interactive = false;
                    }
                    set_no_activate(hwnd, true);
                    reassert_topmost(hwnd);
                }
                IpcMessage::Hide => {
                    {
                        let mut st = hit_state.lock().unwrap();
                        st.visible = false;
                        st.force_interactive = false;
                    }
                    window.set_visible(false);
                }
                IpcMessage::Show => {
                    {
                        let mut st = hit_state.lock().unwrap();
                        st.visible = true;
                    }
                    window.set_visible(true);
                    reassert_topmost(hwnd);
                }
                IpcMessage::ResetPos => {
                    let size = window.outer_size();
                    let pos = default_bottom_right_position(&window, size);
                    window.set_visible(true);
                    window.set_outer_position(pos);
                    {
                        let mut st = hit_state.lock().unwrap();
                        st.visible = true;
                        st.win_x = pos.x;
                        st.win_y = pos.y;
                    }
                    reassert_topmost(hwnd);
                    persist_window_anchor(&window);
                }
                IpcMessage::Quit => {
                    *control_flow = ControlFlow::Exit;
                }
            },
            Event::WindowEvent {
                event: WindowEvent::Moved(pos),
                ..
            } => {
                {
                    let mut st = hit_state.lock().unwrap();
                    st.win_x = pos.x;
                    st.win_y = pos.y;
                }
                if last_move_save.elapsed() > Duration::from_millis(120) {
                    persist_window_anchor(&window);
                    last_move_save = Instant::now();
                }
                let docked = is_edge_docked(&window);
                if docked != last_docked {
                    last_docked = docked;
                    let _ = webview.evaluate_script(&format!(
                        "window.__fcSetEdgeDocked && window.__fcSetEdgeDocked({docked});"
                    ));
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                persist_window_anchor(&window);
                *control_flow = ControlFlow::Exit;
            }
            _ => {}
        }
    });
}
