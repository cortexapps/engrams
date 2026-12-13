//! Per-session state lookup.
//!
//! The proxy receives a connection on the host and recovers the
//! source IP via `peer_addr`. That IP uniquely identifies a sandbox
//! (each VM owns a `/30` and the guest is always `.2`). The
//! registry maps `guest_ip → SessionState` for fast accept-time
//! lookup.
//!
//! Host policy updates register and unregister sessions. The guest-IP and
//! session-ID maps stay in sync so cleanup cannot remove another session.

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};
use engram_core::types::egress::AppEndpoint;
use engram_core::types::integration::{
    CredentialMintSource, CredentialPurpose, GuestService, SessionTunnel,
};
use engram_core::SessionId;
use parking_lot::RwLock;

use crate::policy::HostList;

/// Everything the proxy needs to make a decision for a connection
/// arriving from a given guest IP.
#[derive(Clone, Debug)]
pub struct SessionState {
    pub managed_deny: Option<engram_core::types::managed_deny::ManagedDenyPolicy>,
    pub session_id: SessionId,
    /// The sandbox this session is bound to. Carried so the ADR 0118 short
    /// circuit can dial a guest port without a session→sandbox lookup — the
    /// policy that built this state already knew both.
    pub sandbox_id: engram_core::SandboxId,
    pub guest_ip: Ipv4Addr,
    /// `manifest.network.allow_hosts` ∪ `allow_host_patterns`.
    /// Hosts on this list are reachable; the proxy splices traffic
    /// through if no per-secret rule applies.
    pub network_allow: HostList,
    /// Allow ALL egress, bypassing `network_allow` entirely (a `[network]
    /// default = "allow"` posture). The capture VM's `[warm]` hook uses this
    /// on dev images where no agent runs at capture. Per-secret/inject/observe
    /// MITM rules still take precedence (they're matched first in `decide`).
    pub allow_all: bool,
    /// Per-secret entries. Any of these whose `allow` matches the
    /// SNI triggers MITM + substitution.
    pub secrets: Vec<SecretEntry>,
    /// ADR 0056 (Plane B): per-credential injections. Any whose `allow`
    /// matches the SNI triggers MITM; the proxy then enforces the entry's
    /// `RequestPolicy` (method + path) and, on a match, adds its auth
    /// header. A request to an inject-gated host whose shape matches no
    /// entry is rejected. The guest never holds the injected secret.
    pub injects: Vec<InjectEntry>,
    /// ADR 0056 (Phase 4): response-observation specs. Any whose `allow`
    /// matches the SNI triggers MITM; for a request whose shape matches the
    /// entry's `RequestPolicy`, the proxy buffers + parses the *response* and
    /// emits an `IntegrationAsset` (the side-effect ⟹ event invariant). An
    /// observe-only host (no secret, no inject) is MITM'd purely to observe.
    pub observes: Vec<ObserveEntry>,
    /// Compatibility services mounted on this session's guest gateway.
    pub guest_services: Vec<GuestService>,
    /// Exact host-side tunnels compiled for this session.
    pub tunnels: Vec<SessionTunnel>,
    /// ADR 0118: this session's OWN app hostnames. When a guest dials one of
    /// them, the proxy splices the connection straight back into the sibling's
    /// guest port instead of sending it to the internet — the two apps are
    /// already in one trust domain, so a round trip through DNS, the load
    /// balancer and the orchestrator would buy nothing but latency.
    ///
    /// Checked BEFORE `network_allow`, like the secret/inject/observe arms: an
    /// app's own sibling is not an egress destination, so it does not need an
    /// allow-list entry.
    pub apps: Vec<AppEndpoint>,
}

#[derive(Clone)]
pub struct SecretEntry {
    /// `engram_ph_<sess>_<hash>`. Embedded by `apply_secrets_to_env`
    /// in the guest's environment; substituted on outbound traffic
    /// when the destination matches.
    pub placeholder: String,
    /// The real secret. Lives only in this struct on the host.
    pub real_value: String,
    /// Hosts the real value may be substituted on. SNI matched against
    /// this list at MITM time.
    pub allow: HostList,
}

/// `Debug` never shows `real_value`.
impl std::fmt::Debug for SecretEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecretEntry")
            .field("placeholder", &self.placeholder)
            .field("real_value", &"<redacted>")
            .field("allow", &self.allow)
            .finish()
    }
}

/// ADR 0056 (Plane B): a credential the proxy injects host-side. The
/// guest holds no placeholder; on an outbound request matching `allow`
/// (SNI) AND `policy` (method + path), the proxy adds
/// `header_name: <header_template rendered around secret>`. The secret lives
/// only in this struct, on the host.
///
/// The credential is refreshable. A minted entry (`mint_source` present)
/// carries a short-lived credential (a GitHub App installation
/// token, ~1h TTL) that the proxy re-mints via its [`InjectRefresher`] seam
/// near expiry — closing the campaign's reads-401/writes-succeed asymmetry
/// where the boot-time inject token was minted ONCE and went stale ~1h later.
#[derive(Clone, Debug)]
pub struct InjectEntry {
    pub header_name: String,
    /// Rendered by [`InjectEntry::rendered_value`].
    pub header_template: String,
    /// Hosts (SNI) this injection applies to.
    pub allow: HostList,
    /// Request shapes this injection gates + applies to.
    pub policy: RequestPolicy,
    /// The typed provider or named-connection source for this credential.
    /// `None` marks a static, non-refreshable secret. A source makes the proxy
    /// re-mint `cred` through [`InjectRefresher`] near expiry.
    pub mint_source: Option<CredentialMintSource>,
    /// What the minted credential is for; a refresh asks for the same purpose.
    pub purpose: CredentialPurpose,
    /// WS4: the refreshable credential cell. [`Self::secret`] reads the current
    /// value; [`Self::refresh_if_stale`] re-mints it (single-flighted) when a
    /// near-expiry request arrives. The secret lives only here, on the host.
    pub cred: Arc<RefreshableCred>,
}

impl InjectEntry {
    /// The current secret to inject (host-side only).
    pub fn secret(&self) -> String {
        self.cred.secret()
    }

    /// Whether this entry, registered again, takes over `old`'s credential: it
    /// arrives with no credential (a git host entry mints on first use), and
    /// `old` is the same credential (hosts, header, template, purpose and mint
    /// source). An entry that arrives with a credential (an API entry the
    /// coordinator minted for this registration) keeps its own.
    pub fn keeps_credential_of(&self, old: &InjectEntry) -> bool {
        self.mint_source.is_some()
            && self.secret().is_empty()
            && self.mint_source == old.mint_source
            && self.purpose == old.purpose
            && self.allow == old.allow
            && self.header_name == old.header_name
            && self.header_template == old.header_template
    }

    /// A minted entry with no credential, or one past a hard expiry
    /// ([`CredentialMintSource::expiry_is_hard`]). Its requests are refused:
    /// sending them without the header would reach the upstream
    /// unauthenticated, and an expired token authenticates nothing.
    pub fn credential_unavailable(&self) -> bool {
        self.mint_source
            .as_ref()
            .is_some_and(|source| !self.cred.usable(source.expiry_is_hard()))
    }

    /// The header value: the template rendered around the current secret for
    /// this entry's purpose.
    pub fn rendered_value(&self) -> String {
        engram_core::types::header_template::render(
            &self.header_template,
            &self.secret(),
            &self.purpose,
        )
    }

    /// Every form of the current secret the rendered header carries.
    pub fn secret_forms(&self) -> Vec<String> {
        engram_core::types::header_template::secret_forms(
            &self.header_template,
            &self.secret(),
            &self.purpose,
        )
    }

    /// WS4: if this is a refreshable (minted) entry within 5 min of expiry,
    /// re-mint it via `refresher`, single-flighted so concurrent connections
    /// re-mint at most once. On refresh failure the stale secret is kept while
    /// it has not expired (it still authenticates); past its expiry the entry
    /// is unavailable. Further attempts back off briefly so a dead
    /// credential (e.g. a revoked connector OAuth grant) doesn't turn every
    /// guest request into a coordinator round-trip. A no-op for a static
    /// entry (no `mint_source`) or one still inside its validity window.
    pub async fn refresh_if_stale(&self, session_id: SessionId, refresher: &dyn InjectRefresher) {
        let Some(mint_source) = &self.mint_source else {
            return;
        };
        if self.cred.fresh_enough() || self.cred.in_failure_backoff() {
            return;
        }
        // Single-flight: hold the async guard across the re-mint. Late arrivals
        // block here, then re-check and observe the freshly-minted value.
        let _guard = self.cred.refreshing.lock().await;
        if self.cred.fresh_enough() || self.cred.in_failure_backoff() {
            return; // another connection refreshed (or failed) while we waited
        }
        match refresher
            .refresh(session_id, mint_source, self.purpose.clone())
            .await
        {
            Some(fresh) => {
                *self.cred.current.write() = CredState {
                    secret: fresh.secret,
                    expires_at: Some(fresh.expires_at),
                };
                // A connector-OAuth resolve serves the STALE token on a
                // transient provider failure rather than erroring (the
                // coordinator's stale-on-transient contract), so a `Some`
                // reply is not proof of a fresh credential. If what came
                // back is still inside the re-mint window, arm the backoff
                // anyway — otherwise every guest request would repeat the
                // coordinator round-trip for the whole outage window.
                if self.cred.fresh_enough() {
                    *self.cred.failure_backoff_until.write() = None;
                } else {
                    *self.cred.failure_backoff_until.write() =
                        Some(crate::time_source::wall_now() + REFRESH_FAILURE_BACKOFF);
                    tracing::warn!(
                        source = ?mint_source,
                        %session_id,
                        "egress inject refresh returned a still-stale credential; backing off",
                    );
                }
            }
            None => {
                *self.cred.failure_backoff_until.write() =
                    Some(crate::time_source::wall_now() + REFRESH_FAILURE_BACKOFF);
                tracing::warn!(
                    source = ?mint_source,
                    %session_id,
                    "egress inject refresh failed; the entry keeps its current \
                     credential, which is not sent past a hard expiry",
                );
            }
        }
    }
}

