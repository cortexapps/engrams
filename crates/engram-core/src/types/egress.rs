//! Egress-policy types used by `SandboxBackend::notify_session_policy`
//! and the wire-protocol `NotifyKind::SessionEgressPolicy` frame.
//!
//! These intentionally use flat `Vec<String>` for host allow-lists
//! rather than the `engram-egress-proxy::HostList` type — the proxy
//! crate builds a matcher-friendly representation locally on
//! receipt. Keeping the cross-crate types matcher-agnostic means
//! `engram-core` doesn't pull in policy-matcher dependencies.
//!
//! ADR 0006.

use std::net::Ipv4Addr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::types::image::SecretMode;
use crate::types::integration::{
    CredentialMintSource, CredentialPurpose, GuestService, SessionTunnel,
};
use crate::{SandboxId, SessionId};

/// Per-session egress policy the host-agent's proxy registers
/// against a session's `guest_ip`. Built by the coordinator from
/// the image manifest + resolved secret bundle, shipped to the
/// owning host over the WS, applied locally by the host-agent.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionEgressPolicy {
    pub session_id: SessionId,
    pub sandbox_id: SandboxId,
    /// IP the guest VM presents on the host-side tap interface.
    /// The proxy's registry indexes by this; iptables REDIRECT
    /// preserves source IP.
    pub guest_ip: Ipv4Addr,
    /// Hostnames the manifest's `[network].allow_hosts` permits.
    pub network_allow_hosts: Vec<String>,
    /// Glob patterns from `[network].allow_host_patterns`.
    pub network_allow_host_patterns: Vec<String>,
    /// Allow ALL egress, bypassing the host allow-lists (a `[network]
    /// default = "allow"` posture). Used by the capture VM's `[warm]` hook on
    /// dev images where no agent runs at capture, so the in-session threat
    /// model doesn't apply. `#[serde(default)]` so policies serialized before
    /// this field decode as `false` (the safe default).
    #[serde(default)]
    pub allow_all: bool,
    /// Per-secret entries (placeholder → real_value with per-secret
    /// host allow-list). Empty for `SecretMode::Literal` images.
    pub secrets: Vec<EgressSecretEntry>,
    /// ADR 0056 (Plane B): per-credential injections — the coordinator has
    /// already resolved each `secret_ref` to its real value (host-side; never
    /// the orchestrator or guest). The proxy adds the auth header on outbound
    /// requests matching the host + request policy. `#[serde(default)]` so
    /// policies serialized before this field decode with none.
    #[serde(default)]
    pub injects: Vec<EgressInjectEntry>,
    /// ADR 0056 Phase 4: response-observation specs. Copied straight from the
    /// session's `IntegrationPolicy.observes` (no secret to resolve — the asset
    /// map is pure). The proxy emits an `IntegrationAsset` from a matching
    /// request's real response. `#[serde(default)]` so older policies decode.
    #[serde(default)]
    pub observes: Vec<EgressObserveEntry>,
    /// Compatibility services mounted on the session-scoped guest gateway.
    #[serde(default)]
    pub guest_services: Vec<GuestService>,
    /// Exact host-side tunnels. No credential value crosses this wire.
    #[serde(default)]
    pub tunnels: Vec<SessionTunnel>,
    /// Not read by the host: the proxy decides per connection, from
    /// `secrets`, `injects` and `observes`, whether to intercept or only
    /// filter by SNI. The field stays because this type crosses the wire as
    /// positional bincode (see `apps` below).
    pub secret_mode: SecretMode,
    /// ADR 0118: the session's own apps, so the proxy can recognise one of this
    /// guest's public hostnames at SNI-peek time and splice the connection
    /// straight back into the sibling's guest port instead of sending it out to
    /// the internet.
    ///
    /// This type crosses the coord↔host wire as positional
    /// bincode (ADR 0013), so field ORDER is the format: an inserted
    /// non-trailing field shifts every byte after it and desyncs a peer built
    /// from an older tree across a roll. A trailing field is the only wire-safe
    /// evolution — see `engram-protocol/tests/wire_golden.rs`, which pins these
    /// bytes and is what catches the mistake.
    ///
    /// `#[serde(default)]` so policies serialized before this field decode with
    /// none, and the short circuit simply never fires — the pre-ADR-0118
    /// behaviour.
    #[serde(default)]
    pub apps: Vec<AppEndpoint>,
    #[serde(default)]
    pub mcp_injects: Vec<EgressInjectEntry>,
    #[serde(default)]
    pub gates: Vec<EgressGateEntry>,
}

