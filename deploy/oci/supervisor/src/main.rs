//! Zero-crate Rust PID 1 supervisor for xBloom Studio OCI containers.
//!
//! Responsibilities:
//! - While running as root, loads two separate environment files:
//!   - `XBLOOM_BASE_ENV_FILE` (default `/etc/xbloom-studio/environment`) -> `base_env`
//!   - `XBLOOM_WEB_ENV_FILE` (default `/etc/xbloom-studio/design.env`, optional) -> merged into `web_env`
//!   `design.env` (AI provider API keys) is ONLY passed to `xbloom-web`, never to
//!   `xbloom-bridge` or `xbloom-bridge stop`.
//! - Applies `umask(0o077)` and permanently drops privileges via
//!   `setgroups(0, NULL)` -> `setgid(gid)` -> `setuid(uid)` using `XBLOOM_UID`
//!   (default `999`) and `XBLOOM_GID` (default `991`). Aborts immediately on any error.
//! - Supervises `bridge` and `web` independently (never blocking `web` on `bridge`
//!   readiness), reaps all zombies (`waitpid(-1, WNOHANG)`), and restarts crashed
//!   children with backoff (`2s -> 5s -> 10s`) unless stopping or quiesced.
//! - Signal semantics:
//!   - `SIGTERM` / `SIGINT` ALWAYS take priority over `SIGHUP` and `SIGUSR1`.
//!     Inhibits all restarts, sends `SIGTERM` to `web`, runs guarded-timeout
//!     `xbloom_ble.bridge stop --force` with `base_env` (15s timeout), waits up to
//!     25s for both children, `SIGKILL`s stragglers, and exits `0`.
//!   - `SIGHUP` (only when not stopping): gracefully restarts `web` (`SIGTERM`,
//!     wait up to 15s, `SIGKILL` fallback) with cached `web_env`, also clearing
//!     any prior `SIGUSR1` quiesce state, leaving `bridge` PID untouched.
//!   - `SIGUSR1` (only when not stopping): quiesces `web` only (`SIGTERM`, wait up
//!     to 15s, `SIGKILL` fallback) and inhibits `web` restarts until `SIGHUP`
//!     (resume) or `SIGTERM` (shutdown), leaving `bridge` PID untouched so safe
//!     upgrades can run a non-`--force` `bridge stop`.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io;
use std::path::Path;
use std::time::Duration;

const DEFAULT_BASE_ENV_FILE: &str = "/etc/xbloom-studio/environment";
const DEFAULT_WEB_ENV_FILE: &str = "/etc/xbloom-studio/design.env";
const DEFAULT_PYTHON_BIN: &str = "/opt/xbloom-studio/venv/bin/python";
const DEFAULT_CURRENT_DIR: &str = "/opt/xbloom-studio/current";
const DEFAULT_UID: u32 = 999;
const DEFAULT_GID: u32 = 991;
const DEFAULT_PATH: &str = "/opt/xbloom-studio/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const DEFAULT_HOME: &str = "/var/lib/xbloom-studio";
const DEFAULT_LANG: &str = "C.UTF-8";

#[cfg_attr(not(unix), allow(dead_code))]
const BRIDGE_STOP_TIMEOUT: Duration = Duration::from_secs(15);
#[cfg_attr(not(unix), allow(dead_code))]
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_secs(25);
#[cfg_attr(not(unix), allow(dead_code))]
const WEB_STOP_TIMEOUT: Duration = Duration::from_secs(15);
#[cfg_attr(not(unix), allow(dead_code))]
const KILL_REAP_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg_attr(not(unix), allow(dead_code))]
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const RESTART_BACKOFF_SECS: [u64; 3] = [2, 5, 10];
#[cfg_attr(not(unix), allow(dead_code))]
const STABLE_UPTIME_SECS: u64 = 60;

/// Non-secret container environment variables that may provide defaults before
/// overlaying `XBLOOM_BASE_ENV_FILE`.
const INHERITED_SAFE_KEYS: &[&str] = &["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM"];

pub type EnvMap = BTreeMap<String, String>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalAction {
    None,
    Stop,
    ReloadWeb,
    QuiesceWeb,
}

/// Pure signal priority resolver.
///
/// `SIGTERM`/`SIGINT` always take precedence over `SIGHUP` and `SIGUSR1`.
/// Once `stopping` is true, reload and quiesce signals are permanently suppressed.
pub fn resolve_signal_action(
    stopping: bool,
    term_requested: bool,
    hup_requested: bool,
    usr1_requested: bool,
) -> SignalAction {
    if stopping || term_requested {
        return SignalAction::Stop;
    }
    if hup_requested {
        return SignalAction::ReloadWeb;
    }
    if usr1_requested {
        return SignalAction::QuiesceWeb;
    }
    SignalAction::None
}

/// Compute restart backoff delay in seconds: 2s -> 5s -> 10s (capped).
pub fn backoff_delay(consecutive_failures: usize) -> Duration {
    let idx = consecutive_failures.min(RESTART_BACKOFF_SECS.len() - 1);
    Duration::from_secs(RESTART_BACKOFF_SECS[idx])
}

