use std::{
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Condvar, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tauri::Emitter;

use crate::{account::LaunchAccount, java, settings::Settings};

pub(crate) mod args;
mod pipeline;

#[cfg(target_os = "windows")]
mod win_job {
    use std::{ffi::c_void, os::windows::io::AsRawHandle, process::Child, ptr};

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> *mut c_void;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn TerminateJobObject(job: *mut c_void, exit_code: u32) -> i32;
        fn CloseHandle(handle: isize) -> i32;
    }

    pub struct JobHandle(*mut c_void);

    // Job 句柄只通过 Win32 原子调用操作，可在监视线程与停止命令间共享引用。
    unsafe impl Send for JobHandle {}
    unsafe impl Sync for JobHandle {}

    impl JobHandle {
        pub fn attach(child: &Child) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(ptr::null_mut(), ptr::null());
                if job.is_null() {
                    return None;
                }
                if AssignProcessToJobObject(job, child.as_raw_handle()) == 0 {
                    CloseHandle(job as isize);
                    return None;
                }
                Some(Self(job))
            }
        }

        pub fn terminate(&self) -> bool {
            unsafe { TerminateJobObject(self.0, 1) != 0 }
        }
    }

    impl Drop for JobHandle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0 as isize);
            }
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameStatus {
    pub version_id: String,
    pub pid: u32,
    pub started_at: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogLine {
    pub version_id: String,
    pub pid: u32,
    pub line: String,
    pub stream: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameExit {
    pub version_id: String,
    pub pid: u32,
    pub started_at: u64,
    pub exited_at: u64,
    pub exit_code: Option<i32>,
    pub stopped: bool,
    pub abnormal: bool,
    pub error: String,
    pub analysis: Option<crate::analysis::LogAnalysis>,
    pub log_tail: Vec<String>,
}

struct GameControl {
    finished: Option<GameExit>,
    announce: bool,
}

pub struct GameHandle {
    child: Mutex<Child>,
    #[cfg(target_os = "windows")]
    job: Option<win_job::JobHandle>,
    status: GameStatus,
    control: Mutex<GameControl>,
    wake: Condvar,
    stop_requested: AtomicBool,
}

impl GameHandle {
    fn new(child: Child, status: GameStatus) -> Self {
        #[cfg(target_os = "windows")]
        let job = win_job::JobHandle::attach(&child);
        Self {
            child: Mutex::new(child),
            #[cfg(target_os = "windows")]
            job,
            status,
            control: Mutex::new(GameControl {
                finished: None,
                announce: false,
            }),
            wake: Condvar::new(),
            stop_requested: AtomicBool::new(false),
        }
    }

    fn is_finished(&self) -> bool {
        self.control
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .finished
            .is_some()
    }

    fn wait_finished_timeout(&self, timeout: Duration) -> Option<GameExit> {
        let deadline = Instant::now() + timeout;
        let mut control = self
            .control
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        loop {
            if let Some(exit) = control.finished.clone() {
                return Some(exit);
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let (guard, _) = self
                .wake
                .wait_timeout(control, deadline.saturating_duration_since(now))
                .unwrap_or_else(|error| error.into_inner());
            control = guard;
        }
    }

    fn announce_after_grace(&self) -> Result<(), GameExit> {
        let deadline = Instant::now() + Duration::from_millis(1500);
        let mut control = self
            .control
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        loop {
            if let Some(exit) = control.finished.clone() {
                return Err(exit);
            }
            let now = Instant::now();
            if now >= deadline {
                control.announce = true;
                return Ok(());
            }
            let (guard, _) = self
                .wake
                .wait_timeout(control, deadline.saturating_duration_since(now))
                .unwrap_or_else(|error| error.into_inner());
            control = guard;
        }
    }

    fn complete(&self, exit: &GameExit) -> bool {
        let mut control = self
            .control
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if control.finished.is_none() {
            control.finished = Some(exit.clone());
        }
        let announce = control.announce;
        self.wake.notify_all();
        announce
    }
}

pub type GameState = Arc<Mutex<Vec<Arc<GameHandle>>>>;

pub fn launch(
    app: &tauri::AppHandle,
    game: &GameState,
    settings: &Settings,
    account: &LaunchAccount,
    version_id: &str,
) -> Result<GameStatus, String> {
    let handle = app.clone();
    let mut reporter = pipeline::Reporter::new(version_id, move |event| {
        let _ = handle.emit("game://stage", event);
    });

    let patch = reporter.step("resolve", || {
        crate::version::patch::build(settings, version_id)
    })?;
    let runtime = reporter.step("java", || {
        java::pick(&patch.settings.java_path, patch.required_java)
    })?;
    let args = reporter.step("arguments", || {
        args::build(&patch, &patch.settings, account)
    })?;
    // 首次进入游戏时直接落到简体中文，并关闭辅助功能引导页。
    let _ = ensure_chinese_language(&patch.game_root);
    let (mut child, log_path) = reporter.step("spawn", || {
        let log_path = game_log(&patch.game_root)?;
        let child = spawn(&runtime.path, &args, &patch.game_root)?;
        Ok((child, log_path))
    })?;

    let pid = child.id();
    let version = version_id.to_owned();
    let level = patch.settings.log_level.clone();
    let verbose_stderr = patch.settings.error_report;
    let (log_done_tx, log_done_rx) = mpsc::channel::<()>();
    let mut reader_count = 0;

    if let Some(stream) = child.stdout.take() {
        spawn_log_reader(
            app.clone(),
            version.clone(),
            pid,
            stream,
            "stdout",
            log_path.clone(),
            level.clone(),
            verbose_stderr,
            log_done_tx.clone(),
        );
        reader_count += 1;
    }
    if let Some(stream) = child.stderr.take() {
        spawn_log_reader(
            app.clone(),
            version.clone(),
            pid,
            stream,
            "stderr",
            log_path,
            level,
            verbose_stderr,
            log_done_tx.clone(),
        );
        reader_count += 1;
    }
    drop(log_done_tx);

    let status = GameStatus {
        version_id: version_id.to_owned(),
        pid,
        started_at: now_ms(),
    };
    let handle = Arc::new(GameHandle::new(child, status.clone()));
    game.lock()
        .unwrap_or_else(|error| error.into_inner())
        .push(handle.clone());

    let monitor_app = app.clone();
    let monitor_game = game.clone();
    let monitor_handle = handle.clone();
    let monitor_version = version_id.to_owned();
    let monitor_game_dir = patch.game_dir.clone();
    let monitor = std::thread::Builder::new()
        .name(format!("game-monitor-{pid}"))
        .spawn(move || {
            monitor_process(
                monitor_app,
                monitor_game,
                monitor_handle,
                monitor_version,
                monitor_game_dir,
                log_done_rx,
                reader_count,
            );
        });
    if let Err(error) = monitor {
        game.lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|item| !Arc::ptr_eq(item, &handle));
        let mut child = handle
            .child
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("创建进程监视线程失败：{error}"));
    }

    if let Err(exit) = handle.announce_after_grace() {
        return Err(startup_failure_message(&exit));
    }
    reporter.finish();
    Ok(status)
}
/// javaw 不写标准输出，抓日志必须用 java.exe，并用 CREATE_NO_WINDOW 避免弹控制台。
fn spawn(runtime: &str, args: &[String], game_root: &Path) -> Result<Child, String> {
    let mut command = Command::new(runtime);
    command
        .args(args)
        .current_dir(game_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
        .spawn()
        .map_err(|error| format!("创建进程失败：{error}"))
}
#[cfg(target_os = "windows")]
fn request_window_close(pid: u32) -> bool {
    use std::ffi::c_void;

    #[repr(C)]
    struct EnumState {
        pid: u32,
        sent: bool,
    }

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(
            callback: unsafe extern "system" fn(*mut c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn GetWindowThreadProcessId(window: *mut c_void, pid: *mut u32) -> u32;
        fn IsWindowVisible(window: *mut c_void) -> i32;
        fn PostMessageW(window: *mut c_void, message: u32, wparam: usize, lparam: isize) -> i32;
    }

    unsafe extern "system" fn callback(window: *mut c_void, lparam: isize) -> i32 {
        let state = &mut *(lparam as *mut EnumState);
        let mut owner = 0u32;
        GetWindowThreadProcessId(window, &mut owner);
        if owner == state.pid
            && IsWindowVisible(window) != 0
            && PostMessageW(window, 0x0010, 0, 0) != 0
        {
            state.sent = true;
        }
        1
    }

    let mut state = EnumState { pid, sent: false };
    unsafe {
        EnumWindows(callback, &mut state as *mut EnumState as isize);
    }
    state.sent
}

fn terminate_process_tree(handle: &GameHandle, pid: u32) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        if let Some(job) = &handle.job {
            if job.terminate() {
                return Ok(());
            }
        }
        let status = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .status();
        if matches!(status, Ok(result) if result.success()) {
            return Ok(());
        }
    }
    let mut child = handle
        .child
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    child.kill().map_err(|error| error.to_string())
}

pub fn stop(game: &GameState, pid: u32) -> Result<(), String> {
    let handle = {
        let guard = game.lock().unwrap_or_else(|error| error.into_inner());
        guard
            .iter()
            .find(|handle| handle.status.pid == pid)
            .cloned()
    };
    let Some(handle) = handle else {
        return Err("没有正在运行的游戏".to_owned());
    };
    if handle.is_finished() {
        return Err("游戏进程已经结束".to_owned());
    }
    handle.stop_requested.store(true, Ordering::SeqCst);
    #[cfg(target_os = "windows")]
    if request_window_close(pid)
        && handle
            .wait_finished_timeout(Duration::from_secs(2))
            .is_some()
    {
        return Ok(());
    }
    let killed = terminate_process_tree(&handle, pid);
    if let Err(error) = killed {
        handle.stop_requested.store(false, Ordering::SeqCst);
        return Err(format!("结束进程失败：{error}"));
    }
    if handle
        .wait_finished_timeout(Duration::from_secs(5))
        .is_some()
    {
        Ok(())
    } else {
        Err("结束请求已发送，但进程尚未退出".to_owned())
    }
}

pub fn status(game: &GameState) -> Vec<GameStatus> {
    game.lock()
        .unwrap_or_else(|error| error.into_inner())
        .iter()
        .filter(|handle| !handle.is_finished())
        .map(|handle| handle.status.clone())
        .collect()
}

fn exit_is_abnormal(exit_code: Option<i32>, stopped: bool, monitor_error: &str) -> bool {
    !stopped && (exit_code != Some(0) || !monitor_error.is_empty())
}

fn startup_failure_message(exit: &GameExit) -> String {
    let reason = if !exit.error.is_empty() {
        exit.error.clone()
    } else {
        match exit.exit_code {
            Some(code) => format!("退出码 {code}"),
            None => "退出码未知".to_owned(),
        }
    };
    let mut message = format!("游戏进程在启动阶段退出（{reason}）");
    if let Some(analysis) = &exit.analysis {
        for issue in analysis.issues.iter().take(3) {
            message.push_str(&format!("；{}：{}", issue.title, issue.suggestion));
        }
    }
    message
}

fn wait_log_readers(done: mpsc::Receiver<()>, count: usize) {
    let deadline = Instant::now() + Duration::from_secs(2);
    for _ in 0..count {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || done.recv_timeout(remaining).is_err() {
            break;
        }
    }
}

fn watch_child(handle: &GameHandle) -> (Option<i32>, String) {
    loop {
        let status = {
            let mut child = handle
                .child
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            child.try_wait()
        };
        match status {
            Ok(Some(status)) => return (status.code(), String::new()),
            Ok(None) => std::thread::sleep(Duration::from_millis(80)),
            Err(error) => return (None, format!("读取进程退出状态失败：{error}")),
        }
    }
}

fn monitor_process(
    app: tauri::AppHandle,
    game: GameState,
    handle: Arc<GameHandle>,
    version_id: String,
    game_dir: PathBuf,
    log_done: mpsc::Receiver<()>,
    reader_count: usize,
) {
    let (exit_code, monitor_error) = watch_child(&handle);
    wait_log_readers(log_done, reader_count);
    let stopped = handle.stop_requested.load(Ordering::SeqCst);
    let abnormal = exit_is_abnormal(exit_code, stopped, &monitor_error);
    let analysis = if abnormal {
        crate::analysis::analyze(&game_dir, &version_id).ok()
    } else {
        None
    };
    let log_tail = read_log_tail(&log_path(&game_dir, &version_id), 120).unwrap_or_default();
    let exit = GameExit {
        version_id,
        pid: handle.status.pid,
        started_at: handle.status.started_at,
        exited_at: now_ms(),
        exit_code,
        stopped,
        abnormal,
        error: monitor_error,
        analysis,
        log_tail,
    };
    let announce = handle.complete(&exit);
    game.lock()
        .unwrap_or_else(|error| error.into_inner())
        .retain(|item| !Arc::ptr_eq(item, &handle));
    if announce {
        let _ = app.emit("game://exited", &exit);
    }
}

const LOG_ROTATE_BYTES: u64 = 5 * 1024 * 1024;
const LOG_TAIL_MAX_BYTES: u64 = 1024 * 1024;

fn rotate_log_if_needed(path: &Path, max_bytes: u64) -> Result<bool, String> {
    let Ok(metadata) = fs::metadata(path) else {
        return Ok(false);
    };
    if metadata.len() < max_bytes {
        return Ok(false);
    }
    let mut backup = path.as_os_str().to_os_string();
    backup.push(".1");
    let backup = PathBuf::from(backup);
    if backup.exists() {
        fs::remove_file(&backup).map_err(|error| format!("清理旧日志备份失败：{error}"))?;
    }
    fs::rename(path, &backup).map_err(|error| format!("轮转启动日志失败：{error}"))?;
    Ok(true)
}

fn game_log(game_dir: &Path) -> Result<PathBuf, String> {
    let dir = game_dir.join("logs");
    fs::create_dir_all(&dir).map_err(|error| format!("创建日志目录失败：{error}"))?;
    let path = dir.join("turf-launcher.log");
    // 每次启动最多轮转一次；失败不阻断启动，继续追加当前文件。
    let _ = rotate_log_if_needed(&path, LOG_ROTATE_BYTES);
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| format!("创建日志文件失败：{error}"))?;
    let _ = writeln!(file, "\n===== 启动 {} =====", local_stamp());
    Ok(path)
}

