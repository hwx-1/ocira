use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, RunEvent, WebviewBuilder, WebviewUrl, WindowEvent,
};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use tokio::sync::oneshot;

/// 本机引擎（Agent Daemon）状态。
/// 引擎由桌面端自己拉起，走 stdio 传输：请求写 stdin、响应与事件读 stdout，
/// 全程不监听端口，也不需要单实例端口守卫（引擎侧用 engine.lock 兜底）。
struct EngineState {
    child: Mutex<Option<CommandChild>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    alive: Mutex<bool>,
}

impl Default for EngineState {
    fn default() -> Self {
        Self {
            child: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(0),
            alive: Mutex::new(false),
        }
    }
}

fn set_alive(app: &AppHandle, alive: bool) {
    let state = app.state::<EngineState>();
    *state.alive.lock().unwrap() = alive;
}

fn reject_all_pending(app: &AppHandle, reason: &str) {
    let state = app.state::<EngineState>();
    let mut pending = state.pending.lock().unwrap();
    for (_, sender) in pending.drain() {
        let _ = sender.send(Err(reason.to_string()));
    }
}

/// 处理引擎 stdout 的一行：JSON-RPC 响应按 id 回填，daemon.event 转发给前端。
fn handle_engine_line(app: &AppHandle, line: &str) {
    let line = line.trim();
    if line.is_empty() {
        return;
    }
    let Ok(msg) = serde_json::from_str::<Value>(line) else {
        // 协议外的输出不应出现（stdout 已专用于 RPC），保留日志便于排查
        eprintln!("[engine:stdout] {line}");
        return;
    };

    if msg.get("method").and_then(Value::as_str) == Some("daemon.event") {
        let payload = msg.get("params").cloned().unwrap_or(Value::Null);
        if std::env::var("MYAGENT_RPC_TRACE").is_ok() {
            eprintln!("[engine:event] {payload}");
        }
        // Tauri 事件名不允许点号，统一用连字符
        let _ = app.emit("daemon-event", payload);
        return;
    }

    let Some(id) = msg.get("id").and_then(Value::as_u64) else {
        return;
    };
    let state = app.state::<EngineState>();
    let sender = state.pending.lock().unwrap().remove(&id);
    if let Some(sender) = sender {
        let result = match msg.get("error") {
            Some(err) => Err(err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("引擎调用失败")
                .to_string()),
            None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
        };
        let _ = sender.send(result);
    }
}

/// 拉起引擎子进程（stdio 传输），并把 stdout 流接到事件循环。
fn spawn_engine(app: &AppHandle) -> Result<(), String> {
    let app_version = app.package_info().version.to_string();
    let command = app
        .shell()
        .sidecar("agent-daemon")
        .map_err(|e| format!("未找到内置引擎: {e}"))?;
    let command = command
        .env("MYAGENT_TRANSPORT", "stdio")
        .env("MYAGENT_APP_VERSION", app_version);

    let (mut rx, child) = command.spawn().map_err(|e| format!("引擎拉起失败: {e}"))?;
    {
        let state = app.state::<EngineState>();
        *state.child.lock().unwrap() = Some(child);
        *state.alive.lock().unwrap() = true;
    }

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    handle_engine_line(&handle, &String::from_utf8_lossy(&bytes));
                }
                CommandEvent::Stderr(bytes) => {
                    eprintln!("[engine] {}", String::from_utf8_lossy(&bytes).trim_end());
                }
                CommandEvent::Error(err) => {
                    eprintln!("[engine] 进程错误: {err}");
                }
                CommandEvent::Terminated(payload) => {
                    set_alive(&handle, false);
                    reject_all_pending(&handle, "本机引擎已退出");
                    let _ = handle.emit(
                        "daemon-state",
                        json!({ "state": "closed", "code": payload.code }),
                    );
                    eprintln!("[engine] 进程退出: code={:?}", payload.code);
                }
                _ => {}
            }
        }
    });

    Ok(())
}

fn stop_engine(app: &AppHandle) {
    let state = app.state::<EngineState>();
    if let Some(child) = state.child.lock().unwrap().take() {
        let _ = child.kill();
    }
    set_alive(app, false);
    reject_all_pending(app, "本机引擎已停止");
}

