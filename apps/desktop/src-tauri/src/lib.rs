mod app_relaunch;
mod engine_startup;
mod platform;
mod update_download;
mod window_state;

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use tauri_plugin_dialog::DialogExt;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize,
    RunEvent, WebviewBuilder, WebviewUrl, WebviewWindow, WindowEvent,
};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use tokio::sync::oneshot;

use window_state::{
    parse_state, resolve_normal_bounds, resolve_placement, serialize_state, MonitorInfo, Placement,
    SavedWindowState, DEFAULT_WINDOW_SIZE, MIN_WINDOW_SIZE,
};

const MAX_AUTO_RESTARTS: u32 = 5;
const MAX_LOG_LINES: usize = 120;
const HEALTHY_RESET_SECS: u64 = 15;
const MAX_DEEP_LINK_LEN: usize = 16_384;
const MAX_PENDING_DEEP_LINKS: usize = 16;

#[derive(Default)]
struct PendingDeepLinks(Mutex<VecDeque<String>>);

fn is_supported_mcp_deep_link(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_DEEP_LINK_LEN {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("ocira://")
        || lower.starts_with("myagent://")
        || lower.starts_with("cursor://")
        || lower.starts_with("vscode:mcp/")
        || lower.starts_with("vscode-insiders:mcp/")
}

impl PendingDeepLinks {
    fn push(&self, raw: &str) -> Option<String> {
        if !is_supported_mcp_deep_link(raw) {
            return None;
        }
        let cleaned = raw.trim().to_string();
        if let Ok(mut queue) = self.0.lock() {
            while queue.len() >= MAX_PENDING_DEEP_LINKS {
                queue.pop_front();
            }
            if !queue.iter().any(|existing| existing == &cleaned) {
                queue.push_back(cleaned.clone());
            }
        }
        Some(cleaned)
    }

    fn drain(&self) -> Vec<String> {
        self.0
            .lock()
            .map(|mut queue| queue.drain(..).collect())
            .unwrap_or_default()
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn dispatch_deep_link(app_handle: &AppHandle, raw: &str) {
    let Some(url) = app_handle.state::<PendingDeepLinks>().push(raw) else {
        return;
    };
    if let Some(window) = app_handle.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
    }
    let _ = app_handle.emit("ocira://deep-link", json!({ "url": url }));
}

#[tauri::command]
fn take_pending_deep_links(state: tauri::State<'_, PendingDeepLinks>) -> Vec<String> {
    state.drain()
}

/// 本机引擎（Agent Daemon）状态。
/// 引擎由桌面端自己拉起，走 stdio 传输：请求写 stdin、响应与事件读 stdout，
/// 全程不监听端口，也不需要单实例端口守卫（引擎侧用 engine.lock 兜底）。
struct EngineState {
    // Serialize generation validation + state transitions. Never held over an await.
    lifecycle: Mutex<()>,
    child: Mutex<Option<CommandChild>>,
    child_pid: Mutex<Option<u32>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, Value>>>>,
    next_id: AtomicU64,
    alive: Mutex<bool>,
    readiness: Mutex<engine_startup::Readiness>,
    /// 引擎生命周期代次：每次拉起或停止递增，防止旧子进程的 Terminated 误伤新实例
    generation: AtomicU64,
    /// 应用退出中：置 true 后不再自动重启
    shutting_down: AtomicBool,
    /// 连续异常退出次数（达到 MAX_AUTO_RESTARTS 触发熔断，进入 failed）
    restart_attempts: AtomicU32,
    /// 当前阶段：starting | restarting | open | failed | closed
    phase: Mutex<String>,
    /// 最近一次固定错误提示（不包含原始 stderr）
    last_error: Mutex<Option<String>>,
    diagnostic: Mutex<Option<&'static str>>,
    exit_code: Mutex<Option<i32>>,
    /// 引擎 stderr 与宿主生命周期日志环形缓冲（供离线页「查看引擎日志」展示）
    logs: Mutex<VecDeque<String>>,
}

impl Default for EngineState {
    fn default() -> Self {
        Self {
            lifecycle: Mutex::new(()),
            child: Mutex::new(None),
            child_pid: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(0),
            alive: Mutex::new(false),
            readiness: Mutex::new(engine_startup::Readiness::default()),
            generation: AtomicU64::new(0),
            shutting_down: AtomicBool::new(false),
            restart_attempts: AtomicU32::new(0),
            phase: Mutex::new("starting".to_string()),
            last_error: Mutex::new(None),
            diagnostic: Mutex::new(None),
            exit_code: Mutex::new(None),
            logs: Mutex::new(VecDeque::with_capacity(MAX_LOG_LINES)),
        }
    }
}

fn push_engine_log(app: &AppHandle, line: impl Into<String>) {
    let text = line.into();
    let trimmed = text.trim_end();
    if trimmed.is_empty() {
        return;
    }
    let state = app.state::<EngineState>();
    let mut logs = state.logs.lock().unwrap();
    if logs.len() >= MAX_LOG_LINES {
        logs.pop_front();
    }
    logs.push_back(trimmed.to_string());
}

fn set_engine_phase(
    app: &AppHandle,
    phase: &str,
    reason: Option<String>,
    attempt: Option<u32>,
    code: Option<i32>,
    diagnostic: Option<&'static str>,
) {
    let state = app.state::<EngineState>();
    *state.phase.lock().unwrap() = phase.to_string();
    *state.diagnostic.lock().unwrap() = diagnostic;
    *state.exit_code.lock().unwrap() = code;
    if let Some(ref msg) = reason {
        *state.last_error.lock().unwrap() = Some(msg.clone());
    } else if phase == "open" || phase == "starting" {
        *state.last_error.lock().unwrap() = None;
    }
    let payload = json!({
        "state": phase,
        "attempt": attempt.unwrap_or_else(|| state.restart_attempts.load(Ordering::SeqCst)),
        "maxAttempts": MAX_AUTO_RESTARTS,
        "code": code,
        "diagnostic": diagnostic,
        "reason": state.last_error.lock().unwrap().clone(),
    });
    let _ = app.emit("daemon-state", payload);
}

fn set_alive(app: &AppHandle, alive: bool) {
    let state = app.state::<EngineState>();
    *state.alive.lock().unwrap() = alive;
}

fn reject_all_pending(app: &AppHandle, reason: &str) {
    let state = app.state::<EngineState>();
    let mut pending = state.pending.lock().unwrap();
    for (_, sender) in pending.drain() {
        let _ = sender.send(Err(transport_error(reason, true)));
    }
}

fn transport_error(message: &str, sent: bool) -> Value {
    json!({
        "code": -32000, "message": message, "source": "transport",
        "acceptance": if sent { "unknown" } else { "not_sent" }, "retryable": !sent
    })
}

fn rpc_outcome(msg: &Value) -> Result<Value, Value> {
    match msg.get("error") {
        Some(error) => Err(error.clone()),
        None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
    }
}

#[test]
fn rpc_error_survives_native_bridge() {
    let error = json!({"code": -32602, "message": "invalid", "data": {"key": 1}, "requestId": "r"});
    assert_eq!(rpc_outcome(&json!({"error": error})), Err(error));
    assert_eq!(transport_error("timeout", true)["acceptance"], "unknown");
    assert_eq!(transport_error("not ready", false)["acceptance"], "not_sent");
}

// Native sign-in only uses a human-readable diagnostic.
async fn call_engine_rpc(
    app: &AppHandle, method: &str, params: Value, timeout: Duration,
) -> Result<Value, String> {
    engine_request(app, method, params, timeout).await.map_err(|error|
        error["message"].as_str().unwrap_or("引擎调用失败").to_owned())
}

type EngineReply = oneshot::Receiver<Result<Value, Value>>;

fn send_engine_request(
    state: &EngineState, generation: u64, method: &str, params: Value,
) -> Result<(u64, EngineReply), Value> {
    if method != "system.ping" && !*state.alive.lock().unwrap() {
        return Err(transport_error("本机引擎尚未就绪，本次请求未发送", false));
    }
    let id = state.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params
    });

    let (tx, rx) = oneshot::channel();
    state.pending.lock().unwrap().insert(id, tx);
    {
        let mut guard = state.child.lock().unwrap();
        if state.generation.load(Ordering::SeqCst) != generation {
            state.pending.lock().unwrap().remove(&id);
            return Err(transport_error("引擎已重新启动，本次请求未发送", false));
        }
        let Some(child) = guard.as_mut() else {
            state.pending.lock().unwrap().remove(&id);
            return Err(transport_error("本机引擎未运行", false));
        };
        if let Err(e) = child.write(format!("{payload}\n").as_bytes()) {
            state.pending.lock().unwrap().remove(&id);
            return Err(transport_error(&format!("写入引擎失败: {e}"), true));
        }
    }

    Ok((id, rx))
}