/// How long a failed refresh suppresses re-attempts. Long enough that a dead
/// credential doesn't spam the coordinator on every guest request, short
/// enough that a transient coordinator blip recovers within a minute.
const REFRESH_FAILURE_BACKOFF: Duration = Duration::seconds(45);

/// WS4: the mutable, single-flighted credential behind an [`InjectEntry`]. Reads
/// (`secret`) take a short `parking_lot` read lock; a refresh holds the async
/// `refreshing` mutex so a burst of concurrent connections re-mints at most once.
#[derive(Debug)]
pub struct RefreshableCred {
    current: RwLock<CredState>,
    refreshing: tokio::sync::Mutex<()>,
    /// Set after a failed refresh; attempts are suppressed until it passes.
    failure_backoff_until: RwLock<Option<DateTime<Utc>>>,
}

#[derive(Clone)]
struct CredState {
    secret: String,
    /// `None` for a static secret (never refreshed).
    expires_at: Option<DateTime<Utc>>,
}

/// `Debug` never shows `secret`, so every type that holds a credential
/// (`RefreshableCred`, `InjectEntry`, `Decision`) prints without it.
impl std::fmt::Debug for CredState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CredState")
            .field("secret", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

impl RefreshableCred {
    /// Build a cell. `expires_at = None` marks a static secret (never refreshed).
    pub fn new(secret: String, expires_at: Option<DateTime<Utc>>) -> Arc<Self> {
        Arc::new(Self {
            current: RwLock::new(CredState { secret, expires_at }),
            refreshing: tokio::sync::Mutex::new(()),
            failure_backoff_until: RwLock::new(None),
        })
    }

    fn in_failure_backoff(&self) -> bool {
        self.failure_backoff_until
            .read()
            .is_some_and(|until| crate::time_source::wall_now() < until)
    }

    fn secret(&self) -> String {
        self.current.read().secret.clone()
    }

    /// Is there a secret to send? With `hard_expiry`, it must also be before
    /// `expires_at`.
    fn usable(&self, hard_expiry: bool) -> bool {
        let state = self.current.read();
        !state.secret.is_empty()
            && (!hard_expiry
                || state
                    .expires_at
                    .is_none_or(|exp| exp > crate::time_source::wall_now()))
    }

    /// Is the credential comfortably inside its validity window? A static secret
    /// (no TTL) is always fresh; a minted one is fresh until 5 min before expiry —
    /// the same window the coordinator's own token cache re-mints on
    /// (`GitHubApp::mint_basic`), so the proxy asks for a re-mint exactly when a
    /// fresh token is actually available.
    fn fresh_enough(&self) -> bool {
        match self.current.read().expires_at {
            None => true,
            Some(exp) => exp > crate::time_source::wall_now() + Duration::minutes(5),
        }
    }
}

/// WS4: the seam the host-agent injects so the proxy can re-mint a near-expiry
/// inject credential via the coordinator (which holds the mint authority). An
/// async trait object — unlike the fire-and-forget [`crate::observe::ObserveSink`]
/// the proxy AWAITS the fresh secret before injecting it.
#[async_trait]
pub trait InjectRefresher: Send + Sync {
    /// Re-mint the credential for `mint_source` on `session_id`, in the form
    /// `purpose` takes. `None` means the refresh failed: the entry keeps its
    /// current secret (see [`InjectEntry::credential_unavailable`]).
    async fn refresh(
        &self,
        session_id: SessionId,
        mint_source: &CredentialMintSource,
        purpose: CredentialPurpose,
    ) -> Option<RefreshedInject>;
}

/// WS4: the result of an [`InjectRefresher::refresh`]: the fresh secret the
/// entry's template renders (a pre-rendered header value for an API-purpose
/// `Connection` mint, else the raw token) and its new expiry. `header_name` is
/// unchanged across a refresh, so it isn't carried here.
#[derive(Clone)]
pub struct RefreshedInject {
    pub secret: String,
    pub expires_at: DateTime<Utc>,
}

/// `Debug` never shows `secret`.
impl std::fmt::Debug for RefreshedInject {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RefreshedInject")
            .field("secret", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// ADR 0059: a GraphQL operation type. The body-parsed operation must equal this
/// for a [`GraphqlMatch`] to fire.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GraphqlOperation {
    Query,
    Mutation,
    Subscription,
}

impl GraphqlOperation {
    /// Parse the wire token (`"query"` | `"mutation"` | `"subscription"`,
    /// case-insensitive). `None` for anything else (a REST entry leaves the
    /// GraphQL fields empty, so the caller only parses non-empty tokens).
    pub fn parse(s: &str) -> Option<Self> {
        match s.to_ascii_lowercase().as_str() {
            "query" => Some(Self::Query),
            "mutation" => Some(Self::Mutation),
            "subscription" => Some(Self::Subscription),
            _ => None,
        }
    }
}

/// ADR 0059: one GraphQL operation matcher — operation type + top-level field
/// name (e.g. `mutation` / `mergePullRequest`). Field comparison is
/// case-sensitive (GraphQL field names are); operation is the enum.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GraphqlMatch {
    pub operation: GraphqlOperation,
    pub field: String,
}

impl GraphqlMatch {
    /// Does this matcher cover a parsed `(operation, field)` selection? The field
    /// is the *underlying* GraphQL field name (aliases are resolved by the parser
    /// before this is called — an alias must never bypass the gate).
    pub fn matches(&self, operation: GraphqlOperation, field: &str) -> bool {
        self.operation == operation && self.field == field
    }
}

/// Request shapes permitted for a host-matched injection.
/// Empty method and path lists allow any method and any path.
/// Path globs match the whole target; `*` includes `/` unless the pattern has
/// a `segment:` or `segment-path:` prefix. GraphQL entries also require a
/// matching body-parsed operation and field.
#[derive(Clone, Debug, Default)]
pub struct RequestPolicy {
    pub methods: Vec<String>,
    pub path_globs: Vec<String>,
    pub graphql: Option<GraphqlMatch>,
}

impl RequestPolicy {
    /// Is `(method, path)` permitted by the REST gate? Method match is
    /// case-insensitive; path match is a glob over the whole path (`*` = any
    /// chars). Empty list = "any". This ignores `graphql` — GraphQL entries are
    /// gated by [`Self::method_matches`] + [`Self::path_matches`] **plus** the
    /// body parse (see `intercept`), not by `allows`.
    pub fn allows(&self, method: &str, path: &str) -> bool {
        self.method_matches(method) && self.path_matches(path)
    }

    /// Case-insensitive method match; empty `methods` = any method.
    pub fn method_matches(&self, method: &str) -> bool {
        self.methods.is_empty() || self.methods.iter().any(|m| m.eq_ignore_ascii_case(method))
    }

    /// Glob path match over the whole path; empty `path_globs` = any path.
    /// A non-empty list matches only an unambiguous path (see
    /// [`path_is_unambiguous`]), because the upstream must route the same
    /// resource that the glob saw.
    /// A `segment:` prefix makes each `*` stop at `/`. `segment-path:` also
    /// excludes the query string from matching; Google Cloud policies and
    /// connector operations that gate one resource path use it, because
    /// clients add query parameters such as `alt=json` or `per_page`.
    pub fn path_matches(&self, path: &str) -> bool {
        if self.path_globs.is_empty() {
            return true;
        }
        path_is_unambiguous(path)
            && self.path_globs.iter().any(|pattern| {
                if let Some(pattern) = pattern.strip_prefix("segment-path:") {
                    segment_glob_match(pattern, path.split_once('?').map_or(path, |(path, _)| path))
                } else if let Some(pattern) = pattern.strip_prefix("segment:") {
                    segment_glob_match(pattern, path)
                } else {
                    glob_match(pattern, path)
                }
            })
    }
}

/// Can an upstream normalize this request target to a different path?
///
/// Rejects a fragment, an empty segment, a backslash, a control byte, an
/// encoded `%` (a second decoding pass), and a dot segment in any spelling:
/// literal, percent-encoded, with `;` parameters, or behind an encoded `/`.
/// An encoded `/` alone is accepted, because APIs such as GitLab, npm and
/// Cloud Storage use it inside one segment. The query string is not checked.
fn path_is_unambiguous(target: &str) -> bool {
    if target == "*" {
        return true;
    }
    if target.contains('#') {
        return false;
    }
    let path = target.split_once('?').map_or(target, |(path, _)| path);
    let Some(rest) = path.strip_prefix('/') else {
        return false;
    };
    !rest.contains("//") && rest.split('/').all(segment_is_unambiguous)
}

fn segment_is_unambiguous(segment: &str) -> bool {
    let Some(decoded) = percent_decode(segment) else {
        return false;
    };
    decoded
        .iter()
        .all(|&byte| !byte.is_ascii_control() && byte != b'\\' && byte != b'%')
        && decoded.split(|&byte| byte == b'/').all(|piece| {
            let name = piece.split(|&byte| byte == b';').next().unwrap_or(piece);
            name != b"." && name != b".."
        })
}

/// Decode `%XX` escapes. `None` for a malformed escape or a raw space or
/// control byte, which a request target cannot carry.
fn percent_decode(segment: &str) -> Option<Vec<u8>> {
    let mut decoded = Vec::with_capacity(segment.len());
    let mut bytes = segment.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let high = char::from(bytes.next()?).to_digit(16)?;
            let low = char::from(bytes.next()?).to_digit(16)?;
            decoded.push(u8::try_from(high * 16 + low).ok()?);
        } else if byte.is_ascii_control() || byte == b' ' {
            return None;
        } else {
            decoded.push(byte);
        }
    }
    Some(decoded)
}

/// Glob match: `*` matches any run of characters (including `/`); the pattern
/// must match the ENTIRE `text`. Iterative with backtracking (O(n·m), no
/// recursion blow-up). `*` is the only metacharacter — connector match paths use
/// nothing else.
fn glob_match(pattern: &str, text: &str) -> bool {
    glob_match_with(pattern, text, true)
}

