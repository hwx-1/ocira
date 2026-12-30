// Native application relaunch subsystem.
//
// Replaces Tauri's `tauri-plugin-process::relaunch()` (which on macOS invokes
// `/usr/bin/open -n` while the exiting process is still alive, causing macOS
// Dock to allocate a second unpinned tile for the restarted instance).
//
// Architecture:
// 1. Capture the canonical `LaunchContext` at app startup before any updater
//    moves or replaces the `.app` bundle on disk.
// 2. After an in-place macOS bundle replacement, touch the `.app` mtime and
//    call CoreServices `LSRegisterURL(url, true)` so LaunchServices refreshes
//    its metadata immediately.
// 3. On relaunch, spawn the installed Ocira executable in an early-exit
//    `--ocira-relaunch-helper` mode (intercepted at the top of `main()` before
//    Tauri/AppKit/WindowServer ever initialize, so the helper never creates a
//    Dock icon).
// 4. The detached helper arms an OS kernel exit watcher (`kqueue` EVFILT_PROC
//    NOTE_EXIT on macOS, `OpenProcess(SYNCHRONIZE)` on Windows) BEFORE writing
//    the synchronous `OCIRA_RELAUNCH_ARMED` handshake line back to the parent.
//    This eliminates PID-reuse races and guarantees the parent never exits
//    unless a live helper is watching it.
// 5. Once armed, the parent persists window state, waits for the `agent-daemon`
//    sidecar to terminate cleanly (releasing `engine.lock`), and calls
//    `app.exit(0)`.
// 6. After the kernel confirms the parent has exited, the macOS helper waits
//    for LaunchServices (`launchservicesd`) to drop the old PID's ASN and lets
//    Dock settle, re-registers the updated `.app` bundle, and launches it via
//    `/usr/bin/open <bundle>` WITHOUT `-n` so macOS reattaches the new process
//    to the user's existing pinned Dock tile.

use std::ffi::{OsStr, OsString};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Manager, Webview};

/// Stable CLI sentinel intercepted at the top of `main()` before Tauri starts.
/// Do not rename or remove across releases: older running versions spawn the
/// newly installed binary with this protocol after an in-app update.
pub const HELPER_FLAG: &str = "--ocira-relaunch-helper";
pub const ARMED_MARKER: &str = "OCIRA_RELAUNCH_ARMED";

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_EXIT_TIMEOUT_MS: u64 = 30_000;
const MIN_EXIT_TIMEOUT_MS: u64 = 1_000;
const MAX_EXIT_TIMEOUT_MS: u64 = 120_000;
const DEFAULT_MACOS_SETTLE_MS: u64 = 200;
const MAX_MACOS_SETTLE_MS: u64 = 5_000;
const SHUTDOWN_WATCHDOG_TIMEOUT: Duration = Duration::from_secs(3);

/// Immutable snapshot of how this Ocira process was launched, captured at
/// startup before `tauri-plugin-updater` mutates the `.app` directory on disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaunchContext {
    executable: PathBuf,
    bundle: Option<PathBuf>,
}

impl LaunchContext {
    pub fn capture() -> Self {
        let executable = current_exe_best_effort();
        Self::from_executable(executable, cfg!(target_os = "macos"))
    }

    pub fn from_executable(executable: PathBuf, is_macos: bool) -> Self {
        let bundle = if is_macos {
            macos_bundle_from_exe(&executable)
        } else {
            None
        };
        Self { executable, bundle }
    }

    pub fn bundle(&self) -> Option<&Path> {
        self.bundle.as_deref()
    }

    fn resolve_plan(&self, current_pid: u32) -> Result<RelaunchPlan, String> {
        let mut bundle = self.bundle.clone();
        let mut executable = self.executable.clone();

        // If the app was moved while running without an update, refresh from
        // the current executable path when the captured location no longer exists.
        if let Some(ref captured_bundle) = bundle {
            if !captured_bundle.exists() {
                let refreshed = current_exe_best_effort();
                if let Some(refreshed_bundle) = macos_bundle_from_exe(&refreshed) {
                    bundle = Some(refreshed_bundle);
                    executable = refreshed;
                }
            }
        } else if !executable.exists() {
            let refreshed = current_exe_best_effort();
            if refreshed.exists() {
                executable = refreshed;
            }
        }

        let target_exe = resolve_target_executable(&executable, bundle.as_deref());
        if !target_exe.is_file() {
            return Err("未找到可重启的 Ocira 可执行文件，请手动重新打开应用".to_string());
        }

        let args = HelperArgs {
            pid: current_pid,
            exe: target_exe.clone(),
            bundle,
            timeout_ms: DEFAULT_EXIT_TIMEOUT_MS,
            settle_ms: DEFAULT_MACOS_SETTLE_MS,
        };

        Ok(RelaunchPlan {
            helper_exe: target_exe,
            args,
        })
    }
}