fn is_valid_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Strip an unquoted inline comment (`<whitespace>#...`).
fn strip_inline_comment(value: &str) -> &str {
    let bytes = value.as_bytes();
    for i in 1..bytes.len() {
        if bytes[i] == b'#' && (bytes[i - 1] == b' ' || bytes[i - 1] == b'\t') {
            return value[..i].trim_end();
        }
    }
    value.trim_end()
}

/// Parse a systemd-style environment file value with optional single or double quotes.
fn parse_env_value(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim_start();
    if let Some(rest) = trimmed.strip_prefix('\'') {
        let mut out = String::new();
        let mut chars = rest.char_indices();
        for (idx, ch) in &mut chars {
            if ch == '\'' {
                let tail = rest[idx + 1..].trim();
                if !tail.is_empty() && !tail.starts_with('#') {
                    return Err(format!("unexpected trailing characters after single-quoted value: {tail}"));
                }
                return Ok(out);
            }
            out.push(ch);
        }
        return Err("unterminated single-quoted value".to_string());
    }
    if let Some(rest) = trimmed.strip_prefix('"') {
        let mut out = String::new();
        let mut chars = rest.char_indices();
        while let Some((idx, ch)) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some((_, 'n')) => out.push('\n'),
                    Some((_, 'r')) => out.push('\r'),
                    Some((_, 't')) => out.push('\t'),
                    Some((_, '\\')) => out.push('\\'),
                    Some((_, '"')) => out.push('"'),
                    Some((_, '$')) => out.push('$'),
                    Some((_, other)) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => return Err("unterminated escape sequence in double-quoted value".to_string()),
                }
            } else if ch == '"' {
                let tail = rest[idx + 1..].trim();
                if !tail.is_empty() && !tail.starts_with('#') {
                    return Err(format!("unexpected trailing characters after double-quoted value: {tail}"));
                }
                return Ok(out);
            } else {
                out.push(ch);
            }
        }
        return Err("unterminated double-quoted value".to_string());
    }
    Ok(strip_inline_comment(trimmed).to_string())
}

/// Parse an environment file into a sorted key/value map.
pub fn parse_env_file_contents(contents: &str) -> Result<EnvMap, String> {
    let mut map = EnvMap::new();
    for (idx, raw_line) in contents.lines().enumerate() {
        let line_no = idx + 1;
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line
            .strip_prefix("export ")
            .map(str::trim_start)
            .unwrap_or(line);
        let Some((raw_key, raw_val)) = line.split_once('=') else {
            return Err(format!("line {line_no}: expected KEY=VALUE"));
        };
        let key = raw_key.trim();
        if !is_valid_env_key(key) {
            return Err(format!("line {line_no}: invalid environment key '{key}'"));
        }
        let val = parse_env_value(raw_val).map_err(|e| format!("line {line_no}: {e}"))?;
        map.insert(key.to_string(), val);
    }
    Ok(map)
}

/// Load an environment file. When `optional` is true, a missing file yields an empty map.
pub fn load_env_file(path: &Path, optional: bool) -> Result<EnvMap, String> {
    match fs::read_to_string(path) {
        Ok(contents) => parse_env_file_contents(&contents)
            .map_err(|e| format!("failed to parse env file '{}': {e}", path.display())),
        Err(err) if optional && err.kind() == io::ErrorKind::NotFound => Ok(EnvMap::new()),
        Err(err) => Err(format!("failed to read env file '{}': {err}", path.display())),
    }
}

/// Build isolated `bridge` and `web` environments.
///
/// `design_env` entries are strictly restricted to `web_env` and never appear in `bridge_env`.
pub fn build_isolated_envs(
    inherited_safe: &EnvMap,
    base_file_env: &EnvMap,
    design_file_env: &EnvMap,
) -> (EnvMap, EnvMap) {
    let mut base_env = EnvMap::new();
    base_env.insert("PATH".to_string(), DEFAULT_PATH.to_string());
    base_env.insert("HOME".to_string(), DEFAULT_HOME.to_string());
    base_env.insert("LANG".to_string(), DEFAULT_LANG.to_string());
    for key in INHERITED_SAFE_KEYS {
        if let Some(val) = inherited_safe.get(*key) {
            base_env.insert((*key).to_string(), val.clone());
        }
    }
    for (k, v) in base_file_env {
        base_env.insert(k.clone(), v.clone());
    }
    base_env.insert("PYTHONDONTWRITEBYTECODE".to_string(), "1".to_string());

    let mut web_env = base_env.clone();
    for (k, v) in design_file_env {
        web_env.insert(k.clone(), v.clone());
    }
    web_env.insert("PYTHONDONTWRITEBYTECODE".to_string(), "1".to_string());
    web_env.insert("XBLOOM_BRIDGE_MANAGED".to_string(), "1".to_string());

    // Re-assert that bridge cannot accidentally carry web-only keys if a user
    // expects separation: only base_file_env + safe defaults go into bridge_env.
    (base_env, web_env)
}