impl SessionEgressPolicy {
    pub fn requires_mcp_enforcement(&self) -> bool {
        !self.mcp_injects.is_empty()
            || !self.gates.is_empty()
            || self.injects.iter().any(|i| !i.mcp_tool.is_empty())
            || self
                .observes
                .iter()
                .any(|o| !o.mcp_tool.is_empty() || o.success_no_mcp_error)
    }
}

/// A request rule that never supplies credentials.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EgressGateEntry {
    pub allow_hosts: Vec<String>,
    pub allow_host_patterns: Vec<String>,
    #[serde(default)]
    pub methods: Vec<String>,
    #[serde(default)]
    pub path_globs: Vec<String>,
    #[serde(default)]
    pub graphql_operation: String,
    #[serde(default)]
    pub graphql_field: String,
    #[serde(default)]
    pub mcp_tool: String,
}

/// ADR 0118: one app's resolved public address, as the egress proxy needs it.
///
/// Distinct from the orchestrator's app DECLARATION (`{name, port}`): by the
/// time a policy is assembled the hostname has already been reserved, so what
/// travels here is the address.
///
/// `hostname` is the app's FULL public name (`<label>.<preview base domain>`),
/// not just the label, because SNI carries the whole name and comparing the
/// whole string is what makes the match exact — a label-only compare would have
/// to reconstruct the domain and could be fooled by a suffix near-miss.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppEndpoint {
    /// e.g. `api-tidy-swift-otters.preview.example.com`.
    pub hostname: String,
    /// The guest TCP port the app listens on.
    pub port: u16,
}

/// One secret's substitution policy. `placeholder` is the value the
/// guest sees in its env (`engram_ph_<session>_<hash>`); the proxy
/// replaces it with `real_value` in outbound HTTPS traffic when the
/// destination SNI matches `allow_hosts` / `allow_host_patterns`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EgressSecretEntry {
    pub placeholder: String,
    pub real_value: String,
    pub allow_hosts: Vec<String>,
    pub allow_host_patterns: Vec<String>,
}

/// ADR 0056 (Plane B): one resolved credential injection the host proxy
/// applies. The coordinator resolves the connector's `secret_ref` to
/// `secret` (its real value, host-side) before shipping; on an outbound
/// request matching `allow_hosts`/`allow_host_patterns` (SNI) AND the
/// request policy (`methods` + `path_globs`), the proxy adds
/// `header_name: <header_template rendered around secret>` (see
/// [`crate::types::header_template`]). The guest never holds the secret.
/// Empty `methods`/`path_globs` = any. A minted entry with an empty
/// `secret`, or one past `expires_at`, has no usable credential: the proxy
/// refuses its requests until a refresh gives one.
///
/// Positional bincode on the coordinator-host wire: a new field here changes
/// the bytes of every policy that carries an inject.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EgressInjectEntry {
    pub secret: String,
    pub header_name: String,
    pub header_template: String,
    pub allow_hosts: Vec<String>,
    pub allow_host_patterns: Vec<String>,
    pub methods: Vec<String>,
    pub path_globs: Vec<String>,
    /// ADR 0059: GraphQL operation type (`"query"` | `"mutation"` |
    /// `"subscription"`) for body-parsed gating; empty = a REST inject. Paired
    /// with `graphql_field`. `#[serde(default)]` so policies persisted before this
    /// field (re-read on resume) still decode.
    #[serde(default)]
    pub graphql_operation: String,
    /// ADR 0059: the GraphQL top-level field this inject authorizes; empty = REST.
    #[serde(default)]
    pub graphql_field: String,
    /// The authority used to mint this entry, or `None` for a static secret.
    /// Minted entries carry a short-lived credential — the egress
    /// proxy re-mints it via its `InjectRefresher` seam near `expires_at` so a
    /// long-lived session doesn't keep injecting an installation token that
    /// expired ~1h after boot (the campaign's reads-401/writes-succeed
    /// asymmetry). `#[serde(default)]` so policies persisted before this field
    /// (re-read on resume) decode as static.
    #[serde(default)]
    pub mint_source: Option<CredentialMintSource>,
    /// WS4: when the minted `secret` expires. `None` for a static secret (never
    /// refreshed). The proxy refreshes within 5 min of this instant — the same
    /// freshness rule the coordinator's own token cache uses (`mint_basic`).
    /// `#[serde(default)]` for resume-safety.
    #[serde(default)]
    pub expires_at: Option<DateTime<Utc>>,
    /// What a minted credential is for. The proxy asks for this purpose when
    /// it mints again: an API-purpose `Connection` mint gives a rendered
    /// header, the git purpose gives the raw token that `header_template`
    /// renders.
    #[serde(default)]
    pub purpose: CredentialPurpose,
    #[serde(default)]
    pub mcp_tool: String,
}

