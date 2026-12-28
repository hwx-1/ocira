// The engine's stderr can contain arbitrary text, including local paths and
// credentials. Keep only a strictly typed, bounded projection in host logs.
use serde_json::Value;
use std::time::{Duration, Instant};

pub const READY_IDLE: Duration = Duration::from_secs(25);

#[derive(Debug, PartialEq)]
pub enum Signal {
    DatabaseBegin,
    MemoryProgress(u32),
    DatabaseEnd,
    Other,
}

#[derive(Debug, PartialEq)]
pub enum Probe {
    Wait,
    Ping(Duration),
    Timeout,
}

#[derive(Default, PartialEq)]
enum DatabasePhase {
    #[default]
    Pending,
    Running,
    Finished,
}

/// Scoped to one child. Only advancing SQLite checkpoints inside the database
/// startup phase count. Ignore child timestamps when enforcing the idle limit.
#[derive(Default)]
pub struct Readiness {
    database: DatabasePhase,
    checkpoint: u32,
    last_progress: Option<Instant>,
}

impl Readiness {
    pub fn migrating(&self) -> bool {
        self.database == DatabasePhase::Running && self.checkpoint > 0
    }

    pub fn observe(&mut self, signal: Signal, now: Instant) -> bool {
        let previous = self.migrating();
        match signal {
            Signal::DatabaseBegin if self.database == DatabasePhase::Pending => {
                self.database = DatabasePhase::Running;
            }
            Signal::MemoryProgress(n)
                if self.database == DatabasePhase::Running && n > self.checkpoint =>
            {
                self.checkpoint = n;
                self.last_progress = Some(now);
            }
            Signal::DatabaseEnd if self.database == DatabasePhase::Running => {
                self.database = DatabasePhase::Finished;
                if previous {
                    self.last_progress = Some(now);
                }
            }
            _ => {}
        }
        previous != self.migrating()
    }

    pub fn probe(&self, started: Instant, now: Instant) -> Probe {
        let idle = now.saturating_duration_since(self.last_progress.unwrap_or(started));
        let remaining = READY_IDLE.saturating_sub(idle);
        let ping = Duration::from_secs(2);
        if remaining.is_zero() {
            Probe::Timeout
        } else if self.migrating() && remaining > ping {
            // Stdio is attached only after migration. Avoid filling stdin
            // with expired requests. Still probe if the last signal was lost.
            Probe::Wait
        } else {
            Probe::Ping(remaining.min(ping))
        }
    }
}

pub fn startup_log(line: &str) -> Option<(String, Signal)> {
    let raw = line.strip_prefix("OCIRA_STARTUP ")?;
    if raw.len() > 512 {
        return None;
    }
    let record = serde_json::from_str::<Value>(raw).ok()?;
    let stage = record.get("stage")?.as_str()?;
    let tool = record.get("tool")?.as_str()?;
    let phase = record.get("phase")?.as_str()?;
    let elapsed = record.get("elapsedMs")?.as_u64()?;
    if (stage, tool, phase) == ("startup.memory", "sqlite", "progress") {
        let checkpoint = u32::try_from(record.get("checkpoint")?.as_u64()?).ok()?;
        if checkpoint == 0 {
            return None;
        }
        return Some((
            format!("stage={stage} tool={tool} phase={phase} elapsedMs={elapsed}"),
            Signal::MemoryProgress(checkpoint),
        ));
    }
    if !matches!(
        stage,
        "startup.config"
            | "startup.database"
            | "startup.runtime"
            | "startup.recovery"
            | "startup.ready"
            | "backup.directory_create"
            | "backup.directory"
            | "backup.identity"
            | "backup.snapshot"
            | "backup.database"
            | "backup.settings_check"
            | "backup.settings_source"
            | "backup.settings_write"
            | "backup.settings_copy"
            | "backup.manifest_write"
            | "backup.manifest"
            | "backup.cleanup"
    ) {
        return None;
    }
    if !matches!(
        tool,
        "fs" | "sqlite" | "daemon" | "whoami" | "icacls" | "chmod"
    ) {
        return None;
    }
    if !matches!(phase, "begin" | "ok" | "failed") {
        return None;
    }
    let mut result = format!("stage={stage} tool={tool} phase={phase} elapsedMs={elapsed}");
    if phase == "failed" {
        let category = record.get("category")?.as_str()?;
        if !matches!(
            category,
            "timeout" | "spawn" | "nonzero" | "invalid" | "unknown" | "system" | "aborted"
        ) {
            return None;
        }
        let system = record
            .get("system")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        if !matches!(
            system,
            "unknown"
                | "access_denied"
                | "missing"
                | "exists"
                | "busy"
                | "no_space"
                | "readonly"
                | "timeout"
        ) {
            return None;
        }
        result.push_str(&format!(" category={category} system={system}"));
        if let Some(status) = record.get("exitStatus").and_then(Value::as_i64) {
            if (i32::MIN as i64..=u32::MAX as i64).contains(&status) {
                result.push_str(&format!(" exitStatus={status}"));
            }
        }
    }
    let signal = match (stage, tool, phase) {
        ("startup.database", "sqlite", "begin") => Signal::DatabaseBegin,
        ("startup.database", "sqlite", "ok" | "failed") => Signal::DatabaseEnd,
        _ => Signal::Other,
    };
    Some((result, signal))
}

