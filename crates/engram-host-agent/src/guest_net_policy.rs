//! Keeps the guest network policy in place after startup. Other
//! components on the node insert rules at the top of the netfilter hooks
//! at any time, and a guest interface's `disable_ipv6` can be reset, so
//! "the jump is first in its hook" holds only if something checks it.
//! Each tick re-reads the live rulesets and repairs what changed.

use std::time::Duration;

use engram_sandbox_firecracker::net::{self, Drift, GuestPolicy};

/// How often the policy is checked. A tick costs two `*-save` spawns
/// and a read of each guest interface's `disable_ipv6`.
pub const INTERVAL: Duration = Duration::from_secs(30);

/// Driver state between ticks.
pub struct State {
    policy: GuestPolicy,
    /// What the last tick repaired or failed on, to log once per change.
    last: Outcome,
}

impl State {
    pub fn new(policy: GuestPolicy) -> Self {
        Self {
            policy,
            last: Outcome::Clean,
        }
    }
}

/// The result of one tick. A component that re-inserts its rule in a
/// loop makes the same repair each tick: each repair is counted, and a
/// log line is written only when the outcome differs from the last one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Clean,
    Repaired(Vec<Drift>),
    Failed(String),
}

/// One tick: check the policy, repair it, count and log the result.
pub async fn run_once(state: &mut State) -> Outcome {
    let outcome = match net::reassert_guest_policy(&mut state.policy).await {
        Ok(drift) if drift.is_empty() => Outcome::Clean,
        Ok(drift) => Outcome::Repaired(drift),
        Err(e) => Outcome::Failed(e.to_string()),
    };
    match &outcome {
        Outcome::Clean => {}
        Outcome::Repaired(drift) => {
            metrics::counter!(crate::metrics::GUEST_NET_POLICY_REPAIRS_TOTAL).increment(1);
            if state.last != outcome {
                let drift: Vec<String> = drift.iter().map(ToString::to_string).collect();
                tracing::warn!(?drift, "guest network policy changed; repaired it");
            }
        }
        Outcome::Failed(error) => {
            metrics::counter!(crate::metrics::GUEST_NET_POLICY_REASSERT_FAILURES_TOTAL)
                .increment(1);
            if state.last != outcome {
                tracing::error!(%error, "guest network policy check failed");
            }
        }
    }
    state.last = outcome.clone();
    outcome
}

/// Start the periodic check. Both counters export from here at zero, so a
/// host that runs the policy and has repaired nothing reads 0, not an
/// absent series.
pub fn spawn(policy: GuestPolicy) -> tokio::task::JoinHandle<()> {
    metrics::counter!(crate::metrics::GUEST_NET_POLICY_REPAIRS_TOTAL).absolute(0);
    metrics::counter!(crate::metrics::GUEST_NET_POLICY_REASSERT_FAILURES_TOTAL).absolute(0);
    tokio::spawn(async move {
        let mut state = State::new(policy);
        let mut tick = engram_core::periodic(INTERVAL);
        loop {
            tick.tick().await;
            run_once(&mut state).await;
        }
    })
}