/// Google resource-path glob: `*` matches within one `/`-delimited segment.
fn segment_glob_match(pattern: &str, text: &str) -> bool {
    glob_match_with(pattern, text, false)
}

fn glob_match_with(pattern: &str, text: &str, star_matches_slash: bool) -> bool {
    let p = pattern.as_bytes();
    let t = text.as_bytes();
    let (mut pi, mut ti) = (0usize, 0usize);
    // Backtrack point: the last `*` seen, and where in `text` we resumed it.
    let (mut star, mut star_ti) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && p[pi] == b'*' {
            star = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if let Some(s) = star {
            // Mismatch under a `*`: let the `*` swallow one more char of `text`.
            if !star_matches_slash && t[star_ti] == b'/' {
                return false;
            }
            pi = s + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    // Trailing `*`s in the pattern match the empty remainder.
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

/// ADR 0056 (Phase 4): when does an observed response count as a successful
/// side effect worth recording? The proxy evaluates this against the parsed
/// response status. Omitted in the connector → `Always`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum SuccessRule {
    /// Record only when the response status is 2xx.
    #[default]
    StatusClass2xx,
    /// Record on any status (the connector omitted a success rule).
    Always,
    /// ADR 0059 (GraphQL): record when the response is HTTP 2xx AND its JSON body
    /// carries no non-empty top-level `errors` array. The `errors` check needs the
    /// body, so [`Self::satisfied_by`] only covers the 2xx half; `observe::evaluate`
    /// applies the `errors` gate for this variant.
    NoGraphqlErrors,
}

impl SuccessRule {
    /// Does `status` satisfy this rule's HTTP-status half? `None` (unparseable
    /// status) is treated as "indeterminate" — see [`crate::observe`] for the
    /// coarse-emit posture. For [`Self::NoGraphqlErrors`] the body-level `errors`
    /// check is applied separately in `observe::evaluate`.
    pub fn satisfied_by(&self, status: u16) -> bool {
        match self {
            Self::StatusClass2xx | Self::NoGraphqlErrors => (200..300).contains(&status),
            Self::Always => true,
        }
    }
}

/// ADR 0056 (Phase 4): one response-observation spec. On an outbound request
/// matching `allow` (SNI) AND `policy` (method + path), the proxy buffers the
/// response and — when `success` is satisfied — emits an `IntegrationAsset`
/// built from `data`/`fetchable` (uniform `$.resp.*` / `$.req.*` / `$.status`
/// extractor paths). Opaque `surface` ("action" | "asset") — the coordinator
/// maps it to its `AssetSurface`. The proxy never asserts asset truth from the
/// guest; it reads the real response bytes.
#[derive(Clone, Debug)]
pub struct ObserveEntry {
    pub allow: HostList,
    pub policy: RequestPolicy,
    pub provider: String,
    pub asset_kind: String,
    pub surface: String,
    pub success: SuccessRule,
    /// `(field name, extractor path)` pairs, e.g. `("number", "$.resp.number")`
    /// or `("title", "$.vars.input.title")` (GraphQL request variables).
    /// Repeated field names form a fallback chain — the first extractor that
    /// resolves wins (`observe::evaluate`).
    pub data: Vec<(String, String)>,
    /// Extractor path yielding an external URL, e.g. `"$.resp.html_url"`.
    pub fetchable: Option<String>,
    /// Derive `data` fields the extractors missed from the fetchable URL
    /// (GraphQL parity — a response echoes only the client's selection set).
    /// See [`crate::observe::UrlFallback`].
    pub url_fallback: Option<crate::observe::UrlFallback>,
}

#[derive(Default)]
pub struct Registry {
    inner: RwLock<RegistryInner>,
}

#[derive(Default)]
struct RegistryInner {
    by_guest_ip: HashMap<Ipv4Addr, Arc<SessionState>>,
    by_session: HashMap<SessionId, Ipv4Addr>,
    controls: HashMap<SessionId, Arc<crate::connections::Connections>>,
    managed_floor: HashMap<SessionId, engram_core::types::managed_deny::ManagedDenyPolicy>,
}

impl RegistryInner {
    // A private allocation stays visible to quarantine until its owner retires it.
    fn conflicts_with_private_guest(&self, state: &SessionState) -> bool {
        self.by_guest_ip.get(&state.guest_ip).is_some_and(|old| {
            old.session_id != state.session_id
                && (old.managed_deny.is_some() || state.managed_deny.is_some())
        })
    }
}

impl Registry {
    pub fn managed_sessions(&self) -> Vec<SessionId> {
        let state = self.inner.read();
        state
            .by_session
            .keys()
            .filter(|id| state.managed_floor.contains_key(id))
            .copied()
            .collect()
    }
    pub fn new() -> Self {
        Self::default()
    }

    /// Replace ordinary registrations for this session or guest IP.
    pub fn register(&self, state: SessionState) {
        // Synchronous registration is for an initial/ordinary policy. Managed
        // replacement must use apply, which closes and drains old sockets.
        let mut g = self.inner.write();
        if state.managed_deny.is_some()
            || g.managed_floor.contains_key(&state.session_id)
            || g.conflicts_with_private_guest(&state)
        {
            return;
        }
        Self::publish(&mut g, state);
    }

    fn publish(g: &mut RegistryInner, mut state: SessionState) {
        let guest_ip = state.guest_ip;
        let session_id = state.session_id;
        if let Some(policy) = &state.managed_deny {
            g.managed_floor.insert(session_id, policy.clone());
        }
        // Reuse a minted credential only for the same VM and policy scope.
        // Both ordinary registration and the daemon's async apply use this path.
        if let Some(previous) = g.by_guest_ip.get(&guest_ip).filter(|old| {
            old.session_id == session_id
                && old.sandbox_id == state.sandbox_id
                && old.managed_deny == state.managed_deny
        }) {
            for entry in &mut state.injects {
                if let Some(old) = previous
                    .injects
                    .iter()
                    .find(|old| entry.keeps_credential_of(old))
                {
                    entry.cred = old.cred.clone();
                }
            }
        }
        let arc = Arc::new(state);
        g.controls.entry(session_id).or_default();
        // A session can move to a different guest IP.
        if let Some(old_ip) = g.by_session.insert(session_id, guest_ip) {
            if old_ip != guest_ip {
                g.by_guest_ip.remove(&old_ip);
            }
        }
        if let Some(displaced) = g.by_guest_ip.insert(guest_ip, arc) {
            if displaced.session_id != session_id {
                g.by_session.remove(&displaced.session_id);
            }
        }
    }

    pub fn enroll(
        &self,
        guest_ip: Ipv4Addr,
    ) -> Option<(Arc<SessionState>, crate::connections::ConnectionLease)> {
        let g = self.inner.read();
        let state = g.by_guest_ip.get(&guest_ip)?.clone();
        let lease = g.controls.get(&state.session_id)?.enroll()?;
        Some((state, lease))
    }

    /// Trusted host identity only. Enroll before cloning the policy snapshot.
    /// Holding this lease makes replacement wait for allocation cleanup.
    pub fn enroll_session(
        &self,
        session: SessionId,
    ) -> Option<(Arc<SessionState>, crate::connections::ConnectionLease)> {
        let g = self.inner.read();
        let lease = g.controls.get(&session)?.enroll()?;
        let ip = g.by_session.get(&session)?;
        let state = g.by_guest_ip.get(ip)?;
        if state.session_id != session {
            return None;
        }
        Some((state.clone(), lease))
    }

    /// Transfer a NEVER-BOUND private allocation lease. The ingress owns the
    /// no-flow proof; all other old leases must drain before the new Arc exists.
    pub async fn handoff_closed_private(
        &self,
        expected: &Arc<SessionState>,
        lease: &mut Option<crate::connections::ConnectionLease>,
        state: SessionState,
    ) -> Result<Arc<SessionState>, String> {
        let invalid = || "closed private policy handoff changed".to_string();
        let new = state.managed_deny.as_ref().ok_or_else(invalid)?;
        new.validate()?;
        let old = expected.managed_deny.as_ref().ok_or_else(invalid)?;
        if state.session_id != expected.session_id
            || state.sandbox_id != expected.sandbox_id
            || state.guest_ip != expected.guest_ip
            || !state.tunnels.is_empty()
            || new.revision < old.revision
            || !new.contains(old)
            || (new.revision == old.revision && new != old)
        {
            return Err(invalid());
        }
        let control = self
            .inner
            .read()
            .controls
            .get(&state.session_id)
            .cloned()
            .ok_or_else(invalid)?;
        let _apply = control.apply.lock().await;
        {
            let g = self.inner.read();
            if !g
                .by_guest_ip
                .get(&state.guest_ip)
                .is_some_and(|s| Arc::ptr_eq(s, expected))
                || !lease.as_ref().is_some_and(|l| l.current_for(&control))
            {
                return Err(invalid());
            }
        }
        struct PoisonOnDrop {
            control: Arc<crate::connections::Connections>,
            armed: bool,
        }
        impl Drop for PoisonOnDrop {
            fn drop(&mut self) {
                if self.armed {
                    self.control.poison();
                }
            }
        }
        let mut guard = PoisonOnDrop {
            control: control.clone(),
            armed: true,
        };
        let generation = control.close_generation();
        drop(lease.take());
        control.drain().await;
        let mut g = self.inner.write();
        let sid = state.session_id;
        let ip = state.guest_ip;
        let next = control
            .handoff_publish(generation, || Self::publish(&mut g, state))
            .ok_or_else(invalid)?;
        let current = g
            .by_guest_ip
            .get(&ip)
            .filter(|s| s.session_id == sid)
            .cloned()
            .ok_or_else(invalid)?;
        *lease = Some(next);
        guard.armed = false;
        Ok(current)
    }

    pub async fn apply(&self, state: SessionState) -> Result<(), String> {
        if let Some(policy) = &state.managed_deny {
            policy.validate()?;
            if !state.tunnels.is_empty() {
                return Err("managed policy does not support tunnels".into());
            }
            if state.guest_ip.is_unspecified()
                || state.guest_ip.is_multicast()
                || state.session_id.as_uuid().is_nil()
                || state.sandbox_id.as_uuid().is_nil()
            {
                return Err("managed policy has no guest identity".into());
            }
        }
        let control = self
            .inner
            .write()
            .controls
            .entry(state.session_id)
            .or_default()
            .clone();
        let _apply = control.apply.lock().await;
        {
            let g = self.inner.read();
            if let Some(old) = g.managed_floor.get(&state.session_id) {
                let new = state
                    .managed_deny
                    .as_ref()
                    .ok_or("managed policy cannot be removed")?;
                if new.revision < old.revision
                    || !new.contains(old)
                    || (new.revision == old.revision && new != old)
                {
                    return Err("managed policy regressed".into());
                }
            }
        }
        if state.managed_deny.is_some() {
            control.close();
            control.drain().await;
        }
        if control.is_poisoned() {
            return Err("private network cleanup failed; replace proxy before replay".into());
        }
        let mut g = self.inner.write();
        if g.conflicts_with_private_guest(&state) {
            return Err("managed guest IP conflicts with another session".into());
        }
        Self::publish(&mut g, state);
        control.open();
        Ok(())
    }

    /// Compare even a CLOSED registration under the same lock as policy apply.
    /// Keep that lock through drain and removal so a late old operation cannot
    /// quarantine or unregister a replacement sandbox.
    pub async fn retire_managed(
        &self,
        session: SessionId,
        sandbox: engram_core::SandboxId,
        guest: Ipv4Addr,
    ) -> Result<(), String> {
        let control = self
            .inner
            .write()
            .controls
            .entry(session)
            .or_default()
            .clone();
        let _apply = control.apply.lock().await;
        let matches = |g: &RegistryInner| -> Result<(), String> {
            if let Some(ip) = g.by_session.get(&session) {
                if *ip != guest
                    || !g.by_guest_ip.get(ip).is_some_and(|state| {
                        state.session_id == session
                            && state.sandbox_id == sandbox
                            && state.managed_deny.is_some()
                    })
                {
                    return Err("private registration changed during retirement".into());
                }
            }
            Ok(())
        };
        matches(&self.inner.read())?;
        control.close();
        control.drain().await;
        if control.is_poisoned() {
            return Err("private network cleanup failed; replace proxy before replay".into());
        }
        let mut g = self.inner.write();
        matches(&g)?;
        if let Some(ip) = g.by_session.remove(&session) {
            g.by_guest_ip.remove(&ip);
        }
        Ok(())
    }

    pub async fn quarantine_and_drain(&self, session_id: SessionId) {
        let control = self
            .inner
            .write()
            .controls
            .entry(session_id)
            .or_default()
            .clone();
        let _apply = control.apply.lock().await;
        control.close();
        control.drain().await;
    }
    pub fn is_poisoned(&self, session_id: SessionId) -> bool {
        self.inner
            .read()
            .controls
            .get(&session_id)
            .is_some_and(|control| control.is_poisoned())
    }
    pub fn lookup_session(&self, session_id: SessionId) -> Option<Arc<SessionState>> {
        let g = self.inner.read();
        let ip = g.by_session.get(&session_id)?;
        g.controls
            .get(&session_id)?
            .is_open()
            .then(|| g.by_guest_ip.get(ip).cloned())
            .flatten()
    }
    pub fn quarantine(&self, session_id: SessionId) {
        self.inner
            .write()
            .controls
            .entry(session_id)
            .or_default()
            .close();
    }

    pub fn unregister(&self, session_id: SessionId) {
        let mut g = self.inner.write();
        if let Some(control) = g.controls.get(&session_id) {
            control.close();
        }
        if let Some(ip) = g.by_session.remove(&session_id) {
            g.by_guest_ip.remove(&ip);
        }
    }

    pub fn lookup(&self, guest_ip: Ipv4Addr) -> Option<Arc<SessionState>> {
        let g = self.inner.read();
        let state = g.by_guest_ip.get(&guest_ip)?;
        g.controls
            .get(&state.session_id)?
            .is_open()
            .then(|| state.clone())
    }

    pub fn live_count(&self) -> usize {
        self.inner.read().by_session.len()
    }

    /// Every registered session id. ADR 0121: the daemon's
    /// `SyncPolicies` handler prunes registrations absent from the
    /// host-agent's replayed set with this.
    pub fn session_ids(&self) -> Vec<SessionId> {
        self.inner.read().by_session.keys().copied().collect()
    }
}

impl SessionState {
    /// Decision for a given destination host: bypass, reject, or MITM —
    /// and, when MITM, which secrets to substitute + which injections
    /// apply. A host with any matching secret OR injection is MITM'd;
    /// otherwise the `network_allow` list decides bypass vs reject.
    ///
    /// ADR 0109: a Google credential-exchange host is refused here, before any
    /// TLS, so the refusal covers a **bypass** connection too. The
    /// request-level check inside the intercept path never saw one, so a broad
    /// `*.googleapis.com` network allow beside a narrow injection spliced STS
    /// straight through — the guest could trade its session token for a
    /// credential this proxy no longer bounds.
    pub fn decide(&self, hostname: &str) -> Decision<'_> {
        if self
            .managed_deny
            .as_ref()
            .is_some_and(|p| p.denies(hostname))
        {
            return Decision::Reject;
        }
        // A sibling app stays on the host. Only managed denies take precedence.
        if let Some(port) = crate::app_relay::own_app_port(&self.apps, hostname) {
            return Decision::OwnApp { port };
        }
        if crate::google_denylist::denies_host(hostname) {
            return Decision::Reject;
        }
        let secrets: Vec<&SecretEntry> = self
            .secrets
            .iter()
            .filter(|s| s.allow.matches(hostname))
            .collect();
        let injects: Vec<&InjectEntry> = self
            .injects
            .iter()
            .filter(|i| i.allow.matches(hostname))
            .collect();
        let observes: Vec<&ObserveEntry> = self
            .observes
            .iter()
            .filter(|o| o.allow.matches(hostname))
            .collect();
        if !secrets.is_empty() || !injects.is_empty() || !observes.is_empty() {
            return Decision::Intercept {
                foreign_placeholders: self.foreign_placeholders(hostname),
                secrets,
                injects,
                observes,
            };
        }
        if self.allow_all || self.network_allow.matches(hostname) {
            // A host that carries a credential-minting OPERATION rule cannot be
            // spliced: the rule reads the request line, which only an
            // intercepted connection produces. Interception with an empty
            // policy relays the connection as before and lets the rule run.
            if self.managed_deny.is_some() || crate::google_denylist::requires_inspection(hostname)
            {
                return Decision::Intercept {
                    secrets: Vec::new(),
                    injects: Vec::new(),
                    observes: Vec::new(),
                    foreign_placeholders: self.foreign_placeholders(hostname),
                };
            }
            Decision::Bypass
        } else {
            Decision::Reject
        }
    }

    /// All placeholders in this session, regardless of which secret
    /// they belong to. Used by the violation scanner: a placeholder
    /// destined for a non-allowed host is a footgun even if the
    /// connection itself is otherwise allowed.
    pub fn all_placeholders(&self) -> Vec<&str> {
        self.secrets
            .iter()
            .map(|s| s.placeholder.as_str())
            .collect()
    }

    /// Placeholders whose secret does NOT allow `hostname`. Seeing one of these
    /// in a request to that host is a leak attempt, and the intercept path
    /// closes the connection.
    ///
    /// This must be computed HERE, beside the narrowing that hides it: the
    /// intercept path receives only host-matching secrets, so the leak scan it
    /// used to run — "which of these secrets does this host disallow?" — asked
    /// a question whose answer is always "none". The detector, and the e2e
    /// fixture built on it, tested an empty set.
    fn foreign_placeholders(&self, hostname: &str) -> Vec<&str> {
        self.secrets
            .iter()
            .filter(|entry| !entry.allow.matches(hostname))
            .map(|entry| entry.placeholder.as_str())
            .filter(|placeholder| !placeholder.is_empty())
            .collect()
    }
}

#[derive(Debug)]
pub enum Decision<'a> {
    /// SNI not in `network_allow` and no secret/injection applies. Drop.
    Reject,
    /// ADR 0118: the SNI names one of THIS session's own apps. Terminate TLS
    /// with a minted leaf (the guest already trusts our CA) and splice the
    /// plaintext into the sibling's guest port — the call never leaves the
    /// host. Carries the guest port to dial.
    OwnApp { port: u16 },
    /// SNI in `network_allow`, nothing to substitute or inject. Splice through.
    Bypass,
    /// One or more secrets/injections/observations apply. MITM, then
    /// substitute placeholders (`secrets`), inject + gate (`injects`), and/or
    /// observe the response (`observes`, ADR 0056 Phase 4).
    Intercept {
        secrets: Vec<&'a SecretEntry>,
        injects: Vec<&'a InjectEntry>,
        observes: Vec<&'a ObserveEntry>,
        /// Placeholders this host may NOT receive — the leak scan's needles.
        foreign_placeholders: Vec<&'a str>,
    },
}