async fn engine_request(
    app: &AppHandle, method: &str, params: Value, timeout: Duration,
) -> Result<Value, Value> {
    let state = app.state::<EngineState>();
    let generation = state.generation.load(Ordering::SeqCst);
    let (id, rx) = send_engine_request(&state, generation, method, params)?;
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(transport_error("本机引擎连接已断开", true)),
        Err(_) => {
            state.pending.lock().unwrap().remove(&id);
            Err(transport_error("引擎响应超时", true))
        }
    }
}

/// Keep exactly one ping in the pipe until the child answers or is stopped.
/// The idle deadline controls the retry UI, not the lifetime of the receiver.
async fn wait_for_ping(
    mut reply: EngineReply,
    mut check_idle: impl FnMut() -> Duration,
) -> bool {
    let result = loop {
        let remaining = check_idle();
        if remaining.is_zero() {
            break reply.await;
        }
        if let Ok(result) = tokio::time::timeout(remaining, &mut reply).await {
            break result;
        }
    };
    matches!(result, Ok(Ok(value)) if value["status"].as_str() == Some("alive"))
}

// Called under lifecycle so a manual retry or child exit always wins over an old reply.
fn current_probe(state: &EngineState, gen: u64) -> bool {
    state.generation.load(Ordering::SeqCst) == gen
        && !state.shutting_down.load(Ordering::SeqCst)
        && state.child.lock().unwrap().is_some()
        && !*state.alive.lock().unwrap()
}

