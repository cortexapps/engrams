//! Persist only the parts of an exec that earlier attaches have not recorded.
use super::*;
use crate::state::SessionEvent;
use chrono::{DateTime, Utc};
use engram_core::traits::ExecLifecycleEventKind;

#[derive(Default)]
struct Cursor {
    pos: u64,
    recorded: u64,
}

impl Cursor {
    // Trim the raw range before lossy UTF-8 conversion.
    fn advance(&mut self, bytes: &[u8]) -> Option<(u64, u64, String)> {
        let start = self.pos;
        self.pos += bytes.len() as u64;
        if self.pos <= self.recorded {
            return None;
        }
        let from = start.max(self.recorded);
        Some((
            from,
            self.pos,
            String::from_utf8_lossy(&bytes[(from - start) as usize..]).into_owned(),
        ))
    }
}

pub(super) struct Recording {
    command: Vec<String>,
    caller_id: bool,
    stdout: Cursor,
    stderr: Cursor,
}
impl Recording {
    pub(super) fn new(req: &SandboxExecRequest) -> Self {
        Self {
            command: req.command.clone(),
            caller_id: req.exec_id.is_some(),
            stdout: Cursor {
                pos: req.stdout_offset.unwrap_or_default(),
                ..Default::default()
            },
            stderr: Cursor {
                pos: req.stderr_offset.unwrap_or_default(),
                ..Default::default()
            },
        }
    }
    pub(super) async fn attach(
        mut self,
        state: &SharedState,
        id: SessionId,
        exec_id: &str,
    ) -> Result<History, ApiError> {
        let zero_offsets = self.stdout.pos == 0 && self.stderr.pos == 0;
        let emit_exec_started = if !zero_offsets {
            false
        } else if self.caller_id {
            state
                .services
                .meta
                .session_exec_event_at(id, exec_id, ExecLifecycleEventKind::Started)
                .await?
                .is_none()
        } else {
            true
        };

        let started_at = state.services.clock.now_mono();
        let at = state.services.clock.now_utc();
        let stdout_high_water = state
        .services
        .meta
        .session_exec_output_high_water(id, exec_id, engram_core::traits::ExecOutputStream::Stdout)
        .await
        .unwrap_or_else(|e| {
            tracing::warn!(error = %e, "stdout high-water lookup failed; recording at-least-once");
            0
        });
        let stderr_high_water = state
        .services
        .meta
        .session_exec_output_high_water(id, exec_id, engram_core::traits::ExecOutputStream::Stderr)
        .await
        .unwrap_or_else(|e| {
            tracing::warn!(error = %e, "stderr high-water lookup failed; recording at-least-once");
            0
        });

        self.stdout.recorded = stdout_high_water;
        self.stderr.recorded = stderr_high_water;
        Ok(History {
            state: state.clone(),
            id,
            exec_id: exec_id.to_owned(),
            started_at,
            start: emit_exec_started.then_some((self.command, at)),
            stdout: self.stdout,
            stderr: self.stderr,
        })
    }
}

pub(super) struct History {
    state: SharedState,
    id: SessionId,
    exec_id: String,
    started_at: Duration,
    start: Option<(Vec<String>, DateTime<Utc>)>,
    stdout: Cursor,
    stderr: Cursor,
}
impl History {
    pub(super) async fn record(&mut self, ev: &ExecEvent) {
        // A refused attach must leave the ticket free for a real start.
        if matches!(ev, ExecEvent::Refused(_)) {
            return;
        }
        if let Some((command, at)) = self.start.take() {
            self.emit(SessionEvent::ExecStarted {
                exec_id: self.exec_id.clone(),
                command,
                at,
            })
            .await;
        }
        let event = match ev {
            ExecEvent::Stdout(bytes) => {
                self.stdout
                    .advance(bytes)
                    .map(|(bytes_start, bytes_end, chunk)| SessionEvent::Stdout {
                        exec_id: self.exec_id.clone(),
                        bytes_start,
                        bytes_end,
                        chunk,
                    })
            }
            ExecEvent::Stderr(bytes) => {
                self.stderr
                    .advance(bytes)
                    .map(|(bytes_start, bytes_end, chunk)| SessionEvent::Stderr {
                        exec_id: self.exec_id.clone(),
                        bytes_start,
                        bytes_end,
                        chunk,
                    })
            }
            _ => None,
        };
        if let Some(event) = event {
            self.emit(event).await;
        }
    }
    async fn emit(&self, event: SessionEvent) {
        if let Err(error) = self.state.emit(self.id, event).await {
            tracing::warn!(%error,"exec event persistence failed; live stream continues");
        }
    }
    pub(super) async fn finish(&self, exit_status: Option<i32>) -> ExecRusage {
        let state = &self.state;
        let id = self.id;
        let exec_id = self.exec_id.as_str();
        let started_at = self.started_at;
        let recorded_started_at = state
            .services
            .meta
            .session_exec_event_at(id, exec_id, ExecLifecycleEventKind::Started)
            .await
            .unwrap_or_else(|e| {
                tracing::warn!(
                    error = %e,
                    "exec_started lookup failed; wall_ms falls back to the attach segment",
                );
                None
            });
        let wall_ms = match recorded_started_at {
            Some(started) => (state.services.clock.now_utc() - started)
                .num_milliseconds()
                .max(0) as u64,
            None => state
                .services
                .clock
                .now_mono()
                .saturating_sub(started_at)
                .as_millis() as u64,
        };
        let rusage = ExecRusage {
            wall_ms,
            ..ExecRusage::default()
        };
        // A journal replay of an already-complete exec reaches a real Exit
        // on EVERY attach, so completion is deduplicated by exec_id against
        // the durable log — same residual concurrent-attach race as the
        // ExecStarted dedup above; a failed lookup degrades to at-least-once.
        let already_completed = state
            .services
            .meta
            .session_exec_event_at(id, exec_id, ExecLifecycleEventKind::Completed)
            .await
            .unwrap_or_else(|e| {
                tracing::warn!(
                    error = %e,
                    "exec_completed dedup lookup failed; emitting (at-least-once)",
                );
                None
            })
            .is_some();
        if !already_completed {
            let _ = state
                .emit(
                    id,
                    SessionEvent::ExecCompleted {
                        exec_id: exec_id.to_owned(),
                        exit_status,
                        rusage,
                        at: state.services.clock.now_utc(),
                    },
                )
                .await
                .map_err(|e| tracing::warn!(error = %e, "exec_completed event persistence failed"));
        }
        rusage
    }
}
