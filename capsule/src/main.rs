#![windows_subsystem = "windows"]

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use tao::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Window, WindowBuilder};
use wry::{WebContext, WebViewBuilder};

use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS, HWND};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, VK_SPACE,
};

extern "system" {
    fn CreateMutexW(
        lp_mutex_attributes: *const core::ffi::c_void,
        b_initial_owner: i32,
        lp_name: *const u16,
    ) -> isize;
}
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetMessageW, GetWindowLongPtrW, SetForegroundWindow, SetWindowLongPtrW, SetWindowPos,
    GWL_EXSTYLE, HWND_TOPMOST, MSG, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
    WM_HOTKEY, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};

const BRIDGE_PORT: u16 = 19222;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const HOTKEY_ID: i32 = 0xFC30;
const EDGE_THRESHOLD_PX: i32 = 20;

#[derive(Debug, Clone)]
enum UserEvent {
    HotkeyPressed,
    Ipc(IpcMessage),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum IpcMessage {
    StartDrag,
    Resize {
        width: f64,
        height: f64,
        #[allow(dead_code)]
        mode: Option<String>,
        anchor: Option<String>,
    },
    Activate,
    Deactivate,
    Hide,
    Show,
    ResetPos,
    Quit,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SavedState {
    anchor_right: Option<i32>,
    anchor_bottom: Option<i32>,
    monitor_x: Option<i32>,
    monitor_y: Option<i32>,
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
        // Keep handle alive for process lifetime
        true
    }
}

fn set_no_activate(hwnd: HWND, no_activate: bool) {
    unsafe {
        let cur = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let mut next = cur | (WS_EX_TOOLWINDOW as isize);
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
        let margin_x = (20.0 * scale) as i32;
        let margin_y = (58.0 * scale) as i32;
        let x = m_pos.x + (m_size.width as i32) - (win_size.width as i32) - margin_x;
        let y = m_pos.y + (m_size.height as i32) - (win_size.height as i32) - margin_y;
        return PhysicalPosition::new(x, y);
    }
    PhysicalPosition::new(1000, 620)
}

fn clamp_to_monitor(
    window: &Window,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
) -> PhysicalPosition<i32> {
    if let Some(monitor) = window.current_monitor().or_else(|| window.primary_monitor()) {
        let m_pos = monitor.position();
        let m_size = monitor.size();
        let min_x = m_pos.x - 6;
        let min_y = m_pos.y;
        let max_x = m_pos.x + (m_size.width as i32) - (size.width as i32) + 6;
        let max_y = m_pos.y + (m_size.height as i32) - (size.height as i32) + 6;
        let x = pos.x.clamp(min_x, max_x.max(min_x));
        let y = pos.y.clamp(min_y, max_y.max(min_y));
        return PhysicalPosition::new(x, y);
    }
    pos
}

fn is_edge_docked(window: &Window) -> bool {
    let Ok(pos) = window.outer_position() else { return false };
    let size = window.outer_size();
    let Some(monitor) = window.current_monitor().or_else(|| window.primary_monitor()) else {
        return false;
    };
    let m_pos = monitor.position();
    let m_size = monitor.size();
    let dist_left = (pos.x - m_pos.x).abs();
    let dist_right = ((m_pos.x + m_size.width as i32) - (pos.x + size.width as i32)).abs();
    let dist_top = (pos.y - m_pos.y).abs();
    let dist_bottom = ((m_pos.y + m_size.height as i32) - (pos.y + size.height as i32)).abs();
    dist_left <= EDGE_THRESHOLD_PX
        || dist_right <= EDGE_THRESHOLD_PX
        || dist_top <= EDGE_THRESHOLD_PX
        || dist_bottom <= EDGE_THRESHOLD_PX
}

fn persist_window_anchor(window: &Window) {
    if let Ok(pos) = window.outer_position() {
        let size = window.outer_size();
        let mut st = SavedState {
            anchor_right: Some(pos.x + size.width as i32),
            anchor_bottom: Some(pos.y + size.height as i32),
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

fn spawn_hotkey_thread(proxy: tao::event_loop::EventLoopProxy<UserEvent>) -> String {
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    thread::spawn(move || unsafe {
        // Primary: Alt + Space; Fallback: Ctrl + Shift + Space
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
        .with_inner_size(LogicalSize::new(104.0, 46.0))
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

    // Restore position or place cleanly at bottom-right
    let initial_size = window.outer_size();
    let saved = load_saved_state();
    let initial_pos = match (saved.anchor_right, saved.anchor_bottom) {
        (Some(ar), Some(ab)) => {
            let candidate = PhysicalPosition::new(
                ar - initial_size.width as i32,
                ab - initial_size.height as i32,
            );
            clamp_to_monitor(&window, candidate, initial_size)
        }
        _ => default_bottom_right_position(&window, initial_size),
    };
    window.set_outer_position(initial_pos);
    reassert_topmost(hwnd);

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
    let mut is_resizing_programmatically = false;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::UserEvent(UserEvent::HotkeyPressed) => {
                window.set_visible(true);
                set_no_activate(hwnd, false);
                unsafe {
                    SetForegroundWindow(hwnd);
                }
                window.set_focus();
                let _ = webview.evaluate_script("window.__fcOnHotkey && window.__fcOnHotkey();");
            }
            Event::UserEvent(UserEvent::Ipc(msg)) => match msg {
                IpcMessage::StartDrag => {
                    let _ = window.drag_window();
                }
                IpcMessage::Resize { width, height, anchor, .. } => {
                    let scale = window.scale_factor();
                    let new_w = (width.clamp(104.0, 560.0) * scale).round() as u32;
                    let new_h = (height.clamp(46.0, 380.0) * scale).round() as u32;
                    let old_pos = window.outer_position().unwrap_or(PhysicalPosition::new(0, 0));
                    let old_size = window.outer_size();

                    let anchor_top = matches!(anchor.as_deref(), Some("top"));
                    let anchor_right = old_pos.x + old_size.width as i32;
                    let next_x = anchor_right - new_w as i32;
                    let next_y = if anchor_top {
                        old_pos.y
                    } else {
                        let anchor_bottom = old_pos.y + old_size.height as i32;
                        anchor_bottom - new_h as i32
                    };

                    let target_pos = clamp_to_monitor(
                        &window,
                        PhysicalPosition::new(next_x, next_y),
                        PhysicalSize::new(new_w, new_h),
                    );

                    is_resizing_programmatically = true;
                    window.set_inner_size(PhysicalSize::new(new_w, new_h));
                    window.set_outer_position(target_pos);
                    reassert_topmost(hwnd);
                    is_resizing_programmatically = false;
                }
                IpcMessage::Activate => {
                    set_no_activate(hwnd, false);
                    unsafe {
                        SetForegroundWindow(hwnd);
                    }
                    window.set_focus();
                }
                IpcMessage::Deactivate => {
                    set_no_activate(hwnd, true);
                    reassert_topmost(hwnd);
                }
                IpcMessage::Hide => {
                    window.set_visible(false);
                }
                IpcMessage::Show => {
                    window.set_visible(true);
                    reassert_topmost(hwnd);
                }
                IpcMessage::ResetPos => {
                    let size = window.outer_size();
                    let pos = default_bottom_right_position(&window, size);
                    window.set_visible(true);
                    window.set_outer_position(pos);
                    reassert_topmost(hwnd);
                    persist_window_anchor(&window);
                }
                IpcMessage::Quit => {
                    *control_flow = ControlFlow::Exit;
                }
            },
            Event::WindowEvent {
                event: WindowEvent::Moved(_),
                ..
            } => {
                if !is_resizing_programmatically {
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