fn collect_inherited_safe_env() -> EnvMap {
    let mut map = EnvMap::new();
    for key in INHERITED_SAFE_KEYS {
        if let Ok(val) = env::var(key) {
            map.insert((*key).to_string(), val);
        }
    }
    map
}

fn parse_nonzero_id(name: &str, raw: &str) -> Result<u32, String> {
    let val = raw
        .trim()
        .parse::<u32>()
        .map_err(|e| format!("invalid {name}='{raw}': {e}"))?;
    if val == 0 {
        return Err(format!("refusing to run with root {name}=0"));
    }
    Ok(val)
}

fn parse_id_env(name: &str, default: u32) -> Result<u32, String> {
    match env::var(name) {
        Ok(raw) if !raw.trim().is_empty() => parse_nonzero_id(name, &raw),
        _ => Ok(default),
    }
}

#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    pub python_bin: String,
    pub current_dir: String,
    pub uid: u32,
    pub gid: u32,
    pub bridge_env: EnvMap,
    pub web_env: EnvMap,
    pub design_env_loaded: bool,
}

impl RuntimeConfig {
    pub fn load_from_system() -> Result<Self, String> {
        let base_path = env::var("XBLOOM_BASE_ENV_FILE")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_BASE_ENV_FILE.to_string());
        let web_path = env::var("XBLOOM_WEB_ENV_FILE")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_WEB_ENV_FILE.to_string());
        let python_bin = env::var("XBLOOM_PYTHON_BIN")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_PYTHON_BIN.to_string());
        let current_dir = env::var("XBLOOM_CURRENT_DIR")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_CURRENT_DIR.to_string());
        let uid = parse_id_env("XBLOOM_UID", DEFAULT_UID)?;
        let gid = parse_id_env("XBLOOM_GID", DEFAULT_GID)?;

        let inherited = collect_inherited_safe_env();
        let base_file_env = load_env_file(Path::new(&base_path), false)?;
        let web_env_path = Path::new(&web_path);
        let design_env_loaded = web_env_path.exists();
        let design_file_env = load_env_file(web_env_path, true)?;
        let (bridge_env, web_env) = build_isolated_envs(&inherited, &base_file_env, &design_file_env);

        Ok(Self {
            python_bin,
            current_dir,
            uid,
            gid,
            bridge_env,
            web_env,
            design_env_loaded,
        })
    }
}

#[cfg(unix)]
mod unix_rt {
    use super::*;
    use std::io::Write;
    use std::mem;
    use std::os::raw::{c_int, c_long, c_uint, c_ulong};
    use std::process::{Child, Command, Stdio};
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Instant;

    const SIGINT: c_int = 2;
    const SIGKILL: c_int = 9;
    const SIGUSR1: c_int = 10;
    const SIGPIPE: c_int = 13;
    const SIGTERM: c_int = 15;
    const SIGHUP: c_int = 1;
    const SIGCHLD: c_int = 17;
    const SIG_IGN: usize = 1;
    const WNOHANG: c_int = 1;
    const EINTR: c_int = 4;
    const ECHILD: c_int = 10;

    #[repr(C)]
    struct SigSet {
        val: [c_ulong; 16],
    }

    /// Matches glibc `struct sigaction` on Linux x86_64 (152 bytes).
    /// Note: glibc places `sa_mask` BEFORE `sa_flags` and `sa_restorer`,
    /// unlike the raw kernel `rt_sigaction` layout.
    #[repr(C)]
    struct SigAction {
        sa_handler: usize,
        sa_mask: SigSet,
        sa_flags: c_int,
        sa_restorer: usize,
    }

    #[repr(C)]
    struct TimeSpec {
        tv_sec: c_long,
        tv_nsec: c_long,
    }

    extern "C" {
        fn umask(mask: c_uint) -> c_uint;
        fn setgroups(size: usize, list: *const c_uint) -> c_int;
        fn setgid(gid: c_uint) -> c_int;
        fn setuid(uid: c_uint) -> c_int;
        fn getuid() -> c_uint;
        fn geteuid() -> c_uint;
        fn getgid() -> c_uint;
        fn getegid() -> c_uint;
        fn kill(pid: c_int, sig: c_int) -> c_int;
        fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
        fn sigemptyset(set: *mut SigSet) -> c_int;
        fn sigaction(signum: c_int, act: *const SigAction, oldact: *mut SigAction) -> c_int;
        fn nanosleep(req: *const TimeSpec, rem: *mut TimeSpec) -> c_int;
    }

    static TERM_REQUESTED: AtomicBool = AtomicBool::new(false);
    static HUP_REQUESTED: AtomicBool = AtomicBool::new(false);
    static USR1_REQUESTED: AtomicBool = AtomicBool::new(false);
    static CHLD_RECEIVED: AtomicBool = AtomicBool::new(false);

    extern "C" fn handle_term(_sig: c_int) {
        TERM_REQUESTED.store(true, Ordering::Release);
    }

    extern "C" fn handle_hup(_sig: c_int) {
        HUP_REQUESTED.store(true, Ordering::Release);
    }