/// 启动器写入的会话日志位置；实例统一使用版本独立目录，缺失时回落到全局日志目录。
pub fn log_path(game_dir: &Path, version_id: &str) -> PathBuf {
    crate::instance::game_root(game_dir, version_id)
        .unwrap_or_else(|| game_dir.to_path_buf())
        .join("logs")
        .join("turf-launcher.log")
}

/// 只取最后一次启动之后的日志尾部；游戏输出可能含非 UTF-8 字节，按有损解码处理。
pub fn read_log_tail(path: &Path, limit: usize) -> Result<Vec<String>, String> {
    let mut file = fs::File::open(path).map_err(|error| format!("读取启动日志失败：{error}"))?;
    let len = file
        .metadata()
        .map_err(|error| format!("读取启动日志失败：{error}"))?
        .len();
    let offset = len.saturating_sub(LOG_TAIL_MAX_BYTES);
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("读取启动日志失败：{error}"))?;
    let mut bytes = Vec::with_capacity((len - offset) as usize);
    file.read_to_end(&mut bytes)
        .map_err(|error| format!("读取启动日志失败：{error}"))?;
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = text.lines().collect();
    // 从文件中间开始读时第一行可能被截断，丢弃后仍按最后一次启动头截取。
    if offset > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    let begin = lines
        .iter()
        .rposition(|line| line.starts_with("===== 启动"))
        .unwrap_or(0);
    let session = &lines[begin..];
    let start = session.len().saturating_sub(limit.clamp(1, 2000));
    Ok(session[start..]
        .iter()
        .map(|line| (*line).to_owned())
        .collect())
}