fn spawn_ready_probe(app: AppHandle, gen: u64) {
    tauri::async_runtime::spawn(async move {
        let started = Instant::now();
        let state = app.state::<EngineState>();
        let fail = |diagnostic: &'static str, msg: &str| {
            push_engine_log(&app, format!("[host] stage=host.ping phase=failed category={diagnostic} elapsedMs={}", started.elapsed().as_millis()));
            set_engine_phase(&app, "failed", Some(msg.to_string()), None, None, Some(diagnostic));
        };
        let reply = {
            let _guard = state.lifecycle.lock().unwrap();
            if !current_probe(&state, gen) {
                return;
            }
            push_engine_log(&app, format!("[host] stage=host.ping phase=begin idleMs={}", engine_startup::READY_IDLE.as_millis()));
            match send_engine_request(&state, gen, "system.ping", json!({})) {
                Ok((_, reply)) => reply,
                Err(_) => {
                    fail("startup_failed", "无法向本机引擎发送就绪握手");
                    return;
                }
            }
        };

        let alive = wait_for_ping(reply, || {
            let _guard = state.lifecycle.lock().unwrap();
            if !current_probe(&state, gen) {
                // stop_engine_locked / Terminated also settles the pending request.
                return Duration::ZERO;
            }
            let remaining = state.readiness.lock().unwrap().remaining(started, Instant::now());
            if remaining.is_zero() {
                fail("handshake_timeout", "引擎连续 25 秒没有初始化进度或就绪响应");
            }
            remaining
        }).await;

        let _guard = state.lifecycle.lock().unwrap();
        if !current_probe(&state, gen) {
            return;
        }
        if !alive {
            fail("handshake_invalid", "引擎就绪握手返回不兼容的响应");
            return;
        }
        set_alive(&app, true);
        push_engine_log(&app, format!("[host] stage=host.ping phase=ok elapsedMs={}", started.elapsed().as_millis()));
        set_engine_phase(&app, "open", None, None, None, None);

        // 稳定运行 15 秒后重置连续重启计数，避免数小时后偶发崩溃直接熔断
        let stable_app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(HEALTHY_RESET_SECS)).await;
            let s = stable_app.state::<EngineState>();
            let _guard = s.lifecycle.lock().unwrap();
            if s.generation.load(Ordering::SeqCst) == gen && *s.alive.lock().unwrap() {
                s.restart_attempts.store(0, Ordering::SeqCst);
            }
        });
    });
}

/// 处理引擎 stdout 的一行：JSON-RPC 响应按 id 回填，daemon.event 转发给前端。
fn handle_engine_line(app: &AppHandle, line: &str) {
    let line = line.trim();
    if line.is_empty() {
        return;
    }
    let Ok(msg) = serde_json::from_str::<Value>(line) else {
        // 协议外的输出不应出现（stdout 已专用于 RPC），保留日志便于排查
        push_engine_log(app, "[host] 引擎返回无效的协议帧");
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
        let result = rpc_outcome(&msg);
        let _ = sender.send(result);
    }
}

/// 拉起引擎子进程（stdio 传输），接通事件循环、就绪握手与崩溃自动重启。
fn spawn_engine(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<EngineState>();
    let _guard = state.lifecycle.lock().unwrap();
    spawn_engine_locked(app)
}