/// 前端统一入口：一次 JSON-RPC 调用（替代原先的 ws://127.0.0.1:9527）
#[tauri::command]
async fn daemon_rpc(
    app: AppHandle,
    state: tauri::State<'_, EngineState>,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    let id = state.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    if std::env::var("MYAGENT_RPC_TRACE").is_ok() {
        eprintln!("[engine:rpc] {method}");
    }
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params.unwrap_or_else(|| json!({}))
    });

    let (tx, rx) = oneshot::channel();
    state.pending.lock().unwrap().insert(id, tx);
    {
        let mut guard = state.child.lock().unwrap();
        let child = guard.as_mut().ok_or_else(|| "本机引擎未运行".to_string())?;
        child
            .write(format!("{payload}\n").as_bytes())
            .map_err(|e| format!("写入引擎失败: {e}"))?;
    }

    match tokio::time::timeout(Duration::from_secs(120), rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("本机引擎连接已断开".to_string()),
        Err(_) => {
            state.pending.lock().unwrap().remove(&id);
            let _ = app.emit("daemon-state", json!({ "state": "timeout" }));
            Err("引擎响应超时".to_string())
        }
    }
}

/// 引擎是否在运行（前端建立连接态时查询）
#[tauri::command]
fn daemon_state(state: tauri::State<'_, EngineState>) -> String {
    let alive = *state.alive.lock().unwrap();
    if std::env::var("MYAGENT_RPC_TRACE").is_ok() {
        eprintln!("[engine:state] alive={alive}");
    }
    if alive {
        "open".to_string()
    } else {
        "closed".to_string()
    }
}

/// 前端「重试连接」：重启引擎子进程
#[tauri::command]
fn daemon_restart(app: AppHandle) -> Result<(), String> {
    stop_engine(&app);
    spawn_engine(&app)
}

/// 前端诊断日志出口（webview 控制台在发行版不可见，统一转到终端）
#[tauri::command]
fn daemon_log(message: String) {
    eprintln!("[ui] {message}");
}

// ---------- 内置浏览器：主窗口内的子 webview ----------

/// 子 webview 的安全策略（来自设置页「浏览器」，由前端从引擎设置读取后传入）
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserOptions {
    /// 允许的域名（留空 = 不限制）；命中黑名单优先拦截
    allowed_domains: Vec<String>,
    blocked_domains: Vec<String>,
    enable_javascript: bool,
    allow_downloads: bool,
    allow_popups: bool,
}

fn host_of(url: &tauri::Url) -> String {
    url.host_str().unwrap_or("").to_lowercase()
}

fn domain_matches(host: &str, pattern: &str) -> bool {
    let p = pattern.trim().trim_start_matches('.').to_lowercase();
    if p.is_empty() {
        return false;
    }
    host == p || host.ends_with(&format!(".{p}"))
}

/// 导航放行判定：黑名单优先；白名单非空时必须命中
fn navigation_allowed(url: &tauri::Url, options: &BrowserOptions) -> bool {
    let scheme = url.scheme();
    if scheme != "http" && scheme != "https" {
        return false;
    }
    let host = host_of(url);
    if options.blocked_domains.iter().any(|d| domain_matches(&host, d)) {
        return false;
    }
    if options.allowed_domains.is_empty() {
        return true;
    }
    options.allowed_domains.iter().any(|d| domain_matches(&host, d))
}

fn parse_url(raw: &str, options: &BrowserOptions) -> Result<tauri::Url, String> {
    let trimmed = raw.trim();
    let normalized = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let url: tauri::Url = normalized
        .parse()
        .map_err(|e| format!("非法地址: {e}"))?;
    if !navigation_allowed(&url, options) {
        return Err(format!("地址被浏览器安全策略拦截: {url}"));
    }
    Ok(url)
}

fn emit_browser_event(app: &AppHandle, label: &str, payload: Value) {
    let _ = app.emit(
        "browser-event",
        json!({ "label": label, "event": payload }),
    );
}

