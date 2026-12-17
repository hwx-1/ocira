// The engine's stderr can contain arbitrary text, including local paths and
// credentials. Keep only a strictly typed, bounded projection in host logs.
use serde_json::Value;

pub fn startup_log(line: &str) -> Option<String> {
    let raw = line.strip_prefix("OCIRA_STARTUP ")?;
    if raw.len() > 512 {
        return None;
    }
    let record = serde_json::from_str::<Value>(raw).ok()?;
    let stage = record.get("stage")?.as_str()?;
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
    let tool = record.get("tool")?.as_str()?;
    if !matches!(
        tool,
        "fs" | "sqlite" | "daemon" | "whoami" | "icacls" | "chmod"
    ) {
        return None;
    }
    let phase = record.get("phase")?.as_str()?;
    if !matches!(phase, "begin" | "ok" | "failed") {
        return None;
    }
    let elapsed = record.get("elapsedMs")?.as_u64()?;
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
    Some(result)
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
        let safe = startup_log(line).unwrap();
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