fn spawn_engine_locked(app: &AppHandle) -> Result<(), String> {
    let started = std::time::Instant::now();
    push_engine_log(app, "[host] stage=host.spawn phase=begin");
    let gen = {
        let state = app.state::<EngineState>();
        *state.readiness.lock().unwrap() = engine_startup::Readiness::default();
        state.generation.fetch_add(1, Ordering::SeqCst) + 1
    };
    let attempt = app.state::<EngineState>().restart_attempts.load(Ordering::SeqCst);
    let starting_phase = if attempt > 0 { "restarting" } else { "starting" };
    set_alive(app, false);
    let (previous_exit, previous_diagnostic) = {
        let state = app.state::<EngineState>();
        let code = *state.exit_code.lock().unwrap();
        let diagnostic = *state.diagnostic.lock().unwrap();
        (code, diagnostic)
    };
    set_engine_phase(app, starting_phase, None, Some(attempt),
        if attempt > 0 { previous_exit } else { None },
        if attempt > 0 { previous_diagnostic } else { None });

    let app_version = app.package_info().version.to_string();
    let command = match app.shell().sidecar("agent-daemon") {
        Ok(cmd) => cmd,
        Err(_) => {
            let msg = "未找到内置引擎".to_string();
            push_engine_log(app, format!("[host] stage=host.spawn phase=failed category=sidecar_missing elapsedMs={}", started.elapsed().as_millis()));
            set_engine_phase(app, "failed", Some(msg.clone()), Some(attempt), None, Some("sidecar_missing"));
            return Err(msg);
        }
    };
    let command = command
        .env("MYAGENT_TRANSPORT", "stdio")
        .env("MYAGENT_APP_VERSION", app_version);

    let (mut rx, child) = match command.spawn() {
        Ok(pair) => pair,
        Err(e) => {
            let msg = "引擎拉起失败".to_string();
            let system_error = e.to_string().to_ascii_lowercase();
            let denied = system_error.contains("permission denied") || system_error.contains("access is denied")
                || (cfg!(windows) && system_error.contains("(os error 5)"))
                || (cfg!(unix) && (system_error.contains("(os error 13)") || system_error.contains("(os error 1)")));
            let diagnostic = if denied {
                "spawn_permission"
            } else {
                "spawn_failed"
            };
            push_engine_log(app, format!("[host] stage=host.spawn phase=failed category={diagnostic} elapsedMs={}", started.elapsed().as_millis()));
            set_engine_phase(app, "failed", Some(msg.clone()), Some(attempt), None, Some(diagnostic));
            return Err(msg);
        }
    };

    push_engine_log(app, format!("[host] stage=host.spawn phase=ok elapsedMs={} gen={gen} attempt={attempt}", started.elapsed().as_millis()));
    {
        let state = app.state::<EngineState>();
        *state.child_pid.lock().unwrap() = Some(child.pid());
        *state.child.lock().unwrap() = Some(child);
    }

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut lock_marker = None;
        while let Some(event) = rx.recv().await {
            let state = handle.state::<EngineState>();
            let _guard = state.lifecycle.lock().unwrap();
            if state.generation.load(Ordering::SeqCst) != gen {
                return;
            }
            match event {
                CommandEvent::Stdout(bytes) => {
                    handle_engine_line(&handle, &String::from_utf8_lossy(&bytes));
                }
                CommandEvent::Stderr(bytes) => {
                    for line in String::from_utf8_lossy(&bytes).lines() {
                        if let Some((safe, signal)) = engine_startup::startup_log(line) {
                            let starting = matches!(state.phase.lock().unwrap().as_str(), "starting" | "restarting");
                            let progress = matches!(signal, engine_startup::Signal::MemoryProgress(_) | engine_startup::Signal::RecoveryProgress(_));
                            let changed = starting && state.readiness.lock().unwrap().observe(signal, Instant::now());
                            if changed {
                                let _ = handle.emit("daemon-state", engine_status(&state));
                            }
                            // Avoid filling the diagnostic ring with progress notifications.
                            if !progress || changed {
                                push_engine_log(&handle, format!("[engine] {safe}"));
                            }
                        } else if let Some(marker) = engine_startup::lock_marker(line) {
                            lock_marker = Some(marker);
                            push_engine_log(&handle, format!("[engine] {marker}"));
                        }
                    }
                }
                CommandEvent::Error(_) => {
                    push_engine_log(&handle, "[host] 引擎进程通信错误");
                }
                CommandEvent::Terminated(payload) => {
                    let was_ready = *state.alive.lock().unwrap();
                    set_alive(&handle, false);
                    *state.child.lock().unwrap() = None;
                    *state.child_pid.lock().unwrap() = None;
                    reject_all_pending(&handle, "本机引擎已退出");
                    let exit_msg = format!("引擎进程已退出（exit code={:?}）", payload.code);
                    let diagnostic = engine_startup::exit_diagnostic(was_ready, payload.code, lock_marker);
                    push_engine_log(&handle, format!("[host] 进程退出: code={:?}", payload.code));
                    eprintln!("[engine] 进程退出: code={:?}", payload.code);

                    if state.shutting_down.load(Ordering::SeqCst) {
                        set_engine_phase(&handle, "closed", None, None, payload.code, None);
                        return;
                    }

                    let attempts = state.restart_attempts.load(Ordering::SeqCst);
                    if engine_startup::can_auto_restart(was_ready, state.shutting_down.load(Ordering::SeqCst), attempts, MAX_AUTO_RESTARTS) {
                        let next_attempt = attempts + 1;
                        state.restart_attempts.store(next_attempt, Ordering::SeqCst);
                        let backoff_ms = (500u64.saturating_mul(1u64 << (next_attempt - 1))).min(8_000);
                        push_engine_log(
                            &handle,
                            format!(
                                "[host] 将在 {backoff_ms}ms 后自动重启引擎（第 {next_attempt}/{MAX_AUTO_RESTARTS} 次）"
                            ),
                        );
                        set_engine_phase(
                            &handle,
                            "restarting",
                            Some(exit_msg),
                            Some(next_attempt),
                            payload.code,
                            Some(diagnostic),
                        );
                        let retry_handle = handle.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                            let s = retry_handle.state::<EngineState>();
                            let _guard = s.lifecycle.lock().unwrap();
                            if s.generation.load(Ordering::SeqCst) != gen
                                || s.shutting_down.load(Ordering::SeqCst)
                            {
                                return;
                            }
                            if let Err(err) = spawn_engine_locked(&retry_handle) {
                                eprintln!("[engine] 自动重启失败: {err}");
                            }
                        });
                    } else {
                        push_engine_log(
                            &handle,
                            format!("[host] category={diagnostic} 已停止自动重启，等待手动重试"),
                        );
                        set_engine_phase(
                            &handle,
                            "failed",
                            Some(exit_msg),
                            Some(attempts),
                            payload.code,
                            Some(diagnostic),
                        );
                    }
                    return;
                }
                _ => {}
            }
        }
    });

    spawn_ready_probe(app.clone(), gen);
    Ok(())
}

fn stop_engine(app: &AppHandle, shutting_down: bool) {
    let _ = stop_engine_returning_pid(app, shutting_down);
}

fn stop_engine_returning_pid(app: &AppHandle, shutting_down: bool) -> Option<u32> {
    let state = app.state::<EngineState>();
    let _guard = state.lifecycle.lock().unwrap();
    stop_engine_locked(app, shutting_down)
}

fn stop_engine_locked(app: &AppHandle, shutting_down: bool) -> Option<u32> {
    let state = app.state::<EngineState>();
    if shutting_down {
        state.shutting_down.store(true, Ordering::SeqCst);
    }
    state.generation.fetch_add(1, Ordering::SeqCst);
    let pid = state.child_pid.lock().unwrap().take();
    if let Some(child) = state.child.lock().unwrap().take() {
        let _ = child.kill();
    }
    set_alive(app, false);
    reject_all_pending(app, "本机引擎已停止");
    pid
}