/// 允许下载时给一个确定的文件名，避免 WebView 默认落到不可写目录；
/// 真实保存对话框 / 下载管理可在后续扩展，当前统一放 ~/Downloads/Ocira。
fn browser_download_destination(url: &tauri::Url) -> std::path::PathBuf {
    let dir = dirs::download_dir()
        .unwrap_or_else(|| std::env::temp_dir())
        .join("Ocira");
    let _ = std::fs::create_dir_all(&dir);
    let raw_name = url
        .path_segments()
        .and_then(|mut segments| segments.next_back())
        .map(|name| {
            name.split('?')
                .next()
                .unwrap_or(name)
                .chars()
                // Windows 文件名保留字符与控制字符统一替换掉。
                .filter(|c| !matches!(c, '/' | '\\' | '\0' | '<' | '>' | ':' | '"' | '|' | '?' | '*') && !c.is_control())
                .collect::<String>()
                .trim()
                .trim_matches('.')
                .to_string()
        })
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "download".to_string());
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    dir.join(format!("{stamp}-{raw_name}"))
}

/// 在主窗口里开一个子 webview（内置浏览器 pane）
#[tauri::command]
fn browser_open(
    app: AppHandle,
    label: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    options: BrowserOptions,
) -> Result<(), String> {
    if app.get_webview(&label).is_some() {
        return Err(format!("浏览器面板已存在: {label}"));
    }
    let window = app.get_window("main").ok_or("主窗口不存在")?;
    let target = parse_url(&url, &options)?;

    let nav_options = options.clone();
    let download_options = options.clone();
    let popup_options = options.clone();
    let page_app = app.clone();
    let page_label = label.clone();
    let download_app = app.clone();
    let download_label = label.clone();
    let mut builder = WebviewBuilder::new(&label, WebviewUrl::External(target))
        .on_navigation(move |next| {
            let allowed = navigation_allowed(next, &nav_options);
            if !allowed {
                emit_browser_event(
                    &app,
                    &label,
                    json!({ "type": "blocked", "url": next.to_string() }),
                );
            }
            allowed
        })
        .on_page_load(move |_webview, payload| {
            let url = payload.url().to_string();
            match payload.event() {
                PageLoadEvent::Started => emit_browser_event(
                    &page_app,
                    &page_label,
                    json!({ "type": "loadStarted", "url": url }),
                ),
                PageLoadEvent::Finished => emit_browser_event(
                    &page_app,
                    &page_label,
                    json!({ "type": "loadFinished", "url": url }),
                ),
            }
        })
        .on_download(move |webview, event| match event {
            DownloadEvent::Requested { url, destination } => {
                if !download_options.allow_downloads {
                    emit_browser_event(
                        &download_app,
                        &download_label,
                        json!({ "type": "downloadBlocked", "url": url.to_string() }),
                    );
                    return false;
                }
                // Blob 下载没有普通主机名：只允许由当前页面同源创建的 blob URL。
                let permitted = if url.scheme() == "blob" {
                    let blob_origin = url
                        .as_str()
                        .strip_prefix("blob:")
                        .and_then(|raw| raw.parse::<tauri::Url>().ok());
                    match (webview.url(), blob_origin) {
                        (Ok(current), Some(blob_url)) => current.origin() == blob_url.origin(),
                        _ => false,
                    }
                } else {
                    navigation_allowed(&url, &download_options)
                };
                if !permitted {
                    emit_browser_event(
                        &download_app,
                        &download_label,
                        json!({ "type": "downloadBlocked", "url": url.to_string() }),
                    );
                    return false;
                }
                *destination = browser_download_destination(&url);
                true
            }
            DownloadEvent::Finished { url, path, success } => {
                emit_browser_event(
                    &download_app,
                    &download_label,
                    json!({
                        "type": "downloadFinished",
                        "url": url.to_string(),
                        "path": path.map(|p| p.to_string_lossy().to_string()),
                        "success": success
                    }),
                );
                true
            }
            _ => true,
        })
        .on_new_window(move |next, _features| {
            if popup_options.allow_popups && navigation_allowed(&next, &popup_options) {
                NewWindowResponse::Allow
            } else {
                NewWindowResponse::Deny
            }
        });
    if !options.enable_javascript {
        builder = builder.disable_javascript();
    }

    window
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(width.max(1.0), height.max(1.0)),
        )
        .map_err(|e| format!("创建浏览器面板失败: {e}"))?;
    // 新建的子 webview 默认可能夺走主窗口焦点；位置同步后由前端决定是否聚焦。
    Ok(())
}