/// Prevents concurrent double-clicks from spawning multiple relaunch helpers.
#[derive(Default)]
pub struct RelaunchGate {
    active: Arc<AtomicBool>,
}

struct GateReset {
    active: Arc<AtomicBool>,
    disarmed: bool,
}

impl GateReset {
    fn acquire(gate: &RelaunchGate) -> Option<Self> {
        if gate.active.swap(true, Ordering::SeqCst) {
            return None;
        }
        Some(Self {
            active: Arc::clone(&gate.active),
            disarmed: false,
        })
    }

    fn commit(&mut self) {
        self.disarmed = true;
    }
}

impl Drop for GateReset {
    fn drop(&mut self) {
        if !self.disarmed {
            self.active.store(false, Ordering::SeqCst);
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HelperArgs {
    pub pid: u32,
    pub exe: PathBuf,
    pub bundle: Option<PathBuf>,
    pub timeout_ms: u64,
    pub settle_ms: u64,
}

impl HelperArgs {
    pub fn to_argv(&self) -> Vec<OsString> {
        let mut argv = vec![
            OsString::from(HELPER_FLAG),
            OsString::from("--pid"),
            OsString::from(self.pid.to_string()),
            OsString::from("--exe"),
            self.exe.as_os_str().to_os_string(),
        ];
        if let Some(ref bundle) = self.bundle {
            argv.push(OsString::from("--bundle"));
            argv.push(bundle.as_os_str().to_os_string());
        }
        if self.timeout_ms != DEFAULT_EXIT_TIMEOUT_MS {
            argv.push(OsString::from("--timeout-ms"));
            argv.push(OsString::from(self.timeout_ms.to_string()));
        }
        if self.settle_ms != DEFAULT_MACOS_SETTLE_MS {
            argv.push(OsString::from("--settle-ms"));
            argv.push(OsString::from(self.settle_ms.to_string()));
        }
        argv
    }

    pub fn parse_from_args<I>(args: I) -> Option<Result<Self, String>>
    where
        I: IntoIterator<Item = OsString>,
    {
        let mut iter = args.into_iter();
        let _program = iter.next()?;
        let first = iter.next()?;
        if first != OsStr::new(HELPER_FLAG) {
            return None;
        }

        let mut pid: Option<u32> = None;
        let mut exe: Option<PathBuf> = None;
        let mut bundle: Option<PathBuf> = None;
        let mut timeout_ms = DEFAULT_EXIT_TIMEOUT_MS;
        let mut settle_ms = DEFAULT_MACOS_SETTLE_MS;

        while let Some(flag) = iter.next() {
            let Some(flag_str) = flag.to_str() else {
                return Some(Err("无效的重启辅助参数".to_string()));
            };
            let Some(value) = iter.next() else {
                return Some(Err(format!("缺少参数值: {flag_str}")));
            };
            match flag_str {
                "--pid" => {
                    let parsed = value
                        .to_str()
                        .and_then(|s| s.parse::<u32>().ok())
                        .filter(|&v| v > 0);
                    match parsed {
                        Some(v) => pid = Some(v),
                        None => return Some(Err("无效的父进程 PID".to_string())),
                    }
                }
                "--exe" => {
                    if value.is_empty() {
                        return Some(Err("可执行文件路径为空".to_string()));
                    }
                    exe = Some(PathBuf::from(value));
                }
                "--bundle" => {
                    let path = PathBuf::from(value);
                    if !path.is_absolute() {
                        return Some(Err("应用包路径必须为绝对路径".to_string()));
                    }
                    bundle = Some(path);
                }
                "--timeout-ms" => {
                    let parsed = value.to_str().and_then(|s| s.parse::<u64>().ok());
                    match parsed {
                        Some(v) => {
                            timeout_ms = v.clamp(MIN_EXIT_TIMEOUT_MS, MAX_EXIT_TIMEOUT_MS);
                        }
                        None => return Some(Err("无效的超时参数".to_string())),
                    }
                }
                "--settle-ms" => {
                    let parsed = value.to_str().and_then(|s| s.parse::<u64>().ok());
                    match parsed {
                        Some(v) => {
                            settle_ms = v.min(MAX_MACOS_SETTLE_MS);
                        }
                        None => return Some(Err("无效的缓冲时长参数".to_string())),
                    }
                }
                _ => return Some(Err(format!("未知的重启辅助参数: {flag_str}"))),
            }
        }

        let Some(pid) = pid else {
            return Some(Err("缺少 --pid 参数".to_string()));
        };
        let Some(exe) = exe else {
            return Some(Err("缺少 --exe 参数".to_string()));
        };
        Some(Ok(Self {
            pid,
            exe,
            bundle,
            timeout_ms,
            settle_ms,
        }))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct RelaunchPlan {
    helper_exe: PathBuf,
    args: HelperArgs,
}

#[derive(Debug, PartialEq, Eq)]
enum WaitOutcome {
    Exited,
    TimedOut,
}

fn current_exe_best_effort() -> PathBuf {
    match std::env::current_exe() {
        Ok(exe) => std::fs::canonicalize(&exe).unwrap_or(exe),
        Err(_) => PathBuf::new(),
    }
}

/// Extract `<App>.app` from `<App>.app/Contents/MacOS/<binary>`.
pub fn macos_bundle_from_exe(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name() != Some(OsStr::new("MacOS")) {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name() != Some(OsStr::new("Contents")) {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let ext = bundle_dir.extension()?.to_str()?;
    if !ext.eq_ignore_ascii_case("app") {
        return None;
    }
    if bundle_dir.file_stem()?.is_empty() {
        return None;
    }
    Some(bundle_dir.to_path_buf())
}

fn resolve_target_executable(captured_exe: &Path, bundle: Option<&Path>) -> PathBuf {
    if let (Some(bundle_dir), Some(exe_name)) = (bundle, captured_exe.file_name()) {
        let candidate = bundle_dir.join("Contents").join("MacOS").join(exe_name);
        if candidate.is_file() {
            return candidate;
        }
    }
    captured_exe.to_path_buf()
}

/// Refresh macOS LaunchServices registration & bundle mtime immediately after
/// an in-app update replaces the `.app` directory on disk.
pub fn refresh_installed_bundle(launch_ctx: &LaunchContext) {
    if let Some(bundle) = launch_ctx.bundle() {
        if bundle.exists() {
            sys::refresh_bundle(bundle);
        }
    }
}

/// Block until `pid` terminates in the OS kernel or `timeout` elapses.
/// Reused by graceful sidecar shutdown so `engine.lock` is released before the
/// relaunched instance spawns a new daemon.
pub fn wait_for_pid_gone(pid: u32, timeout: Duration) {
    if let Ok(watcher) = sys::ProcessExitWatcher::arm(pid) {
        let _ = watcher.wait(timeout);
    }
}

/// Early entrypoint called at the very top of `main()` before Tauri/AppKit
/// initialize. Returns `Some(exit_code)` when running in helper mode.
pub fn maybe_run_helper_from_env() -> Option<i32> {
    let parsed = HelperArgs::parse_from_args(std::env::args_os())?;
    match parsed {
        Ok(args) => Some(run_helper(args)),
        Err(err) => {
            eprintln!("[relaunch-helper] {err}");
            Some(2)
        }
    }
}

fn run_helper(args: HelperArgs) -> i32 {
    // 1. Arm the OS kernel exit watcher BEFORE acknowledging to the parent.
    //    The parent is blocked waiting for our handshake line, so `args.pid`
    //    cannot be recycled before the kernel binds to the exact process object.
    let watcher = match sys::ProcessExitWatcher::arm(args.pid) {
        Ok(w) => w,
        Err(err) => {
            eprintln!("[relaunch-helper] failed to arm watcher: {err}");
            return 1;
        }
    };

    // 2. Acknowledge readiness to the parent and immediately detach stdout to
    //    `/dev/null` so the helper retains no pipe FDs back to the parent.
    {
        let mut stdout = std::io::stdout().lock();
        if writeln!(stdout, "{ARMED_MARKER}").is_err() || stdout.flush().is_err() {
            return 1;
        }
    }
    sys::detach_stdout_to_null();

    // 3. Sleep in the OS kernel until the old Ocira process has fully exited.
    //    Never spawn a replacement if the old process failed to exit in time.
    match watcher.wait(Duration::from_millis(args.timeout_ms)) {
        WaitOutcome::Exited => {}
        WaitOutcome::TimedOut => return 1,
    }

    // 4. Perform platform-native relaunch (on macOS: wait for LaunchServices
    //    deregistration + Dock settle, refresh bundle registration, then open
    //    the `.app` bundle WITHOUT `-n`).
    match sys::launch_target(&args) {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("[relaunch-helper] {err}");
            1
        }
    }
}

fn spawn_and_arm_helper(plan: &RelaunchPlan) -> Result<(), String> {
    let mut cmd = Command::new(&plan.helper_exe);
    cmd.args(plan.args.to_argv())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    sys::configure_detached(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|err| format!("无法启动重启辅助进程: {err}"))?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("重启辅助进程未建立握手通道".to_string());
    };

    if let Err(err) = read_armed_handshake(stdout, HANDSHAKE_TIMEOUT) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(err);
    }

    // Drop `Child` without waiting: the helper is in its own detached session
    // and will be adopted and reaped by the OS after we exit.
    Ok(())
}

fn read_armed_handshake(
    stdout: std::process::ChildStdout,
    timeout: Duration,
) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let result = reader.read_line(&mut line).map(|_| line);
        let _ = tx.send(result);
    });

    match rx.recv_timeout(timeout) {
        Ok(Ok(line)) if line.trim() == ARMED_MARKER => Ok(()),
        Ok(Ok(line)) if line.is_empty() => {
            Err("重启辅助进程在就绪前意外退出".to_string())
        }
        Ok(Ok(_)) => Err("重启辅助进程返回了异常握手信号".to_string()),
        Ok(Err(err)) => Err(format!("读取重启辅助进程握手失败: {err}")),
        Err(_) => Err("等待重启辅助进程就绪超时".to_string()),
    }
}

/// Relaunch Ocira cleanly without duplicating the macOS Dock icon.
/// Restricted to the main window; guarded against concurrent invocations.
#[tauri::command]
pub async fn relaunch_desktop_app(app: AppHandle, webview: Webview) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("仅主窗口允许触发应用重启".to_string());
    }

    let mut guard = {
        let gate = app.state::<RelaunchGate>();
        let Some(guard) = GateReset::acquire(&gate) else {
            return Ok(());
        };
        guard
    };

    let plan = {
        let launch_ctx = app.state::<LaunchContext>();
        launch_ctx.resolve_plan(std::process::id())?
    };

    let spawn_plan = plan.clone();
    tokio::task::spawn_blocking(move || spawn_and_arm_helper(&spawn_plan))
        .await
        .map_err(|err| format!("重启调度任务异常终止: {err}"))??;

    // The detached helper is now kernel-armed on our PID. Commit to shutting
    // down cleanly so the old instance releases the Dock tile and engine lock.
    guard.commit();

    let exit_app = app.clone();
    tauri::async_runtime::spawn(async move {
        crate::shutdown_for_relaunch(&exit_app).await;
        // Safety watchdog: if the platform GUI event loop ever stalls during
        // `app.exit(0)`, force-terminate so the helper can still relaunch.
        std::thread::spawn(|| {
            std::thread::sleep(SHUTDOWN_WATCHDOG_TIMEOUT);
            std::process::exit(0);
        });
        exit_app.exit(0);
    });

    Ok(())
}