/// `Debug` never shows `real_value`, so a logged policy holds no secret.
impl std::fmt::Debug for EgressSecretEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EgressSecretEntry")
            .field("placeholder", &self.placeholder)
            .field("real_value", &"<redacted>")
            .field("allow_hosts", &self.allow_hosts)
            .field("allow_host_patterns", &self.allow_host_patterns)
            .finish()
    }
}

/// `Debug` never shows `secret`, so a logged policy holds no secret.
impl std::fmt::Debug for EgressInjectEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EgressInjectEntry")
            .field("secret", &"<redacted>")
            .field("header_name", &self.header_name)
            .field("header_template", &self.header_template)
            .field("allow_hosts", &self.allow_hosts)
            .field("allow_host_patterns", &self.allow_host_patterns)
            .field("methods", &self.methods)
            .field("path_globs", &self.path_globs)
            .field("graphql_operation", &self.graphql_operation)
            .field("graphql_field", &self.graphql_field)
            .field("mint_source", &self.mint_source)
            .field("expires_at", &self.expires_at)
            .field("purpose", &self.purpose)
            .finish()
    }
}

/// ADR 0056 Phase 4: one resolved response-observation spec the host proxy
/// applies. Carries no secret — the asset map operates on the response. On an
/// outbound request matching `allow_hosts`/`allow_host_patterns` (SNI) AND the
/// request policy (`methods` + `path_globs`), the proxy parses the response
/// and emits an `IntegrationAsset` (`provider`/`asset_kind`/`surface`) built
/// from `data` + `fetchable`, gated by `success_status_class`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EgressObserveEntry {
    pub allow_hosts: Vec<String>,
    pub allow_host_patterns: Vec<String>,
    pub methods: Vec<String>,
    pub path_globs: Vec<String>,
    pub provider: String,
    pub asset_kind: String,
    pub surface: String,
    pub success_status_class: Option<String>,
    /// ADR 0059: GraphQL success rule — emit only when the response has no
    /// non-empty top-level `errors` (plus HTTP 2xx). Takes precedence over
    /// `success_status_class` for a GraphQL observe. `#[serde(default)]` for
    /// resume-safety.
    #[serde(default)]
    pub success_no_graphql_errors: bool,
    /// ADR 0059: GraphQL operation type for body-parsed firing; empty = a REST
    /// observe. Paired with `graphql_field`.
    #[serde(default)]
    pub graphql_operation: String,
    /// ADR 0059: the GraphQL top-level field this observe fires on; empty = REST.
    #[serde(default)]
    pub graphql_field: String,
    pub data: Vec<(String, String)>,
    pub fetchable: Option<String>,
    /// Derive `data` fields the extractors missed from the extracted fetchable
    /// URL (GraphQL parity — see `IntegrationObserve::url_fallback`). Copied
    /// straight through from the integration policy. `#[serde(default)]` for
    /// resume-safety.
    #[serde(default)]
    pub url_fallback: Option<crate::types::integration::ObserveUrlFallback>,
    #[serde(default)]
    pub mcp_tool: String,
    #[serde(default)]
    pub success_no_mcp_error: bool,
}

#[cfg(test)]
mod debug_tests {
    use super::*;

    #[test]
    fn debug_output_never_shows_a_secret() {
        let inject = EgressInjectEntry {
            mcp_tool: String::new(),
            secret: "inject-secret".into(),
            header_name: "Authorization".into(),
            header_template: "Bearer {}".into(),
            allow_hosts: vec!["git.example.test".into()],
            allow_host_patterns: Vec::new(),
            methods: Vec::new(),
            path_globs: Vec::new(),
            graphql_operation: String::new(),
            graphql_field: String::new(),
            mint_source: None,
            expires_at: None,
            purpose: Default::default(),
        };
        let secret = EgressSecretEntry {
            placeholder: "engram_ph_x_y".into(),
            real_value: "real-secret".into(),
            allow_hosts: vec!["api.example.test".into()],
            allow_host_patterns: Vec::new(),
        };
        let shown = format!("{inject:?} {secret:?}");
        for value in ["inject-secret", "real-secret"] {
            assert!(!shown.contains(value), "{value} in {shown}");
        }
        assert!(shown.contains("Authorization") && shown.contains("engram_ph_x_y"));
    }
}
