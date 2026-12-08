use std::net::{SocketAddr, TcpStream};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WindowEvent,
};
use tauri_plugin_shell::{process::CommandChild, ShellExt};

// FIX: 原 struct SidecarState(Mutex<Option>); 缺 Option 泛型，已改为 Option<CommandChild>
struct SidecarState(Mutex<Option<CommandChild>>);

/// 探测本机是否已有 daemon 在监听（launchd 服务化实例或另一个桌面端进程）。
/// 已有实例则复用，避免重复拉起 sidecar 造成端口冲突。
fn daemon_already_running() -> bool {
    let port: u16 = std::env::var("DAEMON_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(9527);
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(400)).is_ok()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_http::init())
        .manage(SidecarState(Mutex::new(None)))
        .setup(|app| {
            // 1. 启动后台 Agent Daemon Sidecar 守护进程（若已有服务化实例在监听则直接复用）
            if daemon_already_running() {
                println!("[Tauri] 检测到已有 Agent Daemon 在运行（launchd 服务或其他实例），直接复用");
            } else if let Ok(sidecar_cmd) = app.shell().sidecar("agent-daemon") {
                if let Ok((_rx, child)) = sidecar_cmd.spawn() {
                    // FIX: 原 app.state::(); 缺泛型，已改为 app.state::<SidecarState>()
                    let state = app.state::<SidecarState>();
                    *state.0.lock().unwrap() = Some(child);
                    println!("[Tauri] Agent Daemon Sidecar 已在后台成功拉起");
                }
            }

            // 2. 创建系统托盘菜单（macOS 顶部状态栏 / Windows 右下角托盘）
            let show_i = MenuItem::with_id(app, "show", "打开 MyAgent 面板", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "彻底退出后台引擎", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let _tray = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "quit" => {
                        // 彻底退出前优雅清理 Sidecar 子进程
                        let state = app.state::<SidecarState>();
                        let mut guard = state.0.lock().unwrap();
                        if let Some(child) = guard.take() {
                            let _ = child.kill();
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        // 3. 拦截窗口关闭按钮：隐藏至系统托盘而不杀死后台 Agent 引擎
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