#[cfg(target_os = "macos")]
mod sys {
    use super::*;
    use std::ffi::{c_char, c_int, c_long, c_void, CString};
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::CommandExt;
    use std::time::Instant;

    const EVFILT_PROC: i16 = -5;
    const EV_ADD: u16 = 0x0001;
    const EV_ENABLE: u16 = 0x0004;
    const EV_ONESHOT: u16 = 0x0010;
    const NOTE_EXIT: u32 = 0x8000_0000;
    const F_SETFD: c_int = 2;
    const FD_CLOEXEC: c_int = 1;
    const AT_FDCWD: c_int = -2;
    const ESRCH: i32 = 3;
    const EINTR: i32 = 4;

    const LAUNCHSERVICES_DEREGISTER_TIMEOUT: Duration = Duration::from_secs(2);
    const LAUNCHSERVICES_POLL_INTERVAL: Duration = Duration::from_millis(25);
    const OPEN_RETRY_ATTEMPTS: u64 = 5;

    #[repr(C)]
    #[derive(Clone, Copy)]
    #[allow(dead_code)]
    pub(super) struct Kevent {
        ident: usize,
        filter: i16,
        flags: u16,
        fflags: u32,
        data: isize,
        udata: *mut c_void,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    #[allow(dead_code)]
    pub(super) struct Timespec {
        tv_sec: i64,
        tv_nsec: c_long,
    }