    extern "C" fn handle_usr1(_sig: c_int) {
        USR1_REQUESTED.store(true, Ordering::Release);
    }

    extern "C" fn handle_chld(_sig: c_int) {
        CHLD_RECEIVED.store(true, Ordering::Release);
    }

    fn log_info(msg: &str) {
        let mut out = io::stderr().lock();
        let _ = writeln!(out, "xbloom-oci-supervisor: {msg}");
    }

    fn log_err(msg: &str) {
        let mut out = io::stderr().lock();
        let _ = writeln!(out, "xbloom-oci-supervisor: ERROR: {msg}");
    }

    fn install_handler(signum: c_int, handler: usize) -> Result<(), String> {
        unsafe {
            let mut mask: SigSet = mem::zeroed();
            if sigemptyset(&mut mask) != 0 {
                return Err(format!("sigemptyset failed for signal {signum}"));
            }
            let act = SigAction {
                sa_handler: handler,
                sa_flags: 0,
                sa_restorer: 0,
                sa_mask: mask,
            };
            if sigaction(signum, &act, ptr::null_mut()) != 0 {
                return Err(format!(
                    "sigaction failed for signal {signum}: {}",
                    io::Error::last_os_error()
                ));
            }
        }
        Ok(())
    }

    fn install_signals() -> Result<(), String> {
        install_handler(SIGPIPE, SIG_IGN)?;
        install_handler(SIGTERM, handle_term as extern "C" fn(c_int) as usize)?;
        install_handler(SIGINT, handle_term as extern "C" fn(c_int) as usize)?;
        install_handler(SIGHUP, handle_hup as extern "C" fn(c_int) as usize)?;
        install_handler(SIGUSR1, handle_usr1 as extern "C" fn(c_int) as usize)?;
        install_handler(SIGCHLD, handle_chld as extern "C" fn(c_int) as usize)?;
        Ok(())
    }

    fn sleep_interruptible(dur: Duration) {
        let req = TimeSpec {
            tv_sec: dur.as_secs() as c_long,
            tv_nsec: dur.subsec_nanos() as c_long,
        };
        unsafe {
            let _ = nanosleep(&req, ptr::null_mut());
        }
    }

    fn send_signal(pid: u32, sig: c_int) {
        if pid == 0 {
            return;
        }
        unsafe {
            let _ = kill(pid as c_int, sig);
        }
    }

    fn decode_exit_status(raw: c_int) -> String {
        if (raw & 0x7f) == 0 {
            format!("exit({})", (raw >> 8) & 0xff)
        } else {
            format!("signal({})", raw & 0x7f)
        }
    }

    /// Permanently drop privileges after reading root-only environment files.
    ///
    /// Order is mandatory: `setgroups(0, NULL)` -> `setgid(gid)` -> `setuid(uid)`.
    /// Any failure aborts immediately so the supervisor never continues as root.
    fn apply_umask_and_drop_privileges(uid: u32, gid: u32) -> Result<(), String> {
        unsafe {
            umask(0o077);
            let euid = geteuid();
            if euid == 0 {
                if setgroups(0, ptr::null()) != 0 {
                    return Err(format!("setgroups(0, NULL) failed: {}", io::Error::last_os_error()));
                }
                if setgid(gid) != 0 {
                    return Err(format!("setgid({gid}) failed: {}", io::Error::last_os_error()));
                }
                if setuid(uid) != 0 {
                    return Err(format!("setuid({uid}) failed: {}", io::Error::last_os_error()));
                }
            } else if euid != uid || getegid() != gid || getuid() != uid || getgid() != gid {
                return Err(format!(
                    "running non-root as uid={}/euid={} gid={}/egid={}, expected uid={} gid={}",
                    getuid(),
                    euid,
                    getgid(),
                    getegid(),
                    uid,
                    gid
                ));
            }
            let final_uid = getuid();
            let final_euid = geteuid();
            let final_gid = getgid();
            let final_egid = getegid();
            if final_uid != uid || final_euid != uid || final_gid != gid || final_egid != gid {
                return Err(format!(
                    "privilege drop verification failed: uid={final_uid}/euid={final_euid} gid={final_gid}/egid={final_egid}, expected {uid}:{gid}"
                ));
            }
        }
        Ok(())
    }

    struct ManagedChild {
        name: &'static str,
        pid: Option<u32>,
        started_at: Option<Instant>,
        failures: usize,
        restart_at: Option<Instant>,
    }

    impl ManagedChild {
        fn new(name: &'static str) -> Self {
            Self {
                name,
                pid: None,
                started_at: None,
                failures: 0,
                restart_at: None,
            }
        }

        fn mark_started(&mut self, pid: u32) {
            self.pid = Some(pid);
            self.started_at = Some(Instant::now());
            self.restart_at = None;
        }