/// Persist window state and wait briefly for the sidecar engine to release
/// `engine.lock` before `app.exit(0)` hands off to the relaunch helper.
pub(crate) async fn shutdown_for_relaunch(app: &AppHandle) {
    save_window_state_now(app);
    if let Some(pid) = stop_engine_returning_pid(app, true) {
        let _ = tokio::task::spawn_blocking(move || {
            app_relaunch::wait_for_pid_gone(pid, Duration::from_secs(2));
        })
        .await;
    }
}

pub fn maybe_run_relaunch_helper() -> Option<i32> {
    app_relaunch::maybe_run_helper_from_env()
}

/// 前端统一入口：一次 JSON-RPC 调用（替代原先的 ws://127.0.0.1:9527）
#[tauri::command]
async fn daemon_rpc(
    app: AppHandle,
    method: String,
    params: Option<Value>,
) -> Result<Value, Value> {
    if matches!(method.as_str(), "platform.begin" | "platform.complete") {
        return Err(transport_error("请使用桌面 Lark 登录窗口", false));
    }
    if std::env::var("MYAGENT_RPC_TRACE").is_ok() {
        eprintln!("[engine:rpc] {method}");
    }
    // A connection test can include a desktop approval and the first browser OAuth login.
    let timeout = match method.as_str() {
        "bot.mcp.inspect" | "user.mcp.inspect" | "user.mcp.connect" => 245,
        "pluginV2.install" => 210,
        _ => 120,
    };
    engine_request(&app, &method, params.unwrap_or_else(|| json!({})), Duration::from_secs(timeout)).await
}

/// 引擎是否在运行（保留向后兼容）
#[tauri::command]
fn daemon_state(state: tauri::State<'_, EngineState>) -> String {
    let alive = *state.alive.lock().unwrap();
    if std::env::var("MYAGENT_RPC_TRACE").is_ok() {
        eprintln!("[engine:state] alive={alive}");
    }
    if alive {
        "open".to_string()
    } else {
        state.phase.lock().unwrap().clone()
    }
}

/// 引擎详细状态（阶段、自动重启次数、最近一次错误原因）
#[tauri::command]
fn daemon_status(state: tauri::State<'_, EngineState>) -> Value {
    let _guard = state.lifecycle.lock().unwrap();
    engine_status(&state)
}

fn engine_status(state: &EngineState) -> Value {
    let phase = state.phase.lock().unwrap().clone();
    let starting = matches!(phase.as_str(), "starting" | "restarting");
    let readiness = state.readiness.lock().unwrap();
    json!({
        "state": phase,
        "memoryMigration": starting && readiness.migrating(),
        "workspaceRecovery": starting && readiness.recovering(),
        "alive": *state.alive.lock().unwrap(),
        "attempt": state.restart_attempts.load(Ordering::SeqCst),
        "maxAttempts": MAX_AUTO_RESTARTS,
        "reason": state.last_error.lock().unwrap().clone(),
        "code": *state.exit_code.lock().unwrap(),
        "diagnostic": *state.diagnostic.lock().unwrap(),
    })
}

/// 返回最近采集的引擎 stderr 与宿主生命周期日志
#[tauri::command]
fn daemon_logs(state: tauri::State<'_, EngineState>) -> Vec<String> {
    state.logs.lock().unwrap().iter().cloned().collect()
}

/// 前端「重试连接」：重置熔断计数并重启引擎子进程
#[tauri::command]
fn daemon_restart(app: AppHandle) -> Result<(), String> {
    let state = app.state::<EngineState>();
    let _guard = state.lifecycle.lock().unwrap();
    let phase = state.phase.lock().unwrap().clone();
    if !engine_startup::can_retry_manually(&phase, state.shutting_down.load(Ordering::SeqCst)) {
        return Ok(());
    }
    state.restart_attempts.store(0, Ordering::SeqCst);
    stop_engine_locked(&app, false);
    spawn_engine_locked(&app)
}