/// options.txt 是 Minecraft 的客户端设置；首次进入时补上语言与引导标记。
/// 只补缺失的项，已存在的一律不动：玩家自己改过语言后再启动不该被改回去。
fn ensure_chinese_language(game_root: &Path) -> Result<(), String> {
    let path = game_root.join("options.txt");
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        // 读不了（非 UTF-8、被占用）时保持原文件不动，不能把空文本写回去覆盖玩家设置。
        Err(error) => {
            eprintln!("[launch] 跳过 options.txt 语言补全：{error}");
            return Ok(());
        }
    };
    let mut lines: Vec<String> = text.lines().map(str::to_owned).collect();
    let has_lang = lines.iter().any(|line| line.starts_with("lang:"));
    let has_onboard = lines
        .iter()
        .any(|line| line.starts_with("onboardAccessibility:"));
    if has_lang && has_onboard {
        return Ok(());
    }

    if !has_lang {
        lines.push("lang:zh_cn".to_owned());
    }
    if !has_onboard {
        lines.push("onboardAccessibility:false".to_owned());
    }

    let tmp = path.with_extension("txt.turf-tmp");
    fs::write(&tmp, format!("{}\n", lines.join("\n")))
        .map_err(|error| format!("写入 Minecraft 语言设置失败：{error}"))?;
    if let Err(error) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("替换 Minecraft 语言设置失败：{error}"));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn local_stamp() -> String {
    #[repr(C)]
    #[derive(Default)]
    struct SystemTime {
        year: u16,
        month: u16,
        day_of_week: u16,
        day: u16,
        hour: u16,
        minute: u16,
        second: u16,
        milliseconds: u16,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetLocalTime(time: *mut SystemTime);
    }

    let mut time = SystemTime::default();
    unsafe { GetLocalTime(&mut time) };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        time.year, time.month, time.day, time.hour, time.minute, time.second
    )
}