pub fn lock_marker(line: &str) -> Option<&'static str> {
    match line.strip_prefix("[Daemon] ")?.split_whitespace().next()? {
        "ENGINE_LOCKED" => Some("engine_locked"),
        "ENGINE_LOCK_UNAVAILABLE" => Some("lock_unavailable"),
        _ => None,
    }
}

pub fn exit_diagnostic(
    was_ready: bool,
    code: Option<i32>,
    lock: Option<&'static str>,
) -> &'static str {
    if was_ready {
        return "process_exit";
    }
    match code {
        Some(73) => "backup_failed",
        Some(78) => "startup_failed",
        Some(1) => lock.unwrap_or("process_exit"),
        _ => "process_exit",
    }
}

// Only a proven loss of a previously healthy engine is automatically
// recovered. Never retry a failed migration or an unknown startup in a loop.
pub fn can_auto_restart(was_ready: bool, shutting_down: bool, attempts: u32, limit: u32) -> bool {
    was_ready && !shutting_down && attempts < limit
}

pub fn can_retry_manually(phase: &str, shutting_down: bool) -> bool {
    !shutting_down && matches!(phase, "failed" | "closed" | "restarting")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exports_only_the_allowed_projection() {
        let line = r#"OCIRA_STARTUP {"stage":"backup.settings_copy","tool":"icacls","phase":"failed","elapsedMs":10004,"category":"timeout","system":"timeout","raw":"private/path","sid":"S-1-5-1","exitStatus":5}"#;
        let (safe, signal) = startup_log(line).unwrap();
        assert_eq!(signal, Signal::Other);
        assert_eq!(safe, "stage=backup.settings_copy tool=icacls phase=failed elapsedMs=10004 category=timeout system=timeout exitStatus=5");
        for bad in ["icacls", "backup.settings_copy", "failed", "timeout"] {
            assert!(startup_log(&line.replace(bad, "PRIVATE")).is_none());
        }
        assert!(startup_log("spurious error: path").is_none());
        assert!(startup_log(&line.replace("10004", "\"PRIVATE\"")).is_none());
        assert!(lock_marker("untrusted ENGINE_LOCKED").is_none());
        assert_eq!(
            lock_marker("[Daemon] ENGINE_LOCK_UNAVAILABLE private"),
            Some("lock_unavailable")
        );
    }

    #[test]
    fn waits_for_real_migration_work_and_still_requires_a_ping() {
        let start = Instant::now();
        let at = |secs| start + Duration::from_secs(secs);
        let mut host = Readiness::default();
        assert!(!host.observe(Signal::MemoryProgress(1), at(20)));
        assert_eq!(host.probe(start, at(25)), Probe::Timeout);
        let mut host = Readiness::default();
        let begin = r#"OCIRA_STARTUP {"stage":"startup.database","tool":"sqlite","phase":"begin","elapsedMs":0}"#;
        host.observe(startup_log(begin).unwrap().1, start);
        let line = r#"OCIRA_STARTUP {"stage":"startup.memory","tool":"sqlite","phase":"progress","checkpoint":1,"elapsedMs":999999999,"raw":"PRIVATE"}"#;
        let (message, signal) = startup_log(line).unwrap();
        assert!(!message.contains("PRIVATE"));
        assert!(host.observe(signal, at(10)));
        for i in 2..=80 {
            assert_eq!(host.probe(start, at(i * 10)), Probe::Wait);
            assert!(!host.observe(Signal::MemoryProgress(i as u32), at(i * 10)));
        }
        assert!(host.observe(
            startup_log(&begin.replace("begin", "ok")).unwrap().1,
            at(805)
        ));
        assert!(!host.migrating());
        assert_eq!(
            host.probe(start, at(806)),
            Probe::Ping(Duration::from_secs(2))
        );
        assert!(!host.observe(Signal::MemoryProgress(81), at(829)));
        assert_eq!(host.probe(start, at(830)), Probe::Timeout);
        for fake in [
            line.replace("sqlite", "daemon"),
            line.replace("progress", "ok"),
            line.replace(":1,", ":0,"),
            line.replace(":1,", ":4294967296,"),
            line.replace(":1,", ":\"1\","),
        ] {
            assert!(startup_log(&fake).is_none());
        }
    }

    #[test]
    fn stalled_duplicate_or_out_of_order_checkpoints_do_not_renew_the_deadline() {
        let start = Instant::now();
        let at = |secs| start + Duration::from_secs(secs);
        let mut host = Readiness::default();
        host.observe(Signal::DatabaseBegin, start);
        host.observe(Signal::MemoryProgress(5), at(3));
        host.observe(Signal::Other, at(20));
        host.observe(Signal::DatabaseBegin, at(21));
        host.observe(Signal::MemoryProgress(5), at(22));
        host.observe(Signal::MemoryProgress(4), at(23));
        assert_eq!(
            host.probe(start, at(27)),
            Probe::Ping(Duration::from_secs(1))
        );
        assert_eq!(host.probe(start, at(28)), Probe::Timeout);
        let new_child = Readiness::default();
        assert!(!new_child.migrating());
        assert_eq!(new_child.probe(start, at(25)), Probe::Timeout);
    }

    #[test]
    fn unrelated_startup_work_cannot_reopen_a_completed_database_phase() {
        let start = Instant::now();
        let mut host = Readiness::default();
        host.observe(Signal::DatabaseBegin, start);
        host.observe(Signal::DatabaseEnd, start);
        host.observe(Signal::DatabaseBegin, start + Duration::from_secs(15));
        host.observe(Signal::MemoryProgress(1), start + Duration::from_secs(16));
        assert!(!host.migrating());
        assert_eq!(host.probe(start, start + READY_IDLE), Probe::Timeout);
    }

    #[test]
    fn initial_errors_are_terminal_and_never_reclassified_from_raw_output() {
        assert_eq!(
            exit_diagnostic(false, Some(73), Some("engine_locked")),
            "backup_failed"
        );
        assert_eq!(exit_diagnostic(false, Some(78), None), "startup_failed");
        assert_eq!(
            exit_diagnostic(false, Some(1), Some("engine_locked")),
            "engine_locked"
        );
        assert_eq!(exit_diagnostic(false, None, None), "process_exit");
        assert_eq!(exit_diagnostic(true, Some(73), None), "process_exit");
        assert!(!can_auto_restart(false, false, 0, 5));
        assert!(!can_auto_restart(true, true, 0, 5));
        assert!(can_auto_restart(true, false, 4, 5));
        assert!(!can_auto_restart(true, false, 5, 5));
        assert!(can_retry_manually("failed", false));
        assert!(!can_retry_manually("starting", false));
        assert!(!can_retry_manually("open", false));
        assert!(!can_retry_manually("closed", true));
    }
}