    extern "C" {
        fn kqueue() -> c_int;
        fn kevent(
            kq: c_int,
            changelist: *const Kevent,
            nchanges: c_int,
            eventlist: *mut Kevent,
            nevents: c_int,
            timeout: *const Timespec,
        ) -> c_int;
        fn fcntl(fd: c_int, cmd: c_int, ...) -> c_int;
        fn dup2(fildes: c_int, fildes2: c_int) -> c_int;
        fn close(fd: c_int) -> c_int;
        fn setsid() -> c_int;
        fn kill(pid: c_int, sig: c_int) -> c_int;
        fn utimensat(
            fd: c_int,
            path: *const c_char,
            times: *const Timespec,
            flag: c_int,
        ) -> c_int;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFURLCreateFromFileSystemRepresentation(
            allocator: *const c_void,
            buffer: *const u8,
            buf_len: isize,
            is_directory: u8,
        ) -> *const c_void;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn LSRegisterURL(in_url: *const c_void, in_update: u8) -> i32;
    }

    struct KqueueFd(c_int);

    impl Drop for KqueueFd {
        fn drop(&mut self) {
            if self.0 >= 0 {
                unsafe {
                    close(self.0);
                }
            }
        }
    }

    struct CfUrl(*const c_void);

    impl Drop for CfUrl {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CFRelease(self.0);
                }
            }
        }
    }

    pub struct ProcessExitWatcher {
        kq: Option<KqueueFd>,
        pid: c_int,
    }

    impl ProcessExitWatcher {
        pub fn arm(pid: u32) -> Result<Self, String> {
            let raw_pid = c_int::try_from(pid).map_err(|_| "无效的进程 ID".to_string())?;
            if raw_pid <= 0 {
                return Err("无效的进程 ID".to_string());
            }

            let fd = unsafe { kqueue() };
            if fd < 0 {
                return Err(format!(
                    "kqueue 初始化失败: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let kq = KqueueFd(fd);
            unsafe {
                fcntl(kq.0, F_SETFD, FD_CLOEXEC);
            }

            let change = Kevent {
                ident: raw_pid as usize,
                filter: EVFILT_PROC,
                flags: EV_ADD | EV_ENABLE | EV_ONESHOT,
                fflags: NOTE_EXIT,
                data: 0,
                udata: std::ptr::null_mut(),
            };
            let rc = unsafe {
                kevent(
                    kq.0,
                    &change,
                    1,
                    std::ptr::null_mut(),
                    0,
                    std::ptr::null(),
                )
            };
            if rc < 0 {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() == Some(ESRCH) {
                    return Ok(Self {
                        kq: None,
                        pid: raw_pid,
                    });
                }
                return Err(format!("kevent 注册失败: {err}"));
            }

            Ok(Self {
                kq: Some(kq),
                pid: raw_pid,
            })
        }

        pub fn wait(self, timeout: Duration) -> WaitOutcome {
            let Some(kq) = self.kq else {
                return WaitOutcome::Exited;
            };
            let deadline = Instant::now() + timeout;
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return if is_pid_alive(self.pid) {
                        WaitOutcome::TimedOut
                    } else {
                        WaitOutcome::Exited
                    };
                }
                let ts = Timespec {
                    tv_sec: remaining.as_secs() as i64,
                    tv_nsec: remaining.subsec_nanos() as c_long,
                };
                let mut event = Kevent {
                    ident: 0,
                    filter: 0,
                    flags: 0,
                    fflags: 0,
                    data: 0,
                    udata: std::ptr::null_mut(),
                };
                let rc = unsafe { kevent(kq.0, std::ptr::null(), 0, &mut event, 1, &ts) };
                if rc > 0 && ((event.fflags & NOTE_EXIT) != 0 || !is_pid_alive(self.pid)) {
                    return WaitOutcome::Exited;
                }
                if rc == 0 {
                    return if is_pid_alive(self.pid) {
                        WaitOutcome::TimedOut
                    } else {
                        WaitOutcome::Exited
                    };
                }
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() == Some(EINTR) {
                    continue;
                }
                return if is_pid_alive(self.pid) {
                    WaitOutcome::TimedOut
                } else {
                    WaitOutcome::Exited
                };
            }
        }
    }

    fn is_pid_alive(pid: c_int) -> bool {
        if pid <= 0 {
            return false;
        }
        let rc = unsafe { kill(pid, 0) };
        if rc == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() != Some(ESRCH)
    }

    pub fn configure_detached(cmd: &mut Command) {
        unsafe {
            cmd.pre_exec(|| {
                if setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    pub fn detach_stdout_to_null() {
        if let Ok(devnull) = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open("/dev/null")
        {
            unsafe {
                dup2(devnull.as_raw_fd(), 1);
            }
        }
    }

    pub fn refresh_bundle(bundle: &Path) {
        let bytes = bundle.as_os_str().as_bytes();
        if bytes.is_empty() {
            return;
        }
        if let Ok(c_path) = CString::new(bytes) {
            unsafe {
                utimensat(AT_FDCWD, c_path.as_ptr(), std::ptr::null(), 0);
            }
        }
        let raw_url = unsafe {
            CFURLCreateFromFileSystemRepresentation(
                std::ptr::null(),
                bytes.as_ptr(),
                bytes.len() as isize,
                1,
            )
        };
        if !raw_url.is_null() {
            let url = CfUrl(raw_url);
            let _ = unsafe { LSRegisterURL(url.0, 1) };
        }
    }

    fn wait_for_launchservices_deregister(pid: u32, settle: Duration) {
        let deadline = Instant::now() + LAUNCHSERVICES_DEREGISTER_TIMEOUT;
        let query = format!("pid={pid}");
        while Instant::now() < deadline {
            let Ok(output) = Command::new("/usr/bin/lsappinfo")
                .args(["find", &query])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
            else {
                break;
            };
            if output.status.success()
                && String::from_utf8_lossy(&output.stdout).trim().is_empty()
            {
                break;
            }
            std::thread::sleep(LAUNCHSERVICES_POLL_INTERVAL);
        }
        if !settle.is_zero() {
            std::thread::sleep(settle);
        }
    }

    fn spawn_detached_executable(exe: &Path) -> Result<(), String> {
        let mut cmd = Command::new(exe);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_detached(&mut cmd);
        cmd.spawn()
            .map(|_| ())
            .map_err(|err| format!("直接拉起应用失败: {err}"))
    }

    pub fn launch_target(args: &HelperArgs) -> Result<(), String> {
        if let Some(ref bundle) = args.bundle {
            wait_for_launchservices_deregister(args.pid, Duration::from_millis(args.settle_ms));
            refresh_bundle(bundle);

            // Launch via LaunchServices WITHOUT `-n` and WITHOUT `-g`:
            // since the old process has exited both XNU and launchservicesd,
            // macOS rebinds the new instance directly onto the pinned Dock tile
            // and brings the window back to the foreground.
            for attempt in 1..=OPEN_RETRY_ATTEMPTS {
                let status = Command::new("/usr/bin/open")
                    .arg(bundle)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                if matches!(status, Ok(s) if s.success()) {
                    return Ok(());
                }
                std::thread::sleep(Duration::from_millis(150 * attempt));
            }
        }
        spawn_detached_executable(&args.exe)
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod sys {
    use super::*;
    use std::ffi::c_int;
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;
    use std::time::Instant;

    const ESRCH: i32 = 3;

    extern "C" {
        fn dup2(fildes: c_int, fildes2: c_int) -> c_int;
        fn setsid() -> c_int;
        fn kill(pid: c_int, sig: c_int) -> c_int;
    }

    pub struct ProcessExitWatcher {
        pid: c_int,
    }

    impl ProcessExitWatcher {
        pub fn arm(pid: u32) -> Result<Self, String> {
            let raw_pid = c_int::try_from(pid).map_err(|_| "无效的进程 ID".to_string())?;
            if raw_pid <= 0 {
                return Err("无效的进程 ID".to_string());
            }
            Ok(Self { pid: raw_pid })
        }

        pub fn wait(self, timeout: Duration) -> WaitOutcome {
            let deadline = Instant::now() + timeout;
            while is_pid_alive(self.pid) {
                if Instant::now() >= deadline {
                    return WaitOutcome::TimedOut;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            WaitOutcome::Exited
        }
    }

    fn is_pid_alive(pid: c_int) -> bool {
        if pid <= 0 {
            return false;
        }
        let rc = unsafe { kill(pid, 0) };
        if rc == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() != Some(ESRCH)
    }

    pub fn configure_detached(cmd: &mut Command) {
        unsafe {
            cmd.pre_exec(|| {
                if setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    pub fn detach_stdout_to_null() {
        if let Ok(devnull) = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open("/dev/null")
        {
            unsafe {
                dup2(devnull.as_raw_fd(), 1);
            }
        }
    }

    pub fn refresh_bundle(_bundle: &Path) {}

    pub fn launch_target(args: &HelperArgs) -> Result<(), String> {
        let mut cmd = Command::new(&args.exe);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_detached(&mut cmd);
        cmd.spawn()
            .map(|_| ())
            .map_err(|err| format!("重新启动应用失败: {err}"))
    }
}

#[cfg(target_os = "windows")]
mod sys {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::process::CommandExt;

    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_OBJECT_0: u32 = 0x0000_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(
            desired_access: u32,
            inherit_handle: i32,
            process_id: u32,
        ) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    struct WinHandle(*mut c_void);

    impl Drop for WinHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    pub struct ProcessExitWatcher {
        handle: Option<WinHandle>,
    }

    impl ProcessExitWatcher {
        pub fn arm(pid: u32) -> Result<Self, String> {
            if pid == 0 {
                return Err("无效的进程 ID".to_string());
            }
            let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
            if handle.is_null() {
                return Ok(Self { handle: None });
            }
            Ok(Self {
                handle: Some(WinHandle(handle)),
            })
        }

        pub fn wait(self, timeout: Duration) -> WaitOutcome {
            let Some(handle) = self.handle else {
                return WaitOutcome::Exited;
            };
            let ms = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX - 1);
            let result = unsafe { WaitForSingleObject(handle.0, ms) };
            if result == WAIT_OBJECT_0 {
                WaitOutcome::Exited
            } else {
                WaitOutcome::TimedOut
            }
        }
    }

    pub fn configure_detached(cmd: &mut Command) {
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }

    pub fn detach_stdout_to_null() {}

    pub fn refresh_bundle(_bundle: &Path) {}

    pub fn launch_target(args: &HelperArgs) -> Result<(), String> {
        let mut cmd = Command::new(&args.exe);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_detached(&mut cmd);
        cmd.spawn()
            .map(|_| ())
            .map_err(|err| format!("重新启动应用失败: {err}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_macos_bundle_only_for_valid_app_layout() {
        assert_eq!(
            macos_bundle_from_exe(Path::new(
                "/Applications/Ocira.app/Contents/MacOS/myagent-desktop"
            )),
            Some(PathBuf::from("/Applications/Ocira.app"))
        );
        assert_eq!(
            macos_bundle_from_exe(Path::new(
                "/Users/测试/My Apps/Ocira (1).APP/Contents/MacOS/myagent-desktop"
            )),
            Some(PathBuf::from("/Users/测试/My Apps/Ocira (1).APP"))
        );
        assert_eq!(
            macos_bundle_from_exe(Path::new(
                "/Users/dev/ocira/apps/desktop/src-tauri/target/debug/myagent-desktop"
            )),
            None
        );
        assert_eq!(
            macos_bundle_from_exe(Path::new("/Applications/.app/Contents/MacOS/myagent-desktop")),
            None
        );
        assert_eq!(
            macos_bundle_from_exe(Path::new(
                "/Applications/Ocira.app/Contents/Resources/myagent-desktop"
            )),
            None
        );
    }

    #[test]
    fn launch_context_captures_bundle_only_on_macos() {
        let exe = PathBuf::from("/Applications/Ocira.app/Contents/MacOS/myagent-desktop");
        let mac = LaunchContext::from_executable(exe.clone(), true);
        assert_eq!(mac.bundle(), Some(Path::new("/Applications/Ocira.app")));
        let non_mac = LaunchContext::from_executable(exe, false);
        assert_eq!(non_mac.bundle(), None);
    }

    #[test]
    fn helper_args_round_trip_with_spaces_and_unicode() {
        let bundle = std::env::temp_dir().join("测试 My Apps").join("Ocira.app");
        let exe = bundle.join("Contents").join("MacOS").join("myagent-desktop");
        let original = HelperArgs {
            pid: 4242,
            exe,
            bundle: Some(bundle),
            timeout_ms: 15_000,
            settle_ms: 250,
        };
        let mut full_argv = vec![OsString::from("myagent-desktop")];
        full_argv.extend(original.to_argv());
        let parsed = HelperArgs::parse_from_args(full_argv)
            .expect("sentinel flag should trigger helper parsing")
            .expect("valid helper args should parse");
        assert_eq!(parsed, original);
    }

    #[test]
    fn helper_args_ignore_normal_app_invocation_and_reject_invalid_values() {
        assert!(HelperArgs::parse_from_args([OsString::from("myagent-desktop")]).is_none());
        assert!(HelperArgs::parse_from_args([
            OsString::from("myagent-desktop"),
            OsString::from("--some-other-flag"),
        ])
        .is_none());

        assert!(HelperArgs::parse_from_args([
            OsString::from("myagent-desktop"),
            OsString::from(HELPER_FLAG),
            OsString::from("--pid"),
            OsString::from("0"),
            OsString::from("--exe"),
            OsString::from("/Applications/Ocira.app/Contents/MacOS/myagent-desktop"),
        ])
        .unwrap()
        .is_err());

        assert!(HelperArgs::parse_from_args([
            OsString::from("myagent-desktop"),
            OsString::from(HELPER_FLAG),
            OsString::from("--pid"),
            OsString::from("123"),
            OsString::from("--exe"),
            OsString::from("/Applications/Ocira.app/Contents/MacOS/myagent-desktop"),
            OsString::from("--bundle"),
            OsString::from("relative/Ocira.app"),
        ])
        .unwrap()
        .is_err());
    }

    #[test]
    fn relaunch_gate_prevents_concurrent_relaunch_and_resets_on_error() {
        let gate = RelaunchGate::default();
        {
            let first = GateReset::acquire(&gate);
            assert!(first.is_some());
            assert!(GateReset::acquire(&gate).is_none());
        }
        // Dropped without commit -> gate resets so user can retry.
        {
            let mut second = GateReset::acquire(&gate).expect("gate should reset after drop");
            second.commit();
        }
        // Committed -> stays latched during process exit.
        assert!(GateReset::acquire(&gate).is_none());
    }

    #[test]
    fn resolve_plan_survives_in_place_bundle_replacement() {
        let base = std::env::temp_dir().join(format!(
            "ocira-relaunch-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let bundle = base.join("Ocira.app");
        let exe = bundle.join("Contents").join("MacOS").join("myagent-desktop");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"old-build").unwrap();

        let ctx = LaunchContext::from_executable(exe.clone(), true);

        // Simulate tauri-plugin-updater moving the old .app aside and placing
        // a brand-new .app directory (new inode) at the exact same path.
        let backup = base.join("backup-old.app");
        std::fs::rename(&bundle, &backup).unwrap();
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"new-build").unwrap();

        let plan = ctx.resolve_plan(9876).expect("plan should resolve after swap");
        assert_eq!(plan.helper_exe, exe);
        assert_eq!(plan.args.exe, exe);
        assert_eq!(plan.args.bundle.as_deref(), Some(bundle.as_path()));
        assert_eq!(plan.args.pid, 9876);
        assert_eq!(std::fs::read(&plan.helper_exe).unwrap(), b"new-build");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_plan_errors_when_executable_missing() {
        let missing = PathBuf::from("/nonexistent-ocira-dir/Ocira.app/Contents/MacOS/myagent-desktop");
        let ctx = LaunchContext::from_executable(missing, true);
        let err = ctx.resolve_plan(1234).unwrap_err();
        assert!(err.contains("未找到"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_kevent_abi_and_process_exit_watcher_work() {
        assert_eq!(std::mem::size_of::<sys::Kevent>(), 32);
        assert_eq!(std::mem::size_of::<sys::Timespec>(), 16);

        let mut child = Command::new("/bin/sleep")
            .arg("0.1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let watcher = sys::ProcessExitWatcher::arm(child.id()).expect("arm kqueue");
        assert_eq!(watcher.wait(Duration::from_secs(5)), WaitOutcome::Exited);
        let _ = child.wait();

        // Already-exited PID resolves cleanly without error.
        let dead = sys::ProcessExitWatcher::arm(u32::from(u16::MAX) * 1000)
            .expect("arm on nonexistent pid");
        assert_eq!(dead.wait(Duration::from_millis(50)), WaitOutcome::Exited);
    }
}