#[cfg(not(target_os = "windows"))]
fn local_stamp() -> String {
    now_ms().to_string()
}

/// 游戏进程的 stdout/stderr 同时写入 turf-launcher.log 并通过事件推给界面；
/// 事件在读取线程里发，避免阻塞启动命令返回。
fn spawn_log_reader(
    app: tauri::AppHandle,
    version_id: String,
    pid: u32,
    stream: impl Read + Send + 'static,
    kind: &'static str,
    path: PathBuf,
    level: String,
    verbose_stderr: bool,
    done: mpsc::Sender<()>,
) {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stream);
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .ok();
        let mut buffer = Vec::new();

        loop {
            buffer.clear();
            match reader.read_until(b'\n', &mut buffer) {
                Ok(0) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buffer).trim_end().to_owned();
                    if !(kind == "stderr" && verbose_stderr) && !keep(&level, &line) {
                        continue;
                    }
                    if let Some(file) = file.as_mut() {
                        let _ = writeln!(file, "{line}");
                    }
                    if !line.is_empty() {
                        let _ = app.emit(
                            "game://log",
                            LogLine {
                                version_id: version_id.clone(),
                                pid,
                                line,
                                stream: kind.to_owned(),
                            },
                        );
                    }
                }
                Err(_) => break,
            }
        }
        let _ = done.send(());
    });
}