/// Keep the legacy command for older frontends, but never trust a PID read
/// from a writable lock file. Only restart the child this host owns.
#[tauri::command]
fn daemon_cleanup(app: AppHandle) -> Result<(), String> {
    daemon_restart(app)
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
    /// 与前端 EngineSettings.browser 的 `enableJavaScript` 对齐：`rename_all = "camelCase"`
    /// 只会生成 `enableJavascript`，大小写不一致会让 browser_open 整个反序列化失败。
    /// 同时兼容旧字段名，避免已发布的旧前端直接不可用。
    #[serde(rename = "enableJavaScript", alias = "enableJavascript")]
    enable_javascript: bool,
    allow_downloads: bool,
    allow_popups: bool,
    #[serde(default)]
    download_dir: Option<String>,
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

/// 导航放行判定：允许内部空白页 about:blank；黑名单优先；白名单非空时必须命中
fn navigation_allowed(url: &tauri::Url, options: &BrowserOptions) -> bool {
    let scheme = url.scheme();
    if scheme == "about" && matches!(url.path(), "blank" | "srcdoc") {
        return true;
    }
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

fn is_local_host_input(trimmed: &str) -> bool {
    let lower = trimmed.to_lowercase();
    lower.starts_with("localhost")
        || lower.starts_with("127.0.0.1")
        || lower.starts_with("0.0.0.0")
        || lower.starts_with("[::1]")
}

fn parse_url(raw: &str, options: &BrowserOptions) -> Result<tauri::Url, String> {
    let trimmed = raw.trim();
    let normalized = if trimmed.contains("://") {
        trimmed.to_string()
    } else if is_local_host_input(trimmed) {
        format!("http://{trimmed}")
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

fn resolve_browser_download_dir(custom: Option<&str>) -> std::path::PathBuf {
    let trimmed = custom.unwrap_or("").trim();
    if !trimmed.is_empty() {
        if let Some(rest) = trimmed.strip_prefix("~/") {
            if let Some(home) = dirs::home_dir() {
                return home.join(rest);
            }
        }
        return std::path::PathBuf::from(trimmed);
    }
    dirs::download_dir()
        .unwrap_or_else(|| std::env::temp_dir())
        .join("Ocira")
}

/// 允许下载时给一个确定的文件名，避免 WebView 默认落到不可写目录；
/// 默认落到 ~/Downloads/Ocira，支持在设置页「浏览器」自定义下载目录。
fn browser_download_destination(url: &tauri::Url, custom_dir: Option<&str>) -> std::path::PathBuf {
    let dir = resolve_browser_download_dir(custom_dir);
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
    if let Some(existing) = app.get_webview(&label) {
        let _ = existing.close();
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
                *destination = browser_download_destination(&url, download_options.download_dir.as_deref());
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

    let webview = window
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(width.max(1.0), height.max(1.0)),
        )
        .map_err(|e| format!("创建浏览器面板失败: {e}"))?;
    if width < 2.0 || height < 2.0 || x <= -5_000.0 {
        let _ = webview.hide();
    }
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
    let _ = webview.show();
    Ok(())
}

/// 标签切走 / 弹窗遮挡时隐藏子 webview（先原生 hide，再挪出可视区双保险）
#[tauri::command]
fn browser_set_visible(app: AppHandle, label: String, visible: bool) -> Result<(), String> {
    let webview = app.get_webview(&label).ok_or_else(|| format!("浏览器面板不存在: {label}"))?;
    if visible {
        let _ = webview.show();
        return Ok(());
    }
    let _ = webview.hide();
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

#[tauri::command]
fn browser_clear_data(app: AppHandle) -> Result<usize, String> {
    let mut cleared = 0usize;
    for (label, webview) in app.webviews() {
        if label.starts_with("browser-") {
            webview
                .clear_all_browsing_data()
                .map_err(|e| format!("清除浏览数据失败: {e}"))?;
            cleared += 1;
        }
    }
    Ok(cleared)
}

/// 保存真实的附件字节。只有原生另存为对话框选中的路径可以写入。
#[tauri::command]
async fn save_attachment_download(app: AppHandle, file_name: String, data: String) -> Result<bool, String> {
    const LIMIT: usize = 8 * 1024 * 1024;
    if data.len() > ((LIMIT + 2) / 3) * 4 {
        return Err("附件大小超过上限".to_string());
    }
    let bytes = STANDARD
        .decode(data)
        .map_err(|_| "附件数据格式不正确".to_string())?;
    if bytes.is_empty() || bytes.len() > LIMIT {
        return Err("附件为空或大小超过上限".to_string());
    }
    let safe_name: String = file_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|ch| !ch.is_control())
        .map(|ch| if matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*') { '_' } else { ch })
        .take(150)
        .collect();
    let safe_name = safe_name.trim_matches([' ', '.']);
    let path = app
        .dialog()
        .file()
        .set_title("保存附件")
        .set_file_name(if safe_name.is_empty() { "attachment" } else { safe_name })
        .blocking_save_file();
    let Some(path) = path else {
        return Ok(false);
    };
    std::fs::write(path.into_path().map_err(|err| err.to_string())?, bytes)
        .map_err(|err| err.to_string())?;
    Ok(true)
}

#[tauri::command]
fn browser_get_download_dir(custom: Option<String>) -> Result<String, String> {
    let dir = resolve_browser_download_dir(custom.as_deref());
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建下载目录失败: {e}"))?;
    Ok(dir.to_string_lossy().to_string())
}

// ---------------------------------------------------------------------------
// 主窗口状态持久化（默认最大化 + 记住用户上次退出时的窗口状态）
// 单一实现点就在 Rust 侧，前端不参与，避免两套逻辑互相覆盖。
// 文件位置：<appDataDir>/window-state.json
// ---------------------------------------------------------------------------

const MAIN_WINDOW_LABEL: &str = "main";
const WINDOW_STATE_FILE: &str = "window-state.json";
/// 拖动/缩放窗口时的高频事件节流，退出/隐藏时仍会全量落盘。
const WINDOW_STATE_THROTTLE: Duration = Duration::from_millis(800);

/// 窗口状态落盘的节流记录。
#[derive(Default)]
struct WindowStateTracker {
    last_write: Mutex<Option<Instant>>,
}

fn window_state_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(WINDOW_STATE_FILE))
}

/// 读取已保存状态；文件缺失/损坏/字段非法时返回 None（调用方回退到默认最大化）。
fn load_window_state(app: &AppHandle) -> Option<SavedWindowState> {
    let path = window_state_path(app)?;
    let text = std::fs::read_to_string(path).ok()?;
    parse_state(&text)
}

/// 原子写入：先写 .tmp 再 rename，避免写到一半崩溃留下损坏文件。
fn write_window_state(app: &AppHandle, state: &SavedWindowState) {
    let Some(path) = window_state_path(app) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, serialize_state(state)).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

/// 采集当前窗口状态。
/// 最大化/全屏时的外框就是屏幕尺寸，不能当普通边界存，否则取消最大化后窗口会变成满屏；
/// 此时只记录标记，边界沿用上一次保存的普通窗口值。
fn capture_window_state(window: &WebviewWindow, app: &AppHandle) -> SavedWindowState {
    let maximized = window.is_maximized().unwrap_or(false);
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    if !maximized && !fullscreen {
        if let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) {
            if size.width > 0 && size.height > 0 {
                let scale = window.scale_factor().unwrap_or(1.0);
                return SavedWindowState::new(maximized, fullscreen).with_bounds(
                    position.x,
                    position.y,
                    size.width,
                    size.height,
                    scale,
                );
            }
        }
    }
    // 最大化/全屏时外框就是屏幕尺寸，不能当普通边界存，否则取消最大化后窗口会变成满屏；
    // 此时只记录标记，边界沿用上一次保存的普通窗口值。
    let mut state = SavedWindowState::new(maximized, fullscreen);
    if let Some(prev) = load_window_state(app) {
        state.x = prev.x;
        state.y = prev.y;
        state.width = prev.width;
        state.height = prev.height;
        state.scale_factor = prev.scale_factor;
    }
    state
}

/// 立即落盘（退出、隐藏到托盘时调用）。
fn save_window_state_now(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    if let Ok(mut last) = app.state::<WindowStateTracker>().last_write.lock() {
        *last = Some(Instant::now());
    }
    write_window_state(app, &capture_window_state(&window, app));
}

/// 拖动/缩放期间的节流落盘；进程被强杀时也能保留最近一次的位置。
fn save_window_state_throttled(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    {
        let tracker = app.state::<WindowStateTracker>();
        let mut last = match tracker.last_write.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        if let Some(instant) = *last {
            if instant.elapsed() < WINDOW_STATE_THROTTLE {
                return;
            }
        }
        *last = Some(Instant::now());
    }
    write_window_state(app, &capture_window_state(&window, app));
}

/// 首次启动（无状态）→ 最大化；有状态 → 恢复上次的最大化/全屏或尺寸与位置。
/// 恢复的几何数据交给 resolve_* 校验，落在可见显示器内，越界则 clamp 或回主屏居中。
fn restore_window_state(window: &WebviewWindow, app: &AppHandle) {
    let monitors: Vec<MonitorInfo> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|monitor| MonitorInfo {
            x: monitor.position().x,
            y: monitor.position().y,
            width: monitor.size().width,
            height: monitor.size().height,
            scale_factor: monitor.scale_factor(),
        })
        .collect();
    let saved = load_window_state(app);
    let placement = resolve_placement(
        saved.as_ref(),
        &monitors,
        DEFAULT_WINDOW_SIZE,
        MIN_WINDOW_SIZE,
    );

    // 先铺普通边界（最大化/全屏时也铺）：用户取消最大化后会回到上次的尺寸，
    // 而不是 tauri.conf.json 里的默认 1200x800。
    if let Some((x, y, width, height)) = resolve_normal_bounds(
        saved.as_ref(),
        &monitors,
        DEFAULT_WINDOW_SIZE,
        MIN_WINDOW_SIZE,
    ) {
        let _ = window.set_size(PhysicalSize::new(width, height));
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }

    match placement {
        Placement::Maximized => {
            let _ = window.maximize();
        }
        Placement::Fullscreen => {
            let _ = window.set_fullscreen(true);
        }
        Placement::Window { .. } => {}
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(EngineState::default())
        .manage(PendingDeepLinks::default())
        .manage(WindowStateTracker::default())
        .manage(app_relaunch::LaunchContext::capture())
        .manage(app_relaunch::RelaunchGate::default())
        .invoke_handler(tauri::generate_handler![
            app_relaunch::relaunch_desktop_app,
            update_download::install_desktop_update,
            take_pending_deep_links,
            daemon_rpc,
            platform::platform_login,
            daemon_state,
            daemon_status,
            daemon_logs,
            daemon_restart,
            daemon_cleanup,
            daemon_log,
            browser_open,
            browser_set_bounds,
            browser_set_visible,
            browser_navigate,
            browser_reload,
            browser_history,
            browser_focus,
            browser_close,
            browser_clear_data,
            save_attachment_download,
            browser_get_download_dir
        ])
        .setup(|app| {
            // 0. 恢复主窗口状态（默认最大化）；窗口在 tauri.conf.json 里以 visible=false 创建，
            //    摆好位置再显示，避免先闪一下默认尺寸。
            let app_handle = app.handle().clone();
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                restore_window_state(&window, &app_handle);
                let _ = window.show();
            }

            // 0.5 捕获冷启动命令行附带的 ocira:// / myagent:// 深链参数（Windows/Linux）
            for arg in std::env::args().skip(1) {
                if is_supported_mcp_deep_link(&arg) {
                    app.state::<PendingDeepLinks>().push(&arg);
                }
            }

            // 1. 拉起本机引擎，由守护进程核对本数据目录的单实例锁。
            if let Err(err) = spawn_engine(&app_handle) {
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
                        // 彻底退出前先记住当前窗口状态，再优雅清理引擎子进程
                        save_window_state_now(app);
                        stop_engine(app, true);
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
            match event {
                WindowEvent::CloseRequested { api, .. } if window.label() == MAIN_WINDOW_LABEL => {
                    let _ = window.hide();
                    api.prevent_close();
                    // 用户点关闭后可能直接从托盘退出，先落盘
                    if window.label() == MAIN_WINDOW_LABEL {
                        save_window_state_now(window.app_handle());
                    }
                }
                // 拖动/缩放过程节流落盘（退出时还会再存一次，保证最终状态正确）
                WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                    if window.label() == MAIN_WINDOW_LABEL
                        && !window.is_minimized().unwrap_or(false)
                    {
                        save_window_state_throttled(window.app_handle());
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // 4. 应用真正退出时回收引擎；macOS 点击 Dock 图标时立刻唤起主窗口
    app.run(|app_handle, event| match event {
        // 更新器重启（app.restart）与正常退出都会走这里，先把窗口状态落盘
        RunEvent::ExitRequested { .. } => {
            save_window_state_now(app_handle);
        }
        RunEvent::Exit => {
            save_window_state_now(app_handle);
            stop_engine(app_handle, true);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        RunEvent::Opened { urls } => {
            for url in urls {
                dispatch_deep_link(app_handle, url.as_str());
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_late_alive_still_settles_the_original_ping_after_idle_timeout() {
        tauri::async_runtime::block_on(async {
            let (tx, rx) = oneshot::channel();
            let (expired, deadline) = oneshot::channel();
            let mut expired = Some(expired);
            let child = tokio::spawn(async move {
                deadline.await.unwrap();
                tx.send(Ok(json!({ "status": "alive" }))).unwrap();
            });
            let mut checks = 0;
            let alive = wait_for_ping(rx, || {
                checks += 1;
                if checks < 3 {
                    // A progress update renews the budget on the first wake.
                    return Duration::from_millis(1);
                }
                expired.take().unwrap().send(()).unwrap();
                Duration::ZERO
            }).await;
            child.await.unwrap();
            assert!(alive);
            assert_eq!(checks, 3);
        });
    }

    #[test]
    fn a_rejected_cancelled_or_invalid_ping_never_opens_the_engine() {
        tauri::async_runtime::block_on(async {
            for reply in [
                Ok(json!({ "status": "starting" })),
                Ok(Value::Null),
                Err(transport_error("stopped", true)),
            ] {
                let (tx, rx) = oneshot::channel();
                tx.send(reply).unwrap();
                assert!(!wait_for_ping(rx, || Duration::ZERO).await);
            }
            let (tx, rx) = oneshot::channel();
            drop(tx);
            assert!(!wait_for_ping(rx, || engine_startup::READY_IDLE).await);
        });
    }

    #[test]
    fn browser_options_accept_frontend_enable_javascript_casing() {
        // 前端 EngineSettings.browser 用 enableJavaScript；serde 的 camelCase 默认会变成
        // enableJavascript，字段对不上时 browser_open 会整体报 missing field 而打不开内置浏览器。
        let options: BrowserOptions = serde_json::from_value(serde_json::json!({
            "allowedDomains": [],
            "blockedDomains": ["ads.example.com"],
            "enableJavaScript": true,
            "allowDownloads": false,
            "allowPopups": true,
            "downloadDir": "",
        }))
        .expect("前端设置字段应能反序列化为 BrowserOptions");

        assert!(options.enable_javascript);
        assert!(options.allow_popups);
        assert_eq!(options.blocked_domains.len(), 1);
    }

    #[test]
    fn browser_options_accept_legacy_enable_javascript_casing() {
        let options: BrowserOptions = serde_json::from_value(serde_json::json!({
            "allowedDomains": [],
            "blockedDomains": [],
            "enableJavascript": false,
            "allowDownloads": true,
            "allowPopups": false,
        }))
        .expect("旧字段名应继续兼容");

        assert!(!options.enable_javascript);
        assert!(options.allow_downloads);
    }

    #[test]
    fn deep_link_filter_only_accepts_mcp_schemes_and_deduplicates_queue() {
        assert!(is_supported_mcp_deep_link("ocira://mcp/install?name=linear&url=https://mcp.linear.app/mcp"));
        assert!(is_supported_mcp_deep_link("myagent://mcp/install?name=figma&url=https://mcp.figma.com/mcp"));
        assert!(is_supported_mcp_deep_link("cursor://anysphere.cursor-deeplink/mcp/install?name=demo&config=e30="));
        assert!(is_supported_mcp_deep_link("vscode:mcp/install?%7B%7D"));
        assert!(!is_supported_mcp_deep_link("javascript:alert(1)"));
        assert!(!is_supported_mcp_deep_link("file:///etc/passwd"));
        assert!(!is_supported_mcp_deep_link("https://example.com"));

        let queue = PendingDeepLinks::default();
        assert!(queue.push("ocira://mcp/install?name=a&url=https://a.test/mcp").is_some());
        assert!(queue.push("ocira://mcp/install?name=a&url=https://a.test/mcp").is_some());
        assert!(queue.push("file:///etc/passwd").is_none());
        let drained = queue.drain();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0], "ocira://mcp/install?name=a&url=https://a.test/mcp");
        assert!(queue.drain().is_empty());
    }
}