        fn mark_exited(&mut self, raw_status: c_int, allow_restart: bool) {
            let uptime = self
                .started_at
                .map(|t| t.elapsed().as_secs())
                .unwrap_or(0);
            self.pid = None;
            self.started_at = None;
            if allow_restart {
                if uptime >= STABLE_UPTIME_SECS {
                    self.failures = 0;
                }
                let delay = backoff_delay(self.failures);
                self.failures = self.failures.saturating_add(1);
                self.restart_at = Some(Instant::now() + delay);
                log_info(&format!(
                    "{} exited ({}, uptime={}s); restarting in {}s",
                    self.name,
                    decode_exit_status(raw_status),
                    uptime,
                    delay.as_secs()
                ));
            } else {
                self.restart_at = None;
                log_info(&format!(
                    "{} exited ({}, uptime={}s)",
                    self.name,
                    decode_exit_status(raw_status),
                    uptime
                ));
            }
        }
    }

    fn spawn_bridge(cfg: &RuntimeConfig) -> Result<u32, String> {
        let mut cmd = Command::new(&cfg.python_bin);
        cmd.args(["-m", "xbloom_ble.bridge", "serve"])
            .current_dir(&cfg.current_dir)
            .env_clear()
            .envs(&cfg.bridge_env)
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());
        let child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn bridge: {e}"))?;
        let pid = child.id();
        mem::forget(child); // PID 1 reaps all children via waitpid(-1, WNOHANG).
        Ok(pid)
    }

    fn spawn_web(cfg: &RuntimeConfig) -> Result<u32, String> {
        let backend_dir = format!("{}/backend", cfg.current_dir.trim_end_matches('/'));
        let mut cmd = Command::new(&cfg.python_bin);
        cmd.args(["-m", "serve"])
            .current_dir(&backend_dir)
            .env_clear()
            .envs(&cfg.web_env)
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());
        let child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn web: {e}"))?;
        let pid = child.id();
        mem::forget(child); // PID 1 reaps all children via waitpid(-1, WNOHANG).
        Ok(pid)
    }

    fn run_bridge_stop_force(
        cfg: &RuntimeConfig,
        bridge: &mut ManagedChild,
        web: &mut ManagedChild,
        extra_pids: &mut Vec<u32>,
    ) {
        log_info("running guarded bridge stop --force (timeout=15s, base_env only)");
        let mut cmd = Command::new(&cfg.python_bin);
        cmd.args(["-m", "xbloom_ble.bridge", "stop", "--force"])
            .current_dir(&cfg.current_dir)
            .env_clear()
            .envs(&cfg.bridge_env)
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());
        let stopper: Child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                log_err(&format!("failed to spawn bridge stop --force: {err}"));
                return;
            }
        };
        let stop_pid = stopper.id();
        let deadline = Instant::now() + BRIDGE_STOP_TIMEOUT;
        let mut exited = false;
        while Instant::now() < deadline {
            let reaped = reap_all(bridge, web, Some(stop_pid), false, false, extra_pids);
            if reaped {
                exited = true;
                break;
            }
            sleep_interruptible(POLL_INTERVAL);
        }
        if !exited {
            log_err("bridge stop --force timed out after 15s; sending SIGTERM then SIGKILL");
            send_signal(stop_pid, SIGTERM);
            let term_deadline = Instant::now() + Duration::from_secs(1);
            while Instant::now() < term_deadline {
                if reap_all(bridge, web, Some(stop_pid), false, false, extra_pids) {
                    exited = true;
                    break;
                }
                sleep_interruptible(POLL_INTERVAL);
            }
            if !exited {
                send_signal(stop_pid, SIGKILL);
                let kill_deadline = Instant::now() + KILL_REAP_TIMEOUT;
                while Instant::now() < kill_deadline {
                    if reap_all(bridge, web, Some(stop_pid), false, false, extra_pids) {
                        break;
                    }
                    sleep_interruptible(POLL_INTERVAL);
                }
            }
        }
        // Prevent Child::drop from interfering with PID 1 waitpid accounting.
        mem::forget(stopper);
    }

    /// Reap every exited child/orphan zombie without blocking.
    /// Returns `true` if `watch_pid` was reaped during this pass.
    fn reap_all(
        bridge: &mut ManagedChild,
        web: &mut ManagedChild,
        watch_pid: Option<u32>,
        allow_bridge_restart: bool,
        allow_web_restart: bool,
        _extra_pids: &mut Vec<u32>,
    ) -> bool {
        CHLD_RECEIVED.store(false, Ordering::Release);
        let mut saw_watch = false;
        loop {
            let mut status: c_int = 0;
            let pid = unsafe { waitpid(-1, &mut status, WNOHANG) };
            if pid > 0 {
                let upid = pid as u32;
                if watch_pid == Some(upid) {
                    saw_watch = true;
                    log_info(&format!(
                        "helper pid={upid} exited ({})",
                        decode_exit_status(status)
                    ));
                } else if bridge.pid == Some(upid) {
                    bridge.mark_exited(status, allow_bridge_restart);
                } else if web.pid == Some(upid) {
                    web.mark_exited(status, allow_web_restart);
                } else {
                    log_info(&format!(
                        "reaped orphan pid={upid} ({})",
                        decode_exit_status(status)
                    ));
                }
                continue;
            }
            if pid == 0 {
                break;
            }
            let err = io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if err == EINTR {
                continue;
            }
            if err == ECHILD {
                break;
            }
            break;
        }
        saw_watch
    }

    fn stop_web_gracefully(
        bridge: &mut ManagedChild,
        web: &mut ManagedChild,
        extra_pids: &mut Vec<u32>,
    ) -> bool {
        if let Some(wpid) = web.pid {
            log_info(&format!("sending SIGTERM to web pid={wpid}"));
            send_signal(wpid, SIGTERM);
            let deadline = Instant::now() + WEB_STOP_TIMEOUT;
            while web.pid.is_some() && Instant::now() < deadline {
                // If SIGTERM/SIGINT arrives during web stop, abort early so caller
                // enters full shutdown immediately without respawning web.
                if TERM_REQUESTED.load(Ordering::Acquire) {
                    return true;
                }
                reap_all(bridge, web, None, true, false, extra_pids);
                if web.pid.is_some() {
                    sleep_interruptible(POLL_INTERVAL);
                }
            }
            if let Some(wpid) = web.pid {
                log_err(&format!("web pid={wpid} did not exit within 15s; sending SIGKILL"));
                send_signal(wpid, SIGKILL);
                let kill_deadline = Instant::now() + KILL_REAP_TIMEOUT;
                while web.pid.is_some() && Instant::now() < kill_deadline {
                    reap_all(bridge, web, None, true, false, extra_pids);
                    if web.pid.is_some() {
                        sleep_interruptible(POLL_INTERVAL);
                    }
                }
            }
        }
        web.restart_at = None;
        TERM_REQUESTED.load(Ordering::Acquire)
    }

    fn shutdown_all(
        cfg: &RuntimeConfig,
        bridge: &mut ManagedChild,
        web: &mut ManagedChild,
        extra_pids: &mut Vec<u32>,
    ) -> i32 {
        let shutdown_start = Instant::now();
        let deadline = shutdown_start + SHUTDOWN_WAIT_TIMEOUT;
        bridge.restart_at = None;
        web.restart_at = None;
        HUP_REQUESTED.store(false, Ordering::Release);
        USR1_REQUESTED.store(false, Ordering::Release);

        log_info("shutdown initiated; inhibiting all restarts");
        if let Some(wpid) = web.pid {
            log_info(&format!("sending SIGTERM to web pid={wpid}"));
            send_signal(wpid, SIGTERM);
        }

        run_bridge_stop_force(cfg, bridge, web, extra_pids);

        // If bridge is still alive after stop --force returned, politely signal it.
        if let Some(bpid) = bridge.pid {
            send_signal(bpid, SIGTERM);
        }

        while (bridge.pid.is_some() || web.pid.is_some()) && Instant::now() < deadline {
            reap_all(bridge, web, None, false, false, extra_pids);
            if bridge.pid.is_some() || web.pid.is_some() {
                sleep_interruptible(POLL_INTERVAL);
            }
        }

        if let Some(wpid) = web.pid {
            log_err(&format!("web pid={wpid} still running after 25s; sending SIGKILL"));
            send_signal(wpid, SIGKILL);
        }
        if let Some(bpid) = bridge.pid {
            log_err(&format!("bridge pid={bpid} still running after 25s; sending SIGKILL"));
            send_signal(bpid, SIGKILL);
        }

        let kill_deadline = Instant::now() + KILL_REAP_TIMEOUT;
        while (bridge.pid.is_some() || web.pid.is_some()) && Instant::now() < kill_deadline {
            reap_all(bridge, web, None, false, false, extra_pids);
            if bridge.pid.is_some() || web.pid.is_some() {
                sleep_interruptible(POLL_INTERVAL);
            }
        }
        reap_all(bridge, web, None, false, false, extra_pids);
        log_info("shutdown complete");
        0
    }

    pub fn run(cfg: RuntimeConfig) -> i32 {
        if let Err(err) = apply_umask_and_drop_privileges(cfg.uid, cfg.gid) {
            log_err(&err);
            return 1;
        }
        if let Err(err) = install_signals() {
            log_err(&err);
            return 1;
        }

        log_info(&format!(
            "started as uid={} gid={} (design_env_loaded={}, bridge_keys={}, web_keys={})",
            cfg.uid,
            cfg.gid,
            cfg.design_env_loaded,
            cfg.bridge_env.len(),
            cfg.web_env.len()
        ));

        let mut bridge = ManagedChild::new("bridge");
        let mut web = ManagedChild::new("web");
        let mut extra_pids = Vec::new();
        let mut web_quiesced = false;

        // Start bridge and web independently without blocking web on bridge readiness.
        match spawn_bridge(&cfg) {
            Ok(pid) => {
                log_info(&format!("spawned bridge pid={pid}"));
                bridge.mark_started(pid);
            }
            Err(err) => {
                log_err(&err);
                bridge.restart_at = Some(Instant::now() + backoff_delay(0));
                bridge.failures = 1;
            }
        }
        match spawn_web(&cfg) {
            Ok(pid) => {
                log_info(&format!("spawned web pid={pid}"));
                web.mark_started(pid);
            }
            Err(err) => {
                log_err(&err);
                web.restart_at = Some(Instant::now() + backoff_delay(0));
                web.failures = 1;
            }
        }

        loop {
            let term = TERM_REQUESTED.load(Ordering::Acquire);
            let hup = HUP_REQUESTED.load(Ordering::Acquire);
            let usr1 = USR1_REQUESTED.load(Ordering::Acquire);

            match resolve_signal_action(false, term, hup, usr1) {
                SignalAction::Stop => {
                    return shutdown_all(&cfg, &mut bridge, &mut web, &mut extra_pids);
                }
                SignalAction::ReloadWeb => {
                    HUP_REQUESTED.store(false, Ordering::Release);
                    USR1_REQUESTED.store(false, Ordering::Release);
                    web_quiesced = false;
                    log_info("SIGHUP received; reloading web (and resuming bridge if quiesced)");
                    if stop_web_gracefully(&mut bridge, &mut web, &mut extra_pids) {
                        return shutdown_all(&cfg, &mut bridge, &mut web, &mut extra_pids);
                    }
                    if bridge.pid.is_none() {
                        bridge.failures = 0;
                        match spawn_bridge(&cfg) {
                            Ok(pid) => {
                                log_info(&format!("resumed bridge pid={pid}"));
                                bridge.mark_started(pid);
                            }
                            Err(err) => {
                                log_err(&err);
                                bridge.restart_at = Some(Instant::now() + backoff_delay(0));
                                bridge.failures = 1;
                            }
                        }
                    }
                    web.failures = 0;
                    match spawn_web(&cfg) {
                        Ok(pid) => {
                            log_info(&format!("reloaded web pid={pid} (bridge pid={:?})", bridge.pid));
                            web.mark_started(pid);
                        }
                        Err(err) => {
                            log_err(&err);
                            web.restart_at = Some(Instant::now() + backoff_delay(0));
                            web.failures = 1;
                        }
                    }
                }
                SignalAction::QuiesceWeb => {
                    USR1_REQUESTED.store(false, Ordering::Release);
                    web_quiesced = true;
                    bridge.restart_at = None;
                    log_info("SIGUSR1 received; quiescing web and inhibiting bridge respawn for upgrade");
                    if stop_web_gracefully(&mut bridge, &mut web, &mut extra_pids) {
                        return shutdown_all(&cfg, &mut bridge, &mut web, &mut extra_pids);
                    }
                }
                SignalAction::None => {}
            }

            reap_all(
                &mut bridge,
                &mut web,
                None,
                !web_quiesced,
                !web_quiesced,
                &mut extra_pids,
            );

            // Re-check SIGTERM/SIGINT right after reaping before scheduling any restart.
            if TERM_REQUESTED.load(Ordering::Acquire) {
                return shutdown_all(&cfg, &mut bridge, &mut web, &mut extra_pids);
            }

            let now = Instant::now();
            if !web_quiesced && bridge.pid.is_none() {
                if let Some(due) = bridge.restart_at {
                    if now >= due {
                        match spawn_bridge(&cfg) {
                            Ok(pid) => {
                                log_info(&format!("restarted bridge pid={pid}"));
                                bridge.mark_started(pid);
                            }
                            Err(err) => {
                                log_err(&err);
                                let delay = backoff_delay(bridge.failures);
                                bridge.failures = bridge.failures.saturating_add(1);
                                bridge.restart_at = Some(now + delay);
                            }
                        }
                    }
                }
            }
            if !web_quiesced && web.pid.is_none() {
                if let Some(due) = web.restart_at {
                    if now >= due {
                        match spawn_web(&cfg) {
                            Ok(pid) => {
                                log_info(&format!("restarted web pid={pid}"));
                                web.mark_started(pid);
                            }
                            Err(err) => {
                                log_err(&err);
                                let delay = backoff_delay(web.failures);
                                web.failures = web.failures.saturating_add(1);
                                web.restart_at = Some(now + delay);
                            }
                        }
                    }
                }
            }

            sleep_interruptible(POLL_INTERVAL);
        }
    }
}