/// Minecraft 的日志行形如 `[08:18:07] [Client thread/INFO]: ...`，按方括号里的级别过滤。
fn keep(level: &str, line: &str) -> bool {
    let error = line.contains("/ERROR]") || line.contains("/FATAL]");
    let warn = line.contains("/WARN]");
    match level {
        "error" => error,
        "warn" => error || warn,
        "debug" => true,
        _ => !line.contains("/DEBUG]") && !line.contains("/TRACE]"),
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options_dir(case: &str) -> PathBuf {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("turf-options-{}-{case}", now_ms()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn preserves_language_the_player_already_chose() {
        let dir = options_dir("preserve");
        fs::write(
            dir.join("options.txt"),
            "lang:en_us\nonboardAccessibility:true\nfov:0.5\n",
        )
        .expect("seed options");

        ensure_chinese_language(&dir).expect("write options");

        let text = fs::read_to_string(dir.join("options.txt")).expect("read options");
        assert!(text.contains("lang:en_us"), "玩家选的语言被改掉了：{text}");
        assert!(
            text.contains("onboardAccessibility:true"),
            "玩家关掉的引导被改回来了：{text}"
        );
        assert!(text.contains("fov:0.5"), "其他设置不该被丢：{text}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fills_missing_language_and_onboarding() {
        let dir = options_dir("fill");
        fs::write(dir.join("options.txt"), "fov:0.5\n").expect("seed options");

        ensure_chinese_language(&dir).expect("write options");

        let text = fs::read_to_string(dir.join("options.txt")).expect("read options");
        assert!(text.contains("lang:zh_cn"), "缺失的语言项应补上：{text}");
        assert!(
            text.contains("onboardAccessibility:false"),
            "缺失的引导项应补上：{text}"
        );
        assert!(text.contains("fov:0.5"), "其他设置不该被丢：{text}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn log_path_uses_instance_directory() {
        let game_dir = std::env::temp_dir().join(format!("turf-log-path-{}", now_ms()));
        let version_id = "26.4 Fabric";
        let path = log_path(&game_dir, version_id);
        assert_eq!(
            path,
            game_dir
                .join("versions")
                .join(version_id)
                .join("logs")
                .join("turf-launcher.log")
        );
    }

    #[test]
    fn exit_classification_distinguishes_normal_stopped_and_crash() {
        assert!(!exit_is_abnormal(Some(0), false, ""));
        assert!(exit_is_abnormal(Some(1), false, ""));
        assert!(exit_is_abnormal(None, false, ""));
        assert!(exit_is_abnormal(Some(0), false, "读取退出状态失败"));
        assert!(!exit_is_abnormal(Some(1), true, ""));
        assert!(!exit_is_abnormal(None, true, "读取退出状态失败"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn completed_process_before_grace_is_returned_without_announcement() {
        let child = Command::new("cmd")
            .args(["/C", "exit", "0"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn cmd");
        let handle = GameHandle::new(
            child,
            GameStatus {
                version_id: "test".to_owned(),
                pid: 1,
                started_at: 1,
            },
        );
        let (exit_code, monitor_error) = watch_child(&handle);
        assert!(monitor_error.is_empty());
        let exit = GameExit {
            version_id: "test".to_owned(),
            pid: 1,
            started_at: 1,
            exited_at: 2,
            exit_code,
            stopped: false,
            abnormal: exit_is_abnormal(exit_code, false, ""),
            error: monitor_error,
            analysis: None,
            log_tail: Vec::new(),
        };
        assert!(!handle.complete(&exit), "启动宽限期内退出不应广播事件");
        assert!(handle.is_finished());
        let returned = handle
            .announce_after_grace()
            .expect_err("早退应返回给启动命令");
        assert_eq!(returned.exit_code, Some(0));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn watch_child_reports_nonzero_exit_code() {
        let child = Command::new("cmd")
            .args(["/C", "exit", "7"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn cmd");
        let handle = GameHandle::new(
            child,
            GameStatus {
                version_id: "test".to_owned(),
                pid: 1,
                started_at: 1,
            },
        );
        let (exit_code, monitor_error) = watch_child(&handle);
        assert_eq!(exit_code, Some(7));
        assert!(monitor_error.is_empty());
        assert!(exit_is_abnormal(exit_code, false, &monitor_error));
        assert!(!exit_is_abnormal(exit_code, true, &monitor_error));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn terminate_process_tree_ends_live_windows_process() {
        let child = Command::new("cmd")
            .args(["/C", "ping", "-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn cmd");
        let pid = child.id();
        let handle = GameHandle::new(
            child,
            GameStatus {
                version_id: "test".to_owned(),
                pid,
                started_at: 1,
            },
        );
        assert!(handle.job.is_some(), "测试进程应成功加入 Job Object");
        terminate_process_tree(&handle, pid).expect("terminate tree");
        let status = handle
            .child
            .lock()
            .expect("child lock")
            .wait()
            .expect("reap child");
        assert!(!status.success());
    }

    #[test]
    fn startup_failure_message_contains_code_and_top_issue() {
        let exit = GameExit {
            version_id: "1.20.1".to_owned(),
            pid: 42,
            started_at: 1,
            exited_at: 2,
            exit_code: Some(1),
            stopped: false,
            abnormal: true,
            error: String::new(),
            analysis: Some(crate::analysis::LogAnalysis {
                source: "turf-launcher.log".to_owned(),
                scanned: 3,
                issues: vec![crate::analysis::LogIssue {
                    severity: "error".to_owned(),
                    title: "内存不足".to_owned(),
                    detail: "java.lang.OutOfMemoryError".to_owned(),
                    suggestion: "调高内存上限".to_owned(),
                    line: 2,
                }],
            }),
            log_tail: Vec::new(),
        };
        let message = startup_failure_message(&exit);
        assert!(message.contains("退出码 1"), "{message}");
        assert!(message.contains("内存不足"), "{message}");
        assert!(message.contains("调高内存上限"), "{message}");
    }

    #[test]
    fn rotates_oversized_log_and_keeps_one_backup() {
        let dir = std::env::temp_dir().join(format!("turf-rotate-{}", now_ms()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("turf-launcher.log");
        fs::write(&path, vec![b'a'; 64]).expect("seed log");
        assert!(rotate_log_if_needed(&path, 32).expect("rotate"));
        assert!(!path.exists());
        let backup = dir.join("turf-launcher.log.1");
        assert_eq!(fs::metadata(&backup).expect("backup").len(), 64);
        fs::write(&path, b"new").expect("write new log");
        assert!(!rotate_log_if_needed(&path, 32).expect("small log stays"));
        assert!(path.exists());
        assert!(rotate_log_if_needed(&path, 2).expect("rotate again"));
        assert_eq!(fs::read(&backup).expect("new backup"), b"new");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn log_tail_is_bounded_and_starts_at_last_session() {
        let dir = std::env::temp_dir().join(format!("turf-tail-{}", now_ms()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("turf-launcher.log");
        let mut text = String::from("old\n===== 启动 old =====\nold line\n");
        text.push_str(&"x".repeat((LOG_TAIL_MAX_BYTES + 100) as usize));
        text.push_str("\n===== 启动 new =====\nnew1\nnew2\n");
        fs::write(&path, text).expect("write log");
        assert_eq!(
            read_log_tail(&path, 2).expect("tail"),
            vec!["new1".to_owned(), "new2".to_owned()]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn language_patch_preserves_unreadable_and_complete_options() {
        let dir = std::env::temp_dir().join(format!("turf-options-guard-{}", now_ms()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("options.txt");

        ensure_chinese_language(&dir).expect("create missing options");
        let created = fs::read_to_string(&path).expect("read created");
        assert!(created.contains("lang:zh_cn"));
        assert!(created.contains("onboardAccessibility:false"));

        let complete = "fov:0.5\nlang:en_us\nonboardAccessibility:true\n";
        fs::write(&path, complete).expect("write complete options");
        ensure_chinese_language(&dir).expect("complete options untouched");
        assert_eq!(fs::read_to_string(&path).expect("read complete"), complete);

        let invalid = [0xff_u8, 0xfe, 0x00, b'f', b'o', b'v'];
        fs::write(&path, invalid).expect("write invalid options");
        ensure_chinese_language(&dir).expect("unreadable options skipped");
        assert_eq!(fs::read(&path).expect("read invalid"), invalid);
        let _ = fs::remove_dir_all(&dir);
    }
}