/// 跟随布局调整子 webview 的位置与尺寸（逻辑像素）
#[tauri::command]
fn browser_set_bounds(app: AppHandle, label: String, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    let webview = app.get_webview(&label).ok_or_else(|| format!("浏览器面板不存在: {label}"))?;
    webview
        .set_position(LogicalPosition::new(x, y))
        .map_err(|e| format!("设置位置失败: {e}"))?;
    webview
        .set_size(LogicalSize::new(width.max(1.0), height.max(1.0)))
        .map_err(|e| format!("设置尺寸失败: {e}"))?;
    Ok(())
}

/// 标签切走 / 弹窗遮挡时把子 webview 挪出可视区（Webview 没有 set_visible，用位置 + 尺寸模拟隐藏）
#[tauri::command]
fn browser_set_visible(app: AppHandle, label: String, visible: bool) -> Result<(), String> {
    if visible {
        // 恢复可见由前端紧接着调用 browser_set_bounds 传回真实矩形
        return Ok(());
    }
    let webview = app.get_webview(&label).ok_or_else(|| format!("浏览器面板不存在: {label}"))?;
    webview
        .set_position(LogicalPosition::new(-10_000.0, -10_000.0))
        .map_err(|e| format!("隐藏失败: {e}"))?;
    webview
        .set_size(LogicalSize::new(1.0, 1.0))
        .map_err(|e| format!("隐藏失败: {e}"))?;
    Ok(())
}

#[tauri::command]
fn browser_navigate(app: AppHandle, label: String, url: String, options: BrowserOptions) -> Result<(), String> {
    let webview = app.get_webview(&label).ok_or_else(|| format!("浏览器面板不存在: {label}"))?;
    let target = parse_url(&url, &options)?;
    webview.navigate(target).map_err(|e| format!("导航失败: {e}"))
}

#[tauri::command]
fn browser_reload(app: AppHandle, label: String) -> Result<(), String> {
    let webview = app.get_webview(&label).ok_or_else(|| format!("浏览器面板不存在: {label}"))?;
    webview.reload().map_err(|e| format!("刷新失败: {e}"))
}

#[tauri::command]
fn browser_history(app: AppHandle, label: String, direction: String) -> Result<(), String> {
    let webview = app.get_webview(&label).ok_or_else(|| format!("浏览器面板不存在: {label}"))?;
    let script = match direction.as_str() {
        "back" => "window.history.back()",
        "forward" => "window.history.forward()",
        "stop" => "window.stop()",
        _ => return Err(format!("未知历史操作: {direction}")),
    };
    webview.eval(script).map_err(|e| format!("操作失败: {e}"))
}

#[tauri::command]
fn browser_focus(app: AppHandle, label: String) -> Result<(), String> {
    let webview = app.get_webview(&label).ok_or_else(|| format!("浏览器面板不存在: {label}"))?;
    webview.set_focus().map_err(|e| format!("聚焦失败: {e}"))
}

#[tauri::command]
fn browser_close(app: AppHandle, label: String) -> Result<(), String> {
    if let Some(webview) = app.get_webview(&label) {
        webview.close().map_err(|e| format!("关闭浏览器面板失败: {e}"))?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(EngineState::default())
        .invoke_handler(tauri::generate_handler![
            daemon_rpc,
            daemon_state,
            daemon_restart,
            daemon_log,
            browser_open,
            browser_set_bounds,
            browser_set_visible,
            browser_navigate,
            browser_reload,
            browser_history,
            browser_focus,
            browser_close
        ])
        .setup(|app| {
            // 1. 拉起本机引擎（stdio，零端口）；失败不阻塞界面，前端会显示离线态并可重试
            if let Err(err) = spawn_engine(&app.handle().clone()) {
                println!("[Tauri] {err}");
            }

            // 2. 创建系统托盘菜单（macOS 顶部状态栏 / Windows 右下角托盘）
            let show_i = MenuItem::with_id(app, "show", "打开 Ocira 面板", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "彻底退出（含本机引擎）", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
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
                        // 彻底退出前优雅清理引擎子进程
                        stop_engine(app);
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
        // 3. 拦截窗口关闭按钮：隐藏至系统托盘而不杀死本机 Agent 引擎
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // 4. 应用真正退出时回收引擎，避免残留子进程
    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            stop_engine(app_handle);
        }
    });
}