#[cfg(test)]
mod tests {
    // tests drive a live system; wall clock/OS entropy here is input, not a
    // decision source (ADR 0098 D1)
    #![allow(clippy::disallowed_methods)]

    use super::*;
    use std::str::FromStr;

    #[test]
    fn managed_denies_win_over_every_existing_rule() {
        let mut s = state();
        s.allow_all = true;
        s.apps.push(AppEndpoint {
            hostname: "api.openai.com".into(),
            port: 8080,
        });
        s.managed_deny = Some(
            engram_core::types::managed_deny::ManagedDenyPolicy::new(
                1,
                [
                    "api.openai.com",
                    "api.datadoghq.com",
                    "api.github.com",
                    "registry.npmjs.org",
                    "alias.example",
                ]
                .map(String::from),
            )
            .unwrap(),
        );
        for host in [
            "API.OPENAI.COM.",
            "api.datadoghq.com",
            "api.github.com",
            "registry.npmjs.org",
            "alias.example",
        ] {
            assert!(matches!(s.decide(host), Decision::Reject), "{host}");
        }
        assert!(matches!(
            s.decide("near.alias.example"),
            Decision::Intercept { .. }
        ));
    }

    #[tokio::test]
    async fn managed_apply_drains_old_arc_sockets_before_return() {
        use tokio::io::AsyncReadExt;
        let registry = Arc::new(Registry::new());
        let initial = state();
        let ip = initial.guest_ip;
        let mut next = initial.clone();
        registry.register(initial);
        let retained = registry.lookup(ip).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut peer = tokio::net::TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut socket, _) = listener.accept().await.unwrap();
        let (_, lease) = registry.enroll(ip).unwrap();
        let task = tokio::spawn(lease.run(async move {
            let mut b = [0];
            let _ = socket.read(&mut b).await;
        }));
        next.managed_deny = Some(
            engram_core::types::managed_deny::ManagedDenyPolicy::new(1, ["api.openai.com".into()])
                .unwrap(),
        );
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            registry.apply(next).await.unwrap();
            task.await.unwrap();
            assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
        })
        .await
        .expect("socket drain is bounded");
        assert!(matches!(
            retained.decide("api.openai.com"),
            Decision::Intercept { .. }
        ));
        assert!(matches!(
            registry.lookup(ip).unwrap().decide("api.openai.com"),
            Decision::Reject
        ));
    }

    #[tokio::test]
    async fn managed_drain_does_not_lock_other_sessions() {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let registry = Arc::new(Registry::new());
            let mut first = state();
            let mut second = state();
            second.guest_ip = "10.200.0.3".parse().unwrap();
            registry.register(first.clone());
            registry.register(second.clone());
            let (_, held) = registry.enroll(first.guest_ip).unwrap();
            first.managed_deny = Some(
                engram_core::types::managed_deny::ManagedDenyPolicy::new(1, ["mcp.example".into()])
                    .unwrap(),
            );
            second.managed_deny = first.managed_deny.clone();
            let first_ip = first.guest_ip;
            let other_ip = second.guest_ip;
            let worker = registry.clone();
            let applying = tokio::spawn(async move { worker.apply(first).await });
            while registry.lookup(first_ip).is_some() {
                tokio::task::yield_now().await;
            }
            registry.apply(second).await.unwrap();
            assert!(registry.lookup(other_ip).is_some());
            assert!(
                !applying.is_finished(),
                "first drain must still wait for its lease"
            );
            drop(held);
            applying.await.unwrap().unwrap();
        })
        .await
        .expect("per-session drain has no global wait");
    }

    fn closed_state() -> SessionState {
        let mut s = state();
        s.managed_deny = Some(
            engram_core::types::managed_deny::ManagedDenyPolicy::new(1, ["mcp.example".into()])
                .unwrap(),
        );
        s
    }

    #[tokio::test]
    async fn closed_handoff_drains_other_leases_and_reacquires_current_arc() {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let registry = Arc::new(Registry::new());
            let initial = closed_state();
            let ip = initial.guest_ip;
            registry.apply(initial.clone()).await.unwrap();
            let (old, owned) = registry.enroll(ip).unwrap();
            let (_, mut other) = registry.enroll(ip).unwrap();
            let task_registry = registry.clone();
            let task = tokio::spawn(async move {
                let mut lease = Some(owned);
                let mut next = initial;
                next.allow_all = true;
                let current = task_registry
                    .handoff_closed_private(&old, &mut lease, next)
                    .await
                    .unwrap();
                assert!(!Arc::ptr_eq(&old, &current));
                (current, lease.unwrap())
            });
            other.cancelled().await;
            assert!(registry.lookup(ip).is_none());
            assert!(!task.is_finished());
            drop(other);
            let (current, lease) = task.await.unwrap();
            assert!(current.allow_all);
            assert!(Arc::ptr_eq(&current, &registry.lookup(ip).unwrap()));
            assert!(lease.current_for(&registry.inner.read().controls[&current.session_id]));
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn closed_handoff_cancellation_poison_is_terminal() {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let registry = Arc::new(Registry::new());
            let initial = closed_state();
            registry.apply(initial.clone()).await.unwrap();
            let (old, owned) = registry.enroll(initial.guest_ip).unwrap();
            let (_, mut other) = registry.enroll(initial.guest_ip).unwrap();
            let worker = registry.clone();
            let candidate = initial.clone();
            let task = tokio::spawn(async move {
                worker
                    .handoff_closed_private(&old, &mut Some(owned), candidate)
                    .await
            });
            other.cancelled().await;
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
            drop(other);
            assert!(registry.is_poisoned(initial.session_id));
            assert!(registry.apply(initial.clone()).await.is_err());
            assert!(registry.lookup(initial.guest_ip).is_none());
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn closed_handoff_rejects_unrelated_close_and_stale_arc() {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let registry = Arc::new(Registry::new());
            let initial = closed_state();
            registry.apply(initial.clone()).await.unwrap();
            let (old, owned) = registry.enroll(initial.guest_ip).unwrap();
            let (_, mut other) = registry.enroll(initial.guest_ip).unwrap();
            let worker = registry.clone();
            let candidate = initial.clone();
            let task = tokio::spawn(async move {
                worker
                    .handoff_closed_private(&old, &mut Some(owned), candidate)
                    .await
            });
            other.cancelled().await;
            registry.inner.read().controls[&initial.session_id].close();
            drop(other);
            assert!(task.await.unwrap().is_err());
            assert!(registry.is_poisoned(initial.session_id));
            assert!(registry.lookup(initial.guest_ip).is_none());
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn ordinary_apply_after_closed_handoff_cancels_the_new_lease() {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let registry = Arc::new(Registry::new());
            let initial = closed_state();
            registry.apply(initial.clone()).await.unwrap();
            let (old, owned) = registry.enroll(initial.guest_ip).unwrap();
            let mut lease = Some(owned);
            let current = registry
                .handoff_closed_private(&old, &mut lease, initial.clone())
                .await
                .unwrap();
            let worker = registry.clone();
            let apply = tokio::spawn(async move { worker.apply(initial).await });
            lease.as_mut().unwrap().cancelled().await;
            assert!(!apply.is_finished());
            assert!(registry.lookup(current.guest_ip).is_none());
            drop(lease);
            apply.await.unwrap().unwrap();
            assert!(!Arc::ptr_eq(
                &current,
                &registry.lookup(current.guest_ip).unwrap()
            ));
        })
        .await
        .unwrap();
    }

    fn state() -> SessionState {
        SessionState {
            managed_deny: None,
            session_id: SessionId::new(),
            sandbox_id: engram_core::SandboxId::new(),
            guest_ip: Ipv4Addr::from_str("10.200.0.2").unwrap(),
            allow_all: false,
            network_allow: HostList::from_manifest(
                &["api.github.com".into(), "registry.npmjs.org".into()],
                &[],
            )
            .unwrap(),
            secrets: vec![SecretEntry {
                placeholder: "engram_ph_xxx_yyy".into(),
                real_value: "sk-real".into(),
                allow: HostList::from_manifest(&["api.openai.com".into()], &[]).unwrap(),
            }],
            injects: vec![InjectEntry {
                header_name: "DD-API-KEY".into(),
                header_template: "{}".into(),
                allow: HostList::from_manifest(&["api.datadoghq.com".into()], &[]).unwrap(),
                policy: RequestPolicy {
                    methods: vec!["GET".into()],
                    path_globs: vec!["/api/v2/logs*".into()],
                    graphql: None,
                },
                mint_source: None,
                purpose: Default::default(),
                cred: RefreshableCred::new("dd-secret".into(), None),
            }],
            observes: vec![ObserveEntry {
                allow: HostList::from_manifest(&["api.github.com".into()], &[]).unwrap(),
                policy: RequestPolicy {
                    methods: vec!["POST".into()],
                    path_globs: vec!["/repos/*/issues".into()],
                    graphql: None,
                },
                provider: "github".into(),
                asset_kind: "issue".into(),
                surface: "asset".into(),
                success: SuccessRule::StatusClass2xx,
                data: vec![("number".into(), "$.resp.number".into())],
                fetchable: Some("$.resp.html_url".into()),
                url_fallback: None,
            }],
            guest_services: Vec::new(),
            tunnels: Vec::new(),
            apps: Vec::new(),
        }
    }

    #[test]
    fn decision_intercept_when_secret_allows() {
        assert!(matches!(
            state().decide("api.openai.com"),
            Decision::Intercept { .. }
        ));
    }

    #[test]
    fn decision_intercept_when_inject_allows() {
        // ADR 0056: an inject host MITMs even though it's not a secret host
        // and not in network_allow — the request-policy gating happens at
        // intercept time, not here.
        match state().decide("api.datadoghq.com") {
            Decision::Intercept {
                secrets,
                injects,
                observes,
                ..
            } => {
                assert!(secrets.is_empty());
                assert_eq!(injects.len(), 1);
                assert_eq!(injects[0].header_name, "DD-API-KEY");
                assert!(observes.is_empty());
            }
            other => panic!("expected Intercept, got {other:?}"),
        }
    }

    #[test]
    fn decision_intercept_when_observe_allows() {
        // ADR 0056 Phase 4: an observe-only host MITMs (to read the response)
        // even though it carries no secret/inject — it IS in network_allow but
        // the observe spec forces Intercept over Bypass.
        match state().decide("api.github.com") {
            Decision::Intercept {
                secrets,
                injects,
                observes,
                ..
            } => {
                assert!(secrets.is_empty());
                assert!(injects.is_empty());
                assert_eq!(observes.len(), 1);
                assert_eq!(observes[0].asset_kind, "issue");
            }
            other => panic!("expected Intercept, got {other:?}"),
        }
    }

    #[test]
    fn decision_bypass_when_only_network_allows() {
        // registry.npmjs.org is in network_allow with no secret/inject/observe.
        assert!(matches!(
            state().decide("registry.npmjs.org"),
            Decision::Bypass
        ));
    }

    #[test]
    fn decision_reject_when_neither_matches() {
        assert!(matches!(state().decide("api.evil.com"), Decision::Reject));
    }

    #[test]
    fn a_credential_exchange_host_is_refused_even_when_the_network_allows_it() {
        // ADR 0109 S5: a broad Google allow beside a narrow injection used to
        // splice STS through, because the request-level denylist only ran on
        // intercepted connections. Admission now refuses the host outright.
        let mut s = state();
        s.network_allow = HostList::from_manifest(&["*.googleapis.com".into()], &[]).unwrap();
        for host in [
            "sts.googleapis.com",
            "sts.mtls.googleapis.com",
            "oauth2.googleapis.com",
            "iamcredentials.googleapis.com",
        ] {
            assert!(
                matches!(s.decide(host), Decision::Reject),
                "{host} must be refused",
            );
        }
    }

    #[test]
    fn allow_all_does_not_reopen_a_credential_exchange_host() {
        let mut s = state();
        s.allow_all = true;
        assert!(matches!(s.decide("sts.googleapis.com"), Decision::Reject));
    }

    #[test]
    fn an_operation_gated_host_is_inspected_rather_than_spliced() {
        // The credential-minting rules for these hosts read the request line,
        // which only an intercepted connection produces.
        let mut s = state();
        s.network_allow = HostList::from_manifest(&["*.googleapis.com".into()], &[]).unwrap();
        match s.decide("iam.googleapis.com") {
            Decision::Intercept {
                secrets,
                injects,
                observes,
                ..
            } => {
                assert!(secrets.is_empty());
                assert!(injects.is_empty());
                assert!(observes.is_empty());
            }
            other => panic!("expected Intercept, got {other:?}"),
        }
        // A host with no operation rule keeps the cheaper splice.
        assert!(matches!(
            s.decide("storage.googleapis.com"),
            Decision::Bypass
        ));
    }

    #[test]
    fn registry_lookup_round_trip() {
        let r = Registry::new();
        let s = state();
        let ip = s.guest_ip;
        let sid = s.session_id;
        r.register(s);
        assert_eq!(r.live_count(), 1);
        assert!(r.lookup(ip).is_some());
        r.unregister(sid);
        assert_eq!(r.live_count(), 0);
        assert!(r.lookup(ip).is_none());
    }

    #[test]
    fn reused_guest_ip_keeps_the_new_sessions_policy() {
        let registry = Registry::new();
        let old = state();
        let old_id = old.session_id;
        let new = state();
        let new_id = new.session_id;
        let ip = new.guest_ip;
        registry.register(old);
        registry.register(new);
        registry.unregister(old_id);
        assert_eq!(registry.lookup(ip).unwrap().session_id, new_id);
        assert_eq!(registry.session_ids(), vec![new_id]);
        assert_eq!(registry.live_count(), 1);
        registry.unregister(new_id);
        assert!(registry.lookup(ip).is_none());
        assert_eq!(registry.live_count(), 0);
    }

    #[tokio::test]
    async fn private_guest_ip_cannot_displace_or_be_displaced_by_another_session() {
        let registry = Registry::new();
        let managed = closed_state();
        let ordinary = state();
        let ip = managed.guest_ip;
        assert_eq!(ip, ordinary.guest_ip);
        registry.register(ordinary.clone());
        assert!(registry.apply(managed.clone()).await.is_err());
        assert_eq!(registry.lookup(ip).unwrap().session_id, ordinary.session_id);

        registry.unregister(ordinary.session_id);
        registry.apply(managed.clone()).await.unwrap();
        registry.register(ordinary.clone());
        assert!(registry.apply(ordinary.clone()).await.is_err());
        assert!(registry.apply(closed_state()).await.is_err());
        assert_eq!(registry.lookup(ip).unwrap().session_id, managed.session_id);
        registry.quarantine(managed.session_id);
        assert!(registry.apply(ordinary.clone()).await.is_err());
        assert!(registry.lookup(ip).is_none());
        assert_eq!(registry.managed_sessions(), vec![managed.session_id]);

        registry
            .retire_managed(managed.session_id, managed.sandbox_id, ip)
            .await
            .unwrap();
        registry.apply(ordinary.clone()).await.unwrap();
        assert_eq!(registry.lookup(ip).unwrap().session_id, ordinary.session_id);
    }

    #[test]
    fn displaced_session_can_register_at_a_new_ip() {
        let registry = Registry::new();
        let mut moved = state();
        let original_ip = moved.guest_ip;
        let replacement = state();
        let replacement_id = replacement.session_id;
        registry.register(moved.clone());
        registry.register(replacement);
        moved.guest_ip = Ipv4Addr::new(10, 200, 0, 6);
        let moved_ip = moved.guest_ip;
        let moved_id = moved.session_id;
        registry.register(moved);
        assert_eq!(
            registry.lookup(original_ip).unwrap().session_id,
            replacement_id
        );
        assert_eq!(registry.lookup(moved_ip).unwrap().session_id, moved_id);
        assert_eq!(registry.live_count(), 2);
    }

    #[test]
    fn unregister_unknown_session_is_noop() {
        let r = Registry::new();
        r.unregister(SessionId::new());
    }

    #[test]
    fn placeholders_returns_each_secret() {
        let mut s = state();
        s.secrets.push(SecretEntry {
            placeholder: "engram_ph_aaa_bbb".into(),
            real_value: "sk-other".into(),
            allow: HostList::from_manifest(&["api.anthropic.com".into()], &[]).unwrap(),
        });
        let p = s.all_placeholders();
        assert_eq!(p.len(), 2);
        assert!(p.contains(&"engram_ph_xxx_yyy"));
        assert!(p.contains(&"engram_ph_aaa_bbb"));
    }

    struct StubRefresher {
        calls: std::sync::atomic::AtomicUsize,
        result: Option<RefreshedInject>,
        purposes: parking_lot::Mutex<Vec<CredentialPurpose>>,
    }

    #[async_trait]
    impl InjectRefresher for StubRefresher {
        async fn refresh(
            &self,
            _s: SessionId,
            _source: &CredentialMintSource,
            purpose: CredentialPurpose,
        ) -> Option<RefreshedInject> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.purposes.lock().push(purpose);
            self.result.clone()
        }
    }

    #[test]
    fn debug_output_never_shows_a_secret() {
        let s = state();
        let entry = mint_entry("minted-secret", Some(Utc::now()));
        let refreshed = RefreshedInject {
            secret: "refreshed-secret".into(),
            expires_at: Utc::now(),
        };
        let decision = s.decide("api.datadoghq.com");
        assert!(matches!(decision, Decision::Intercept { .. }));
        let shown = format!(
            "{s:?} {entry:?} {:?} {refreshed:?} {decision:?} {:?}",
            entry.cred, s.secrets[0]
        );
        for secret in ["sk-real", "dd-secret", "minted-secret", "refreshed-secret"] {
            assert!(!shown.contains(secret), "{secret} in {shown}");
        }
        assert!(shown.contains("<redacted>"));
    }

    fn mint_entry(secret: &str, expires_at: Option<DateTime<Utc>>) -> InjectEntry {
        InjectEntry {
            header_name: "Authorization".into(),
            header_template: "Bearer {}".into(),
            allow: HostList::from_manifest(&["api.github.com".into()], &[]).unwrap(),
            policy: RequestPolicy::default(),
            mint_source: Some(CredentialMintSource::Connection {
                connection_id: "github-default".into(),
                provider: "github".into(),
            }),
            purpose: Default::default(),
            cred: RefreshableCred::new(secret.into(), expires_at),
        }
    }

    #[tokio::test]
    async fn static_entry_never_refreshes() {
        // No mint source means a static secret, so refresh is a no-op.
        let e = InjectEntry {
            mint_source: None,
            ..mint_entry("static", None)
        };
        let r = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: Some(RefreshedInject {
                secret: "fresh".into(),
                expires_at: Utc::now() + Duration::hours(1),
            }),
        };
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(r.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(e.secret(), "static");
    }

    /// Two sessions inject different values for the same host name. Each
    /// guest IP resolves to its own session, so each gets its own value.
    #[test]
    fn two_sessions_get_their_own_value_for_the_same_host() {
        let session = |ip: &str, value: &str| SessionState {
            session_id: SessionId::new(),
            guest_ip: Ipv4Addr::from_str(ip).unwrap(),
            network_allow: HostList::from_manifest(&["git.example.test".into()], &[]).unwrap(),
            secrets: Vec::new(),
            injects: vec![InjectEntry {
                header_name: "Authorization".into(),
                header_template: "{}".into(),
                allow: HostList::from_manifest(&["git.example.test".into()], &[]).unwrap(),
                policy: RequestPolicy::default(),
                mint_source: None,
                cred: RefreshableCred::new(value.into(), None),
                purpose: Default::default(),
            }],
            observes: Vec::new(),
            ..state()
        };
        let registry = Registry::new();
        registry.register(session("10.200.0.2", "Bearer t1"));
        registry.register(session("10.200.0.6", "Bearer t2"));
        let value_for = |ip: &str| {
            let state = registry.lookup(Ipv4Addr::from_str(ip).unwrap()).unwrap();
            let Decision::Intercept { injects, .. } = state.decide("git.example.test") else {
                panic!("an inject host is intercepted");
            };
            crate::inject::rendered_headers(&injects).unwrap()
        };
        assert_eq!(
            value_for("10.200.0.2"),
            vec![("Authorization".to_string(), "Bearer t1".to_string())]
        );
        assert_eq!(
            value_for("10.200.0.6"),
            vec![("Authorization".to_string(), "Bearer t2".to_string())]
        );
    }

    #[tokio::test]
    async fn fresh_minted_entry_is_not_refreshed() {
        // Expiry comfortably beyond the 5-min window → no re-mint.
        let e = mint_entry("current", Some(Utc::now() + Duration::hours(1)));
        let r = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: None,
        };
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(r.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(e.secret(), "current");
    }

    #[tokio::test]
    async fn stale_on_transient_some_reply_still_arms_the_backoff() {
        // The coordinator's connector-OAuth resolve returns Some(STALE token)
        // on a transient provider failure. That must arm the backoff exactly
        // like a None reply, or every guest request repeats the coordinator
        // round-trip for the whole outage window.
        let e = InjectEntry {
            mint_source: Some(CredentialMintSource::OauthConnector {
                connection_id: "linear-default".into(),
                provider: "linear".into(),
            }),
            ..mint_entry("stale-token", Some(Utc::now() - Duration::minutes(1)))
        };
        let r = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            // "Refreshed" value is the same stale token with its old expiry —
            // still inside the re-mint window.
            result: Some(RefreshedInject {
                secret: "stale-token".into(),
                expires_at: Utc::now() - Duration::minutes(1),
            }),
        };
        e.refresh_if_stale(SessionId::new(), &r).await;
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(
            r.calls.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "second request is suppressed by the backoff"
        );
        assert!(e.cred.failure_backoff_until.read().is_some());

        // Once the provider recovers, a genuinely fresh reply clears it.
        *e.cred.failure_backoff_until.write() = Some(Utc::now() - Duration::seconds(1));
        let ok = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: Some(RefreshedInject {
                secret: "fresh-token".into(),
                expires_at: Utc::now() + Duration::hours(24),
            }),
        };
        e.refresh_if_stale(SessionId::new(), &ok).await;
        assert_eq!(e.secret(), "fresh-token");
        assert!(e.cred.failure_backoff_until.read().is_none());
    }

    #[tokio::test]
    async fn failed_refresh_backs_off_then_retries_after_lapse() {
        let e = mint_entry("stale", Some(Utc::now() + Duration::minutes(1)));
        let r = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: None,
        };
        // First attempt fails and arms the backoff; the immediate second
        // attempt is suppressed — a dead credential doesn't turn every guest
        // request into a coordinator round-trip.
        e.refresh_if_stale(SessionId::new(), &r).await;
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(r.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(e.cred.failure_backoff_until.read().is_some());

        // Once the backoff lapses, the next request retries; a success clears
        // the backoff state.
        *e.cred.failure_backoff_until.write() = Some(Utc::now() - Duration::seconds(1));
        let ok = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: Some(RefreshedInject {
                secret: "recovered".into(),
                expires_at: Utc::now() + Duration::hours(1),
            }),
        };
        e.refresh_if_stale(SessionId::new(), &ok).await;
        assert_eq!(ok.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(e.secret(), "recovered");
        assert!(e.cred.failure_backoff_until.read().is_none());
    }

    #[tokio::test]
    async fn oauth_connector_entry_refreshes_near_expiry_with_the_raw_token() {
        // ADR 0106 addendum: an OauthConnector entry rides the same refresh
        // rail; the refreshed value is the RAW token and the entry's own
        // template re-renders around it.
        let e = InjectEntry {
            mint_source: Some(CredentialMintSource::OauthConnector {
                connection_id: "linear-default".into(),
                provider: "linear".into(),
            }),
            ..mint_entry("stale-token", Some(Utc::now() + Duration::minutes(1)))
        };
        let r = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: Some(RefreshedInject {
                secret: "fresh-token".into(),
                expires_at: Utc::now() + Duration::hours(24),
            }),
        };
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(r.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(e.secret(), "fresh-token");
        assert_eq!(e.rendered_value(), "Bearer fresh-token");
        assert_eq!(*r.purposes.lock(), vec![CredentialPurpose::api()]);
    }

    /// A failed refresh keeps a token that has not expired; past a hard expiry
    /// (an installation token) the entry is unavailable and the proxy refuses
    /// its requests.
    #[tokio::test]
    async fn an_expired_token_is_unavailable_after_a_failed_refresh() {
        let failing = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: None,
        };
        let near = mint_entry("still-valid", Some(Utc::now() + Duration::minutes(1)));
        near.refresh_if_stale(SessionId::new(), &failing).await;
        assert!(!near.credential_unavailable());
        let expired = mint_entry("expired", Some(Utc::now() - Duration::seconds(1)));
        expired.refresh_if_stale(SessionId::new(), &failing).await;
        assert!(expired.credential_unavailable());
        assert_eq!(failing.calls.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert!(!format!("{:?}", expired.cred).contains("expired\""));
    }

    fn git_inject(secret: &str) -> InjectEntry {
        let expires_at = if secret.is_empty() {
            Utc::now()
        } else {
            Utc::now() + Duration::hours(1)
        };
        InjectEntry {
            header_template: "Basic {basic:x-access-token}".into(),
            purpose: CredentialPurpose::git(),
            ..mint_entry(secret, Some(expires_at))
        }
    }

    #[tokio::test]
    async fn apply_reuses_the_git_credential_for_an_unchanged_vm_and_policy() {
        for managed_deny in [None, closed_state().managed_deny] {
            let registry = Registry::new();
            let initial = SessionState {
                managed_deny,
                injects: vec![git_inject("minted")],
                ..state()
            };
            let ip = initial.guest_ip;
            let replacement = SessionState {
                injects: vec![git_inject("")],
                ..initial.clone()
            };
            registry.apply(initial).await.unwrap();
            let old = registry.lookup(ip).unwrap();
            registry.apply(replacement).await.unwrap();
            let current = registry.lookup(ip).unwrap();
            assert!(!Arc::ptr_eq(&old, &current));
            assert!(Arc::ptr_eq(&old.injects[0].cred, &current.injects[0].cred));
            assert_eq!(current.injects[0].secret(), "minted");
        }
    }

    #[tokio::test]
    async fn apply_does_not_share_a_git_credential_across_sessions_or_guest_addresses() {
        for change_session in [true, false] {
            let registry = Registry::new();
            let initial = SessionState {
                injects: vec![git_inject("minted")],
                ..state()
            };
            let mut next = SessionState {
                injects: vec![git_inject("")],
                ..initial.clone()
            };
            if change_session {
                next.session_id = SessionId::new();
            } else {
                next.guest_ip = Ipv4Addr::new(10, 200, 0, 6);
            }
            let ip = next.guest_ip;
            registry.apply(initial).await.unwrap();
            registry.apply(next).await.unwrap();
            assert!(registry.lookup(ip).unwrap().injects[0].secret().is_empty());
        }
    }

    #[tokio::test]
    async fn managed_policy_changes_drop_the_old_git_credential() {
        let registry = Registry::new();
        let ordinary = SessionState {
            injects: vec![git_inject("ordinary")],
            ..state()
        };
        let ip = ordinary.guest_ip;
        registry.apply(ordinary.clone()).await.unwrap();
        let mut managed = SessionState {
            managed_deny: closed_state().managed_deny,
            injects: vec![git_inject("")],
            ..ordinary.clone()
        };
        registry.apply(managed.clone()).await.unwrap();
        assert!(registry.lookup(ip).unwrap().injects[0].secret().is_empty());

        managed.injects = vec![git_inject("managed")];
        registry.apply(managed.clone()).await.unwrap();
        managed.managed_deny = Some(
            engram_core::types::managed_deny::ManagedDenyPolicy::new(
                2,
                ["mcp.example".into(), "api.github.com".into()],
            )
            .unwrap(),
        );
        managed.injects = vec![git_inject("")];
        registry.apply(managed).await.unwrap();
        registry.register(ordinary.clone());
        assert!(registry.apply(ordinary).await.is_err());
        let current = registry.lookup(ip).unwrap();
        assert!(current.injects[0].secret().is_empty());
        assert!(matches!(current.decide("api.github.com"), Decision::Reject));
    }

    /// A policy registered again for the same VM keeps the git host entry's
    /// minted token, so the next request makes no refresh call. A changed
    /// source, or another sandbox (a resume or a teleport), starts empty; an
    /// API entry that arrives with its own credential keeps that one.
    #[tokio::test]
    async fn a_re_registered_policy_keeps_a_minted_git_credential() {
        let git_entry = |source: CredentialMintSource| InjectEntry {
            header_template: "Basic {basic:x-access-token}".into(),
            purpose: CredentialPurpose::git(),
            mint_source: Some(source),
            ..mint_entry("", Some(Utc::now()))
        };
        let github = CredentialMintSource::Connection {
            connection_id: "github-default".into(),
            provider: "github".into(),
        };
        let api = mint_entry("api-token-1", Some(Utc::now() + Duration::hours(1)));
        let first = SessionState {
            injects: vec![git_entry(github.clone()), api],
            ..state()
        };
        let (session_id, sandbox_id, guest_ip) =
            (first.session_id, first.sandbox_id, first.guest_ip);
        let registry = Registry::new();
        registry.register(first);
        // The first request mints the git token.
        let minted = RefreshedInject {
            secret: "ghs_minted".into(),
            expires_at: Utc::now() + Duration::hours(1),
        };
        let refresher = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: Some(minted),
        };
        let registered = registry.lookup(guest_ip).unwrap();
        registered.injects[0]
            .refresh_if_stale(session_id, &refresher)
            .await;
        assert_eq!(registered.injects[0].secret(), "ghs_minted");

        let again = |injects: Vec<InjectEntry>, sandbox_id| SessionState {
            session_id,
            sandbox_id,
            guest_ip,
            injects,
            ..state()
        };
        let api = mint_entry("api-token-2", Some(Utc::now() + Duration::hours(1)));
        registry.register(again(vec![git_entry(github.clone()), api], sandbox_id));
        let registered = registry.lookup(guest_ip).unwrap();
        assert_eq!(registered.injects[0].secret(), "ghs_minted");
        assert_eq!(registered.injects[1].secret(), "api-token-2");
        registered.injects[0]
            .refresh_if_stale(session_id, &refresher)
            .await;
        assert_eq!(refresher.calls.load(std::sync::atomic::Ordering::SeqCst), 1);

        let federated = CredentialMintSource::Federated {
            connection_id: "github-default".into(),
            provider: "github".into(),
        };
        registry.register(again(vec![git_entry(federated)], sandbox_id));
        assert!(registry.lookup(guest_ip).unwrap().injects[0]
            .secret()
            .is_empty());

        registry.register(again(vec![git_entry(github.clone())], sandbox_id));
        assert!(registry.lookup(guest_ip).unwrap().injects[0]
            .secret()
            .is_empty());
        registry.lookup(guest_ip).unwrap().injects[0]
            .refresh_if_stale(session_id, &refresher)
            .await;
        registry.register(again(
            vec![git_entry(github)],
            engram_core::SandboxId::new(),
        ));
        assert!(registry.lookup(guest_ip).unwrap().injects[0]
            .secret()
            .is_empty());
    }

    /// A user token's `expires_at` can be only the time to resolve it again
    /// (a personal access token never expires). After a failed re-check the
    /// entry keeps sending the token it has.
    #[tokio::test]
    async fn a_user_token_stays_in_use_after_a_failed_recheck() {
        let failing = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: None,
        };
        for source in [
            CredentialMintSource::OauthUser {
                user_id: "u1".into(),
                connection_id: "github-default".into(),
                provider: "github".into(),
            },
            CredentialMintSource::OauthConnector {
                connection_id: "github-default".into(),
                provider: "github".into(),
            },
        ] {
            let e = InjectEntry {
                mint_source: Some(source),
                ..mint_entry("ghp_user", Some(Utc::now() - Duration::seconds(1)))
            };
            e.refresh_if_stale(SessionId::new(), &failing).await;
            assert!(!e.credential_unavailable());
            assert_eq!(e.secret(), "ghp_user");
            // With no token at all, it is still unavailable.
            let empty = InjectEntry {
                cred: RefreshableCred::new(String::new(), Some(Utc::now())),
                ..e
            };
            assert!(empty.credential_unavailable());
        }
    }

    /// A git host entry holds the raw token and asks for the raw token again,
    /// so the Basic form survives a refresh.
    #[tokio::test]
    async fn git_entry_refreshes_with_the_git_purpose() {
        let e = InjectEntry {
            header_template: "Basic {basic:x-access-token}".into(),
            purpose: CredentialPurpose::git(),
            ..mint_entry("", Some(Utc::now() - Duration::minutes(1)))
        };
        assert!(e.credential_unavailable());
        let r = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: Some(RefreshedInject {
                secret: "ghs_fresh".into(),
                expires_at: Utc::now() + Duration::hours(1),
            }),
        };
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(*r.purposes.lock(), vec![CredentialPurpose::git()]);
        assert!(!e.credential_unavailable());
        assert_eq!(
            e.secret_forms(),
            engram_core::types::header_template::secret_forms(
                "Basic {basic:x-access-token}",
                "ghs_fresh",
                &CredentialPurpose::git()
            )
        );
    }

    #[tokio::test]
    async fn connection_entry_keeps_a_fresh_launch_time_credential() {
        let e = InjectEntry {
            mint_source: Some(CredentialMintSource::Connection {
                connection_id: "connection-1".into(),
                provider: "gcp".into(),
            }),
            ..mint_entry("current", Some(Utc::now() + Duration::hours(1)))
        };
        let r = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: Some(RefreshedInject {
                secret: "revalidated".into(),
                expires_at: Utc::now() + Duration::hours(1),
            }),
        };
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(r.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(e.secret(), "current");
    }

    #[tokio::test]
    async fn connection_entry_uses_stale_credential_when_refresh_fails() {
        let e = InjectEntry {
            mint_source: Some(CredentialMintSource::Connection {
                connection_id: "connection-1".into(),
                provider: "gcp".into(),
            }),
            ..mint_entry(
                "still-valid-but-disabled",
                Some(Utc::now() + Duration::minutes(1)),
            )
        };
        let r = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: None,
        };
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(r.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(e.secret(), "still-valid-but-disabled");
    }

    #[tokio::test]
    async fn near_expiry_minted_entry_refreshes() {
        // Inside the 5-min window → re-mint and adopt the fresh secret.
        let e = mint_entry("stale", Some(Utc::now() + Duration::minutes(2)));
        let r = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: Some(RefreshedInject {
                secret: "fresh".into(),
                expires_at: Utc::now() + Duration::hours(1),
            }),
        };
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(r.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(e.secret(), "fresh");
        // Now fresh — a second call is a no-op.
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(r.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn refresh_failure_keeps_stale_secret() {
        // A failed re-mint must NOT drop the credential — a stale token 401s
        // (recoverable) but the request still goes out.
        let e = mint_entry("stale", Some(Utc::now() + Duration::minutes(1)));
        let r = StubRefresher {
            calls: Default::default(),
            purposes: Default::default(),
            result: None,
        };
        e.refresh_if_stale(SessionId::new(), &r).await;
        assert_eq!(r.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(e.secret(), "stale");
    }

    #[test]
    fn path_globs_reject_ambiguous_paths() {
        for pattern in [
            "/allowed/*",
            "segment:/allowed/*/forbidden",
            "segment-path:/allowed/*/forbidden",
        ] {
            let policy = RequestPolicy {
                path_globs: vec![pattern.into()],
                ..RequestPolicy::default()
            };
            assert!(policy.path_matches("/allowed/item/forbidden"));
            for path in [
                "/allowed/../forbidden",
                "/allowed/./forbidden",
                "/allowed/%2e%2e/forbidden",
                "/allowed/%2E./forbidden",
                "/allowed/..;/forbidden",
                "/allowed/%2e%2e;x=1/forbidden",
                "/allowed/%2f../forbidden",
                "/allowed/x%2F..%2Fforbidden",
                "/allowed/%5c../forbidden",
                "/allowed/%5C../forbidden",
                "/allowed/\\../forbidden",
                "/allowed//forbidden",
                "/allowed/%252e%252e/forbidden",
                "/allowed/%/forbidden",
                "/allowed/%2/forbidden",
                "/allowed/%zz/forbidden",
                "/allowed/%00/forbidden",
                "/allowed/%7f/forbidden",
                "/allowed/a b/forbidden",
                "/allowed/../forbidden?alt=json",
                "//allowed/item/forbidden",
                "/allowed/item/forbidden#fragment",
                "allowed/item/forbidden",
            ] {
                assert!(!policy.path_matches(path), "{pattern}: {path}");
            }
        }
    }

    #[test]
    fn path_globs_accept_encoded_slashes_and_ordinary_escapes() {
        let policy = RequestPolicy {
            path_globs: vec!["/allowed*".into()],
            ..RequestPolicy::default()
        };
        for path in [
            "/allowed/",
            "/allowed/file.json",
            "/allowed/...",
            "/allowed/a%20b",
            "/allowed/%E2%82%AC",
            "/allowed/group%2Fproject/merge_requests",
            "/allowed/lib%2Fclass%2Erb",
            "/allowed/@scope%2fpackage",
            "/allowed/item?next=../%2f//%5c",
        ] {
            assert!(policy.path_matches(path), "{path}");
        }
    }

    #[test]
    fn empty_path_globs_match_every_path() {
        for path in ["/", "*", "/a//b", "/a/../b", "/a/%252e"] {
            assert!(RequestPolicy::default().path_matches(path), "{path}");
        }
    }

    #[test]
    fn glob_match_semantics() {
        // No metacharacter → exact, whole-string match (the granularity fix:
        // `/repos/*/pulls` must NOT leak into `/repos/o/r/git/refs`).
        assert!(glob_match("/repos/o/r/pulls", "/repos/o/r/pulls"));
        assert!(!glob_match("/repos/o/r/pulls", "/repos/o/r/pulls/1"));
        assert!(!glob_match("/repos/o/r/pulls", "/repos/o/r"));

        // `*` swallows any run of chars, including `/`.
        assert!(glob_match("/repos/*/pulls", "/repos/octo/repo/pulls"));
        assert!(glob_match("/repos/*/pulls", "/repos/a/b/c/pulls")); // owner segment can contain slashes
        assert!(!glob_match("/repos/*/pulls", "/repos/octo/repo/git/refs"));

        // Trailing `*` matches the empty remainder AND query strings / sub-paths.
        assert!(glob_match("/api/v2/logs*", "/api/v2/logs"));
        assert!(glob_match("/api/v2/logs*", "/api/v2/logs/events?query=x"));
        assert!(glob_match(
            "/repos/*/issues*",
            "/repos/o/r/issues?state=open"
        ));
        assert!(glob_match("/repos/*/issues*", "/repos/o/r/issues/42")); // issue comments etc.

        // Multiple `*` and leading `*`.
        assert!(glob_match(
            "/repos/*/contents/*",
            "/repos/o/r/contents/path/to/file"
        ));
        assert!(!glob_match("/repos/*/contents/*", "/repos/o/r/contents")); // needs the trailing segment
        assert!(glob_match("*", "/anything/at/all"));
        assert!(glob_match("*", ""));

        // A bare `*` mid-pattern that must backtrack to a later literal.
        assert!(glob_match("/a/*/b", "/a/x/y/b"));
        assert!(!glob_match("/a/*/b", "/a/x/y/c"));

        // Google resource patterns use segment globs. A resource wildcard must
        // not authorize a nested action or subresource.
        assert!(segment_glob_match(
            "/compute/v1/projects/*/zones/*/instances/*",
            "/compute/v1/projects/prod/zones/us-central1-a/instances/vm-1"
        ));
        assert!(!segment_glob_match(
            "/compute/v1/projects/*/zones/*/instances/*",
            "/compute/v1/projects/prod/zones/us-central1-a/instances/vm-1/start"
        ));

        let google = RequestPolicy {
            path_globs: vec!["segment-path:/v3/projects/*/metricDescriptors".into()],
            ..RequestPolicy::default()
        };
        assert!(google
            .path_matches("/v3/projects/example-project/metricDescriptors?alt=json&pageSize=1"));
        assert!(
            !google.path_matches("/v3/projects/example-project/metricDescriptors/delete?alt=json")
        );

        // The GitHub repository-root operation: the repository, never a path below it.
        let repository = RequestPolicy {
            path_globs: vec!["segment-path:/repos/*/*".into()],
            ..RequestPolicy::default()
        };
        assert!(repository.path_matches("/repos/acme/app"));
        assert!(repository.path_matches("/repos/acme/app?per_page=1"));
        assert!(!repository.path_matches("/repos/acme/app/dependabot/alerts"));
        assert!(!repository.path_matches("/repos/acme/app/actions/secrets"));
    }
}