#[cfg(unix)]
fn main() {
    let cfg = match RuntimeConfig::load_from_system() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("xbloom-oci-supervisor: ERROR: {err}");
            std::process::exit(1);
        }
    };
    let code = unix_rt::run(cfg);
    std::process::exit(code);
}

#[cfg(not(unix))]
fn main() {
    eprintln!("xbloom-oci-supervisor only runs on Unix/Linux targets");
    std::process::exit(1);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_env_supports_comments_blank_lines_quotes_and_export() {
        let sample = r#"
            # Leading comment

            XBLOOM_STATE_DIR=/var/lib/xbloom-studio
            export XBLOOM_WEB_MODE="lan" # trailing comment
            XBLOOM_SINGLE='literal # not comment $HOME'
            XBLOOM_ESCAPED="line1\nline2\t\"quoted\"\\"
            XBLOOM_EMPTY=""
        "#;
        let parsed = parse_env_file_contents(sample).expect("parse should succeed");
        assert_eq!(parsed.get("XBLOOM_STATE_DIR").unwrap(), "/var/lib/xbloom-studio");
        assert_eq!(parsed.get("XBLOOM_WEB_MODE").unwrap(), "lan");
        assert_eq!(parsed.get("XBLOOM_SINGLE").unwrap(), "literal # not comment $HOME");
        assert_eq!(parsed.get("XBLOOM_ESCAPED").unwrap(), "line1\nline2\t\"quoted\"\\");
        assert_eq!(parsed.get("XBLOOM_EMPTY").unwrap(), "");
        assert_eq!(parsed.len(), 5);
    }

    #[test]
    fn parse_env_rejects_malformed_lines() {
        assert!(parse_env_file_contents("NO_EQUALS_HERE").is_err());
        assert!(parse_env_file_contents("123BAD=val").is_err());
        assert!(parse_env_file_contents("UNTERM=\"abc").is_err());
        assert!(parse_env_file_contents("UNTERM='abc").is_err());
    }

    #[test]
    fn base_env_and_web_env_isolate_design_secrets() {
        let mut inherited = EnvMap::new();
        inherited.insert("TZ".to_string(), "UTC".to_string());
        inherited.insert("XBLOOM_LLM_API_KEY".to_string(), "must-not-inherit".to_string());

        let mut base = EnvMap::new();
        base.insert("XBLOOM_STATE_DIR".to_string(), "/var/lib/xbloom-studio".to_string());
        base.insert("XBLOOM_BIND_PORT".to_string(), "18765".to_string());

        let mut design = EnvMap::new();
        design.insert("XBLOOM_LLM_PROVIDER".to_string(), "openai-compatible".to_string());
        design.insert("XBLOOM_LLM_API_KEY".to_string(), "secret-test-key".to_string());

        let (bridge_env, web_env) = build_isolated_envs(&inherited, &base, &design);

        assert_eq!(bridge_env.get("XBLOOM_STATE_DIR").unwrap(), "/var/lib/xbloom-studio");
        assert_eq!(bridge_env.get("PYTHONDONTWRITEBYTECODE").unwrap(), "1");
        assert_eq!(bridge_env.get("TZ").unwrap(), "UTC");
        assert!(!bridge_env.contains_key("XBLOOM_LLM_API_KEY"));
        assert!(!bridge_env.contains_key("XBLOOM_LLM_PROVIDER"));
        assert!(!bridge_env.contains_key("XBLOOM_BRIDGE_MANAGED"));

        assert_eq!(web_env.get("XBLOOM_STATE_DIR").unwrap(), "/var/lib/xbloom-studio");
        assert_eq!(web_env.get("XBLOOM_LLM_API_KEY").unwrap(), "secret-test-key");
        assert_eq!(web_env.get("XBLOOM_LLM_PROVIDER").unwrap(), "openai-compatible");
        assert_eq!(web_env.get("PYTHONDONTWRITEBYTECODE").unwrap(), "1");
        assert_eq!(web_env.get("XBLOOM_BRIDGE_MANAGED").unwrap(), "1");
    }

    #[test]
    fn signal_priority_always_prefers_stop_over_hup_and_usr1() {
        assert_eq!(resolve_signal_action(false, false, false, false), SignalAction::None);
        assert_eq!(resolve_signal_action(false, false, true, false), SignalAction::ReloadWeb);
        assert_eq!(resolve_signal_action(false, false, false, true), SignalAction::QuiesceWeb);
        assert_eq!(resolve_signal_action(false, false, true, true), SignalAction::ReloadWeb);

        // SIGTERM / SIGINT always beat SIGHUP and SIGUSR1.
        assert_eq!(resolve_signal_action(false, true, false, false), SignalAction::Stop);
        assert_eq!(resolve_signal_action(false, true, true, false), SignalAction::Stop);
        assert_eq!(resolve_signal_action(false, true, false, true), SignalAction::Stop);
        assert_eq!(resolve_signal_action(false, true, true, true), SignalAction::Stop);

        // Once stopping is true, stay in Stop forever.
        assert_eq!(resolve_signal_action(true, false, true, true), SignalAction::Stop);
    }

    #[test]
    fn parse_nonzero_id_rejects_root_zero() {
        assert!(parse_nonzero_id("XBLOOM_UID", "0").is_err());
        assert!(parse_nonzero_id("XBLOOM_GID", "0").is_err());
        assert_eq!(parse_nonzero_id("XBLOOM_UID", "999").unwrap(), 999);
    }

    #[test]
    fn backoff_follows_2_5_10_capped() {
        assert_eq!(backoff_delay(0), Duration::from_secs(2));
        assert_eq!(backoff_delay(1), Duration::from_secs(5));
        assert_eq!(backoff_delay(2), Duration::from_secs(10));
        assert_eq!(backoff_delay(9), Duration::from_secs(10));
    }

    #[test]
    fn optional_missing_env_file_is_empty() {
        let missing = Path::new("definitely_does_not_exist_xbloom_env_file.env");
        let map = load_env_file(missing, true).expect("optional missing file should succeed");
        assert!(map.is_empty());
        assert!(load_env_file(missing, false).is_err());
    }
}
