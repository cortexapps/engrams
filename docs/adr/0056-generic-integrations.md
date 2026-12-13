# ADR 0056: Generic third-party integrations — the interceptor is the universal gate + asset observer; credentials are an orthogonal axis

Status: 2026-06-22 — **Accepted.** Implemented across the phase chain below
(PRs #368–#380): the interceptor gates + injects + observes for any provider
from connector config; capabilities bind profile→session; the orchestrator
compiles them into a per-session policy; GitHub minting is capability-scoped;
and `GitForge` is retired into the slim `Integration` trait. Remaining work is
operational, not design: a one-time GitHub-App permission re-consent + declaring
`github:` capabilities on the default/dogfood profiles (both in
`engrams-internal`) to make scoped credentials live in prod; the empty-caps
fallback preserves today's behavior until then. The `ForgeOp`→`IntegrationOp`
wire rename, the `api/forge.rs`→`integrations.rs` file rename, and retiring
`GitConfig`/`[git]` are deferred cosmetic/orthogonal cleanups (no behavior gain).

Revised 2026-06-21: **reframed around the interceptor as the universal choke
point.** The egress proxy (ADR 0006) gates every outbound request *and* observes
responses to emit assets — for *all* providers. "Credential source" (mint a scoped
token the guest wields, vs. inject a static key at the proxy — the old "Plane A /
Plane B") is now an **orthogonal axis** that only answers *how a request is
authenticated*, not what is allowed or what surfaces. Surfaced assets become a
**declarative property of an API endpoint** in connector config, observed from the
real response bytes at the proxy — so a side effect on a marked endpoint **cannot
occur without emitting an event**. A server-mediated action seam survives only as
a **hybrid exception** for the rare cases needing pre-effect mediation.

Revised 2026-06-22: detailed the connector config (§3) — **option B′**: connectors
are orchestrator-owned static JSON (a plugin in the orchestrator/web tier); the
orchestrator compiles bound capabilities → a per-session policy it ships, and the
coordinator/host are pure enforcers with zero connector knowledge. Added the
**`grants` tag** (the capability→operation join) and a **`protocol` discriminator**
(`http` implemented; `grpc`/`graphql` designed-in as example shapes for future
parsers — only `match`/`success` are protocol-shaped).

Revised 2026-06-22 (Phase 3c implementation note): connectors are validated by a
**hand-written typed loader** (`orchestrator/src/connectors/registry.ts`,
`parseConnector`), not a JSON-Schema dependency. The orchestrator has no schema
library and validates everything else by hand (`assertSkillsValid`,
`assertCapabilitiesValid`); connectors are trusted first-party files, so this is a
developer-error guard, not a security boundary. The loader reads every
`connectors/*.json` at first use (lazy, cached), so dropping a new connector file
registers it with no code change. Compile (`compileIntegrationPolicy`) currently
emits Plane-B *injects* only; mint connectors validate + gate capabilities now,
their scopes compiled in Phase 5.

Builds on ADR 0023 (the git-forge seam + per-session broker token), ADR 0053
(session profiles — the per-session capability selector), ADR 0055 (dynamic
per-session mounts — skills/connectors ship without platform code), ADR 0006 (the
host-agent TLS-MITM egress proxy — *the* substrate here), and ADR 0047 (the
stateless coordinator — Postgres is the authority).

## Context

Today a session's GitHub access is "PR generation for free." Every forge-bound
session mints a GitHub App installation token with a **hardcoded** scope set —
`{ contents: write, pull_requests: write }` (`engram-git-github/src/lib.rs`) — and
a created PR surfaces through a bespoke `SessionEvent::PullRequestOpened` rendered
by a bespoke React card. GitHub is special-cased end to end, and two structural
problems follow:

1. The whole shape (a provider that hands a session credentials *and* surfaces
   assets) generalizes to nothing — every new provider/action is bespoke plumbing.
2. **Side effects that go through a credential don't surface at all.** If the agent
   uses its token to `gh issue create` or `curl` an API directly, the platform
   never sees it — only the one hand-mediated path (PR creation) emits an event.

We want GitHub to stop being special — to be **one instance of a generic
integration system** — and we want the stronger property that **any side effect on
a configured endpoint is recorded**, no matter how the agent made the call. The
key realization: **all guest egress already flows through one TLS-MITM choke
point** (ADR 0006). That choke point — not a per-provider Rust adapter — is the
natural place to gate requests and observe assets.

## Decision

### 1. Capabilities, and the interceptor as the universal choke point

A **capability** is a `(provider, action, resource)` triple
(`github:issues:write`, `datadog:logs:read`, `s3:read@bucket`). A **profile**
(ADR 0053, orchestrator-owned) carries a set of them; at session create the
orchestrator threads them to the coordinator, which **binds them to the session in
Postgres** in the create transaction.

The **interceptor** (the egress proxy) is the single point every outbound request
flows through. For each intercepted host it does three things, *independent of how
the request is authenticated*:

1. **Gates** the request: allow/deny on `(host, method, path)` against the
   session's bound capabilities + connector config.
2. **Supplies/locates auth**: either passes through a credential the guest already
   holds (minted), or injects a static key it holds host-side (injected) — see §2.
3. **Observes** the response: for endpoints marked *asset-generating* in config, it
   reads the real response and emits an `IntegrationAsset` (§4).

**The load-bearing invariant: a side effect cannot occur without an event.** On a
MITM'd host, a marked endpoint *always* emits — whether the agent used `gh`,
`curl`, an SDK, or raw `fetch`, the bytes physically traverse the choke point. This
is the property the old mediated-seam design could not provide (a credential-path
side effect simply vanished). The honest caveat: this holds for **intercepted
(MITM'd) hosts**; a bypass-relayed host's bodies are unseen, so asset-bearing
providers are configured *always-intercept* (§5).

The guest stays untrusted: it can only *make requests*; the interceptor (and the
broker behind it) decide what is allowed from the PG-bound capabilities, and emit
assets from **observed bytes**, never from guest claims.

### 2. The orthogonal axis: credential *source* (mint vs inject)

Authentication is a separate concern from gating/observation. A capability resolves
to one of two **credential sources**:

- **Mint** (formerly "Plane A"): the broker mints a narrow, short-lived credential
  the **guest wields**, and the *resource server* enforces its scope (GitHub App
  installation token with a computed `permissions` subset; AWS STS; GCP
  impersonation; OAuth token-exchange). The interceptor passes the guest's request
  through (it may *observe*, but must not *modify* — some are signed, e.g. SigV4).
- **Inject** (formerly "Plane B"): the proxy holds a static key host-side and
  **injects** the auth header; the guest never holds the secret (Datadog, Stripe,
  internal `X-API-Key`). Declarative connector config — no Rust.

These are the *only* differences between the two; **gating and asset emission are
identical and always happen at the interceptor.** This is the correction to the
prior framing, which over-loaded "Plane A/B" with enforcement *and* auth. Mint is
hand-coded per provider (bespoke, security-critical — §6/§9); inject is config.

### 3. The connector config (B′) — orchestrator-owned static JSON; the coordinator is a pure enforcer

A **connector** describes one provider as static JSON, authored as a plugin in the
orchestrator (`orchestrator/src/connectors/*.json`, validated by a typed loader at
startup — see the implementation note below). It is the single declarative source
for *what a capability unlocks*:
which operations are allowed, whether the proxy injects a key, and which produce
assets. The orchestrator is the natural home — it already owns profiles (the
producer) and the renderer (presentation), so a connector's response→asset map
and its asset renderer co-locate (the WYSIWYG-plugin direction, §9).

**Flow (option B′ — the coordinator/host have ZERO connector knowledge; they
enforce a *resolved* policy):**

1. **Validate (orchestrator).** Profile-save checks each capability's
   `provider:action` against the connectors — the editor offers only what a
   connector grants.
2. **Compile (orchestrator, at session create).** For the profile's bound
   capabilities, select the operations whose `grants` include the capability's
   `action` (further constrained by `resource`), and emit a per-session
   **IntegrationPolicy**: the activated operations' match/inject/asset rules
   (carrying secret *refs*, never values) + the mint *scopes* for Plane-A
   providers.
3. **Persist + enforce (coordinator/host).** The coordinator persists the policy
   (resume re-reads it from PG — ADR 0047 — with no orchestrator round-trip),
   resolves `secret_ref`s from its SecretStore (host-side only), runs the mint
   engines for the shipped scopes, and ships the gate/inject/asset rules to the
   host proxy via `SessionEgressPolicy`. The proxy enforces. The coordinator never
   parses a connector — it only executes a compiled policy and mints declared
   scopes.

**The `grants` tag is the capability→operation join.** A bound capability
activates only the operations whose `grants` include its `action`:

```jsonc
// orchestrator/src/connectors/github.json — credential source = mint
{
  "provider": "github",
  "protocol": "http",                                   // "http" today; "grpc" | "graphql" later (§9)
  "credential": { "source": "mint", "mint": { "kind": "github_app" } },
  "hosts": ["api.github.com"],                          // egress opened for any granted cap
  "operations": [
    { "grants": ["issues:write"],
      "match":  { "method": "POST", "path": "/repos/*/issues" },        // ← protocol-shaped
      "asset":  { "kind": "issue", "surface": "asset",
                  "success":   { "statusClass": "2xx" },                 // ← protocol-shaped
                  "data":      { "number": "$.resp.number", "title": "$.resp.title" },
                  "fetchable": { "external": "$.resp.html_url" } } },
    { "grants": ["contents:write"], "match": { "method": "PUT", "path": "/repos/*/contents/*" } }
  ]
}
```
```jsonc
// orchestrator/src/connectors/datadog.json — credential source = inject
{
  "provider": "datadog", "protocol": "http",
  "credential": { "source": "inject",
                  "inject": { "header": "DD-API-KEY", "secretRef": "datadog-api-key", "template": "{}" } },
  "hosts": ["api.datadoghq.com"],
  "operations": [
    { "grants": ["logs:read"],
      "match": { "method": "GET", "path": "/api/v2/logs/events*" },
      "asset": { "kind": "query_result", "surface": "action", "success": { "statusClass": "2xx" },
                 "data": { "count": "$.resp.meta.page.total_count" } } }
  ]
}
```

So `datadog:logs:read` activates the `logs:read` operation's allow + inject +
asset; `github:issues:write` activates the issue operation **and** feeds the mint
engine `{permissions:{issues:write}}` (a `resource` like `@cortexapps/engrams` →
`repositories:[…]`). Same tag, different layering per credential source (§2).

**Protocol-extensible by construction.** Only two fields are protocol-shaped —
`match` and `success` (plus a `descriptors` ref for gRPC) — modeled as
discriminated unions on `protocol`. Everything else (provider, credential, hosts,
`grants`, the semantic `asset` kind/surface/fetchable, and the uniform
`$.req`/`$.resp` extractor-path syntax) is protocol-agnostic; injection is
transport-level (HTTP headers, gRPC metadata, GraphQL headers), so `inject.header`
works across all three. Today only `http` is implemented; gRPC and GraphQL are
**designed-in shapes for future engine work** — the same connector skeleton, a
different `match`/`success`:

```jsonc
// FUTURE — gRPC: same skeleton; match by service/rpc, decode via a descriptor set
{ "provider": "github", "protocol": "grpc",
  "credential": { "source": "mint", "mint": { "kind": "github_app" } },
  "hosts": ["api.github.com"], "descriptors": "github_v1.fds",   // FileDescriptorSet for protobuf decode
  "operations": [
    { "grants": ["issues:write"],
      "match":  { "service": "github.v1.Issues", "rpc": "CreateIssue" },
      "asset":  { "kind": "issue", "surface": "asset", "success": { "grpcStatus": 0 },
                  "data": { "number": "$.resp.number" }, "fetchable": { "external": "$.resp.html_url" } } }
  ] }
```
```jsonc
// FUTURE — GraphQL: one endpoint; match the body-parsed operation/field
{ "provider": "linear", "protocol": "graphql",
  "credential": { "source": "inject",
                  "inject": { "header": "Authorization", "secretRef": "linear-key", "template": "Bearer {}" } },
  "hosts": ["api.linear.app"], "endpoint": "/graphql",
  "operations": [
    { "grants": ["issues:write"],
      "match":  { "operation": "mutation", "field": "issueCreate" },
      "asset":  { "kind": "issue", "surface": "asset", "success": { "noGraphqlErrors": true },
                  "data": { "id": "$.resp.data.issueCreate.issue.id" },
                  "fetchable": { "external": "$.resp.data.issueCreate.issue.url" } } }
  ] }
```

Adding a protocol = a new `protocol` enum value + a new host-proxy parser (Rust) +
the two sub-shapes — **no restructuring of existing connectors**. The proxy
rejects an unimplemented `protocol` until its parser lands.

### 4. Assets: observed at the interceptor by default; mediated only as a hybrid exception

> **Update (P3c):** the **mediated hybrid seam below was ultimately retired.** Its
> only user — PR-open — proved to work as a plain egress-*observed* side effect
> (`gh pr create` rides the inject plane; the proxy observes the response, P3b), so
> `Integration::perform_action` and the `ForgeOp::CreatePullRequest` wire op were
> removed in P3c. The "observed (default)" path below is now the *only* path; the
> mediated exception is documented here as the design rationale that led there. See
> the P3 entry under [Phasing](#phasing).

Retire `SessionEvent::PullRequestOpened` into one generic event (`FileShared` /
artifacts, ADR 0026, are **not** integration-related and stay as-is; the
`FetchableRef::Artifact` handle remains so a future asset *can* point at the
artifact store). The wire is **semantic-only — no rendering instructions**:

```rust
// engram-coordinator/src/state.rs  (Phase 1 — already landed)
IntegrationAsset {
    provider: String, asset_kind: String,   // "github"/"issue", "datadog"/"query_result"
    surface: AssetSurface,                   // Action (transient) | Asset (durable; survives recovery rewind)
    data: serde_json::Value,                 // the typed semantic payload (from the config `data` map)
    fetchable: Option<FetchableRef>,         // External{url} | Artifact{id,mime,size}
    at: DateTime<Utc>,
}                                            // kind() == "integration_asset"
```

**Two emit paths, observational by default:**

- **Observed (default).** The interceptor reads the *real* response bytes (trusted
  host-side), evaluates the connector's `asset` map, builds the `IntegrationAsset`,
  and sends it to the coordinator to persist + broadcast. Never a guest claim.
  **Robustness rule: emit a *coarse* asset even when parsing fails** (e.g. "a
  `POST /repos/x/issues` returned 201"), enriched by the map on success — so the
  side-effect ⟹ event invariant survives a parser miss.
- **Mediated (hybrid exception).** A thin server-side seam (the slim
  `Integration::perform_action`, §6) survives **only** for actions needing
  *pre-effect* mediation — platform-initiated actions, multi-step orchestration, or
  cases where the guest must never hold even a scoped token. Today's PR creation
  rides this; new actions default to observed.

The event shape **and** the web `(provider, asset_kind) → renderer` registry (both
landed in Phase 1) are unchanged — they are exactly the rendering layer the config
`data`/`fetchable` map feeds. An unknown pair falls back to a generic card (zero
web code); a polished card is an opt-in registry entry. The future WYSIWYG plugin
authors *both* the response→asset map (config) and the asset→pixels treatment
(web/orchestrator) — never the wire event.

This is cheap on the wire because persistence/replay/SSE are already opaque over
`(kind, payload_json)`; the only per-kind coupling is the web + one branch in
`rewind_session_to_cursor` (generalized to `kind='file_shared' OR
(kind='integration_asset' AND payload->>'surface'='asset')`).

### 5. The engine cost (be honest about the investment)

Observation is the real work, and it lives in the one layer everything already
flows through:

- **The proxy must buffer + parse response bodies for marked endpoints.** Today
  `intercept.rs` rewrites the *request* prefix and streams the response blind. We
  add: bounded response buffering (only for marked endpoints — everything else
  still streams), HTTP/1.1 only (already constrained), and **strip `Accept-Encoding`
  on requests to marked endpoints** so responses come back identity (no gzip/br to
  decompress).
- **A small mapping evaluator** (JSONPath-ish) for the `data`/`fetchable`/`success`
  expressions, plus a **host→coordinator emit channel** (the proxy lives in the
  host-agent; it sends the built asset up to the coordinator — mirrors the harness
  event path).
- **Observation is post-hoc**: the asset is recorded *after* the effect (correct
  for an audit — you can't un-create a PR). The *pre-gate* is the request-side
  allow/deny, which runs before forwarding.
- **Limits:** gRPC/protobuf bodies and signed-body APIs (SigV4) are *observe-only*
  (we can read but not inject/modify) — fine, because signed APIs use mint, not
  inject. Observation requires MITM (cert cost); the airtight invariant requires
  asset-bearing hosts be always-intercept (no bypass).
- **Idempotency:** retries / multi-call actions can double-observe; dedup on a
  stable resource id pulled from the response (the system's posture is already
  at-least-once, ADR 0028).

### 6. What's left in Rust: the slim `Integration` trait (mint + a hybrid seam)

With gating, injection, and asset observation all in the interceptor + config, the
per-provider Rust shrinks to the irreducible parts:

```rust
// engram-core/src/traits/integration.rs — replaces traits/git.rs (deleted)
#[async_trait]
pub trait Integration: Send + Sync {
    fn provider(&self) -> &str;

    /// Credential source = MINT. Mint a scoped, short-lived credential the guest
    /// wields, covering EXACTLY `caps` (already clamped by the broker). Bespoke,
    /// security-critical per provider. INJECT-source providers have NO impl —
    /// they are pure connector config (§3).
    async fn mint_credential(&self, caps: &[Capability], hint: &CredentialHint)
        -> Result<ScopedCredential, IntegrationError>;

    /// Hybrid exception: a server-MEDIATED action for the rare pre-effect cases
    /// (§4). Default Unsupported — most actions are observed at the interceptor,
    /// not mediated here.
    async fn perform_action(&self, _cap: &Capability, _args: &serde_json::Value)
        -> Result<ActionResult, IntegrationError> { Err(IntegrationError::Unsupported) }
}

pub enum ScopedCredential {                          // generalizes today's ScopedToken
    Basic  { username: String, password: String, expires_at: DateTime<Utc> },  // git x-access-token/ghs_…
    Bearer { token: String, expires_at: DateTime<Utc> },                        // OAuth/GCP
    AwsSts { access_key_id: String, secret_access_key: String, session_token: String, expires_at: DateTime<Utc> },
}
```

No `plane()` method, no `Proxy(...)` variant — injection is config, not a trait
shape. The **broker** owns `HashMap<provider, Arc<dyn Integration>>` and runs the
mint engines (`mint_credential` for the scope the per-session policy declares). It
does **not** parse connectors: under B′ the *orchestrator* compiles the bound
capabilities → the policy (§3), and the broker just mints the declared scopes +
enforces the gate. `clamp`/`covers`/`resource_matches` are the pure
capability→operation join + resource-constraint primitives (used at compile time
and by the proxy gate) — the "server decides the scope" invariant.

### 7. Why git folds — it is mostly config now

A PR and an issue are config-marked GitHub endpoints (§3). The **mint** gives the
agent a scoped installation token; the agent calls `api.github.com` (or `git
push`); the **interceptor** gates the call, and **observes** `POST /repos/*/pulls`
/ `POST /repos/*/issues` to emit the asset — regardless of whether the agent used
`gh`, the API, or our `engram-pr` skill. The only hand-coded GitHub Rust left is
the **mint protocol** (App JWT → installation token, scopes computed from caps);
git's credential is injected at the egress proxy like every other provider
credential (see "git credentials at the egress proxy" below). GitHub is no longer special — it is one mint adapter
+ a connector config.

### 8. Step 0 finding: broker-mode secret substitution is already wired

The issue framed `SecretMode::Broker` as "half-built." Investigation shows the
opposite: the substitution path is wired end to end, and only the documentation was
stale. `apply_secrets_to_env` (`api/sessions.rs`) inserts placeholders and *used to
log* a `TODO(secrets-broker)` "not yet implemented" warning — **stale**, predating
ADR 0006 wiring the host side: `build_egress_policy` (`session_boot.rs`) builds an
`EgressSecretEntry{ placeholder, real_value, allow_* }`, `start_agent(…, policy)` →
`notify_session_policy` → `egress::register_policy` registers it, and the proxy
`decide(&sni)` → `intercept::run` runs `scan_for_violation` + `substitute`
(covered by `tests/intercept_e2e.rs`). **Step 0** (landed): reconcile the stale
comments and lock the genuinely-untested coupling — the placeholder
`apply_secrets_to_env` writes into the env must equal the `EgressSecretEntry.
placeholder` the proxy substitutes — via a `broker_env_placeholder_matches_egress_entry`
regression test over an extracted pure `egress_secret_entries` helper. Substitution
is host-side, so it runs in the normal Rust lane (not FC-gated). Header injection +
method/path policy + response observation are later phases, not Step 0.

### 9. Extensibility: a connector is orchestrator-owned static config + a renderer; the engines stay Rust

A **connector is a plugin in the orchestrator/web tier** — static JSON (§3) plus an
optional asset renderer (§4). The coordinator/host hold only **generic engines**:

- **Declarative (orchestrator static JSON, no Rust, no coordinator rebuild):**
  request gating (`allow`/`grants`), credential **injection**, **asset marking** on
  any provider, and the response→asset `data`/`fetchable` map. Adding Datadog,
  marking a new GitHub/Linear operation as an asset, opening a read path, or
  declaring a new provider's whole surface is a connector JSON file. The
  orchestrator validates it, compiles the bound capabilities → a per-session policy,
  and ships it (B′, §3); the coordinator never parses a connector.
- **Hand-coded Rust (small, audited, coordinator/host):** the generic engines — the
  egress proxy (gate/inject/observe), the per-**protocol** parsers (`http` now;
  `grpc`/`graphql` are designed-in §3, added later as new parsers), the credential
  **mint** protocols (GitHub App, AWS STS — they hold the provider key), and the
  rare **mediated** `perform_action`. A generic/config-driven (or WASM) mint is
  deferred until ≥2 hand-coded mint adapters prove the shape.
- **Presentation:** the `(provider, asset_kind) → renderer` registry in web; the
  future WYSIWYG plugin registers render treatment there — co-located with the
  connector's `data` map, so a plugin contributes both halves in one tier.

The split: **per-connector stuff (config + renderer) is orchestrator/web; the
generic substrate (proxy, protocol parsers, mint protocols) is coordinator/host
Rust.** A connector flows orchestrator → coordinator (compiled policy) → host proxy.

## Phasing (each phase is one PR on its own worktree)

Phases merge in order; this ADR is updated between them and flipped to **Accepted**
at the end with the commit chain.

0. **ADR + Step 0 broker-secret reconciliation** — *done* (#368).
1. **Generic `IntegrationAsset` event + web `(provider, asset_kind)` renderer
   registry** — *done* (#369). Retire `PullRequestOpened`; generic fallback card;
   `forge/pull_request` reuses today's card. No proto/orchestrator change.
   **Survives the reframe unchanged** — it is the rendering layer the config feeds,
   and the coordinator-side PR emit is the mediated hybrid exception.
2. **Capability model scaffolding** — *done*. **2a** (#370): `Capability` type
   (+ `parse`/`covers`/`clamp`); `session.proto capabilities`;
   `session_capabilities` PG table + `MetadataStore` bind/get; bound at create in
   both the boot + enqueue paths. **2b** (#371): orchestrator `profiles.capabilities`
   (Drizzle 0005) + proto + `CreateTask` passthrough + profile validation/UI. Bound
   end-to-end, not yet enforced.
3. **Connector config (B′) + interceptor request-gating + injection** — *done*,
   landed across four sub-PRs. **3a**: host proxy gate + credential-injection engine
   (`Decision` gains `grants` method/path enforcement + header injection;
   `EgressInjectEntry` + `RequestPolicy`). **3b**: wire `IntegrationPolicy` on
   `CreateSession`, coordinator create-path resolve + enforce. **3b-2**: persist the
   policy (resume/queued re-inject, no orchestrator round-trip). **3c**: the
   orchestrator-owned connector JSON (§3, `http` only) + a typed loader/validator;
   the orchestrator compiles bound capabilities → a per-session `IntegrationPolicy`
   and ships it. Datadog reachable, gated, guest holds no key; the coordinator stays
   a pure enforcer.
4. **Interceptor response-observation + asset specs (the new core).** Splits like
   Phase 3. **4a** (*done*): the observation **engine** in `engram-egress-proxy` —
   an `ObserveEntry` (host + method/path gate + asset spec), an HTTP/1.1 response
   parser (status + de-chunked, identity body), a `$.resp.*`/`$.req.*`/`$.status`
   extractor, and the `intercept::run` observe path (strip `Accept-Encoding` +
   force `Connection: close` on marked requests, tap the response while forwarding,
   evaluate the map, call an `ObserveSink`; coarse-emit on parse failure). Unit +
   loopback-TLS e2e tested; inert in prod (host-agent ships no observe specs + no
   sink until 4b). **4b**: `SessionEgressPolicy.observes` + `IntegrationPolicy.observes`
   (parse/persist/resume) + a coordinator `/sessions/:id/integration-asset` ingest
   (→ `state.emit(IntegrationAsset)`) + the host-agent sink (`coord_client` POST,
   mirroring the harness-event path) + `register_policy` observe translation.
   *(4b done; bumped `WIRE_VERSION` 3→4 — see 3b for the wire-discipline note.)*
   **4c** (*done*): `compileIntegrationPolicy` now also emits `observes` from any
   activated operation's `asset` spec — *regardless of credential source* (a mint
   provider like GitHub surfaces assets too). First consumers ship as connector
   config: `datadog/query_result` (inject + observe) and `github/issue` (mint +
   observe). A marked endpoint on *any* provider now surfaces an asset with **zero
   Rust** — and the web renders it via the Phase-1 `(provider, asset_kind)` generic
   fallback with **zero web code** (a polished card is an opt-in registry entry).
   *Phase 4 complete.*
5. **Mint (credential source) for GitHub + retire `GitForge`.** Split, so the
   high-value behavior change lands ahead of the structural refactor.
   **5a** (*done*): **profile-scoped GitHub minting** — `mint_installation_token`
   takes the session's bound `github:` caps and computes the App `permissions`
   (`pulls`→`pull_requests`, highest level wins) + `repositories` (when every cap
   names one); the token cache key folds in the scope so a read-only session can't
   be served a cached write token; an empty cap set falls back to today's default
   scopes (a capability-less profile is unaffected — no regression without a
   cross-repo profile change). Keeps `GitForge`, the `ForgeOp` wire, and
   `GitConfig`. **5b** (*done*): the structural refactor — the slim `Integration`
   trait (capability-scoped `mint_credential` + the hybrid `perform_action`)
   **retires `GitForge`**; `engram-git-github`'s `GitHubApp` + `engram-git-dev`'s
   mock now impl it; `state.forge` → `state.integrations` (an `IntegrationBroker`
   keyed by `provider()`); `api/forge.rs` drives the broker (PR creation is the
   mediated `perform_action`, still emitting the `forge/pull_request` asset). The
   `ForgeOp`→`IntegrationOp` wire rename, the file rename, retiring
   `GitConfig`/`[git]`, and the one-time App union re-consent are deferred as
   cosmetic/operational follow-ups (see the Status note). **ADR complete.**

## Consequences and risks

- **Response-parsing is a real engine investment** (encodings, buffering, a mapping
  DSL, a host→coordinator emit channel) — but spent in the one layer all egress
  already flows through.
- **Observation is post-hoc + MITM-bound:** assets record after the effect; the
  invariant holds for intercepted hosts, so asset-bearing providers are
  always-intercept. gRPC/signed-body APIs are observe-only.
- **The scope invariant** lives in `clamp`/`covers` (mint) + the connector
  allow/deny (gate); bound caps come from PG, written by the create transaction. A
  guest asking for more gets a clamp-drop / deny.
- **One-time GitHub App re-consent** to the union ceiling; the default-profile-keeps-
  today's-scopes design makes it additive.
- **Resume/snapshot:** broker token + `session_capabilities` rows are session-keyed
  (survive resume + replica hops, ADR 0047); connector-derived egress policy is
  rebuilt on resume by the existing `build_egress_policy` + `notify_session_policy`.
- **Idempotency:** dedup observed assets on a response-derived resource id
  (at-least-once posture, ADR 0028).
- **Backwards-incompatible wire/schema changes** are acceptable — 0 users; clean
  breaks preferred.

## Alternatives considered

- **Mediated-only (a `perform_action` Rust arm per action).** Rejected as the
  *default*: every action is plumbing on three sides, and — fatally —
  credential-path side effects (`gh issue create`) never surface. Kept only as the
  hybrid exception for pre-effect mediation.
- **Carry a render descriptor on the wire.** Rejected: couples the coordinator to
  presentation and blocks the WYSIWYG layer; rendering belongs in web/orchestrator.
- **Let the guest self-report assets.** Rejected: a compromised agent could forge an
  asset. The interceptor reads *real bytes* — it is the trusted observer.
- **Over-load "Plane A/B" with both auth and enforcement** (the prior framing).
  Rejected: gating + observation are universal (the interceptor); only the
  credential *source* differs. Splitting the axes is what makes assets declarative.
- **Generic/config-driven (or WASM) mint so *all* providers are codeless.**
  Deferred (§9): minting is bespoke + security-critical; config covers gating,
  injection, and assets, which is most of the surface.

## Amendment (2026-06-23): mint is a credential *source* on the inject plane — github stops being special

**This realizes the placement this ADR already argued for** ("only the credential
*source* differs"; the inject type's `// Phase 5 adds mint scopes`). It was found by
a prod e2e of the Integrations redesign (see ADR 0057 follow-ups).

### The gap

The Decision says gating/injection/observation are universal at the interceptor and
*only the credential source differs*. But the implementation never put **mint**
providers on the inject plane: `compileIntegrationPolicy` emits an `IntegrationInject`
only when `credential.source === "inject"` (a static `secret_ref`). So github (mint)
got **no egress injection at all**. Its API credential instead rode the bespoke
ADR-0023 **forge seam** — `engram-agentd forge-credential` over the vsock bridge —
which *returns the raw `ghs_…` token to the guest*. That both (a) makes github
special for ordinary API calls, and (b) **violates the brokering property this design
advertises** (the datadog catalog blurb: "substituted at the egress proxy, never seen
by the agent") — for github the agent *does* see the credential.

### Decision

Mint becomes a credential **source** behind the *same* `IntegrationInject`, resolved
at the *same* coordinator seam:

- `IntegrationInject` gains `mint_provider: String` (`#[serde(default)]`, empty ⇒ the
  existing static `secret_ref` path). `compileIntegrationPolicy` emits an inject entry
  for **mint** connectors too — but only the **gating** (the connector's hosts + the
  operation's `methods`/`path_prefixes`) + `mint_provider`. It does **not** set the
  header: the auth scheme is the provider's, not the policy compiler's.
- `session_boot::resolve_inject_entries` (the one place that turns a policy inject into
  an `EgressInjectEntry{secret, header_name, header_template}`) gains a branch: when
  `mint_provider` is set, resolve the value by **minting** via the `IntegrationBroker`
  (scoped to the session's bound `session_capabilities`, owner derived from a cap's
  `@resource` or the sole installation) instead of `SecretStore::get`, and fill the
  header from the integration.
- **The header is integration-owned**, via a new `Integration::inject_header(&cred)
  -> Option<InjectHeader{name,value}>`. The default derives from the
  `ScopedCredential` variant (`Bearer`/`Basic` → `Authorization`; `AwsSts` → `None`,
  the SigV4-signing seam). A provider with a non-standard header overrides it — e.g.
  github injects its installation token as `Authorization: Bearer …` (the
  `Basic{x-access-token,…}` shape is git's, which the proxy renders for the git host). This is what makes the plane
  truly generic: adding GCP/AWS/an odd-header SaaS is a trait override, not a policy-
  compiler edit.
- **The host-agent and egress proxy are unchanged** — they inject whatever value the
  coordinator resolved. The scoped token now **never enters the guest**, matching the
  brokering property. Resume-safe: rebuilt by `build_egress_policy` from the persisted
  policy + caps, exactly like a static inject.

This **retires `forge-credential` for API access** and folds **PR-open** off
`perform_action` onto inject + observe: with the token injected, the agent does a
normal `POST /pulls` and the existing observe plane emits the `pull_request` asset
(the `issue` path already works this way). `perform_action` remains only as the
genuine pre-effect-mediation exception (per the original Decision).

### git credentials at the egress proxy

git smart-HTTP is header-authenticated: git calls a credential helper only after a
401. When the egress proxy injects `Authorization` on the first request, git gets no
401 and calls no helper. GitHub takes the Basic form `x-access-token:<token>` on its
git endpoints; the API host takes `Bearer`.

The git host uses the session's GitHub credential. On every egress policy build (boot,
resume, teleport) the coordinator adds, for each credential the session's policy
injects on a forge's API host, one entry for the forge's git host with the same
credential source and the git purpose, rendered by the template
`Basic {basic:x-access-token}` (`engram_core::types::header_template`; only a
git-purpose entry renders `{basic:USER}`, so a connector's own template keeps that text
literal). The pair of hosts comes from the forge's mint kind
(`MintKindDescriptor::git_hosts`). Nothing is stored.

- **Every credential kind.** The entry is derived for every kind of API-host
  credential: a GitHub App installation mint, a user's OAuth or personal token, a
  connector OAuth token, a federated token and a static secret. git on the git host can
  do what that credential allows, also when the profile's grant is narrower than the
  token; with a user-scoped credential git acts as that user. There is no path rule and
  no write gate on the git host.
- **When there is no entry.** A session whose policy has no credential for the API
  host, or whose network policy does not reach the git host, gets no git host entry. A
  per-session value on the API host is a whole header value, so it gets no entry.
- **One value per request.** The proxy refuses a request on which two entries set one
  header to different values. A stored entry that sets `Authorization` on every request
  to the git host suppresses the derived entry; a stored entry with method or path rules
  wins on the requests it matches (the proxy drops the derived entry there,
  `inject::without_yielding_git_entries`) and the derived entry serves the rest. Of two
  API credentials, the first gets the entry.
- **Minting.** A minted git host credential is minted on the first request, not at boot
  or resume, and a policy registered again for the same VM keeps it
  (`Registry::register`). Until a mint succeeds, the proxy answers the git host's
  requests with 503, and the proxy log has the coordinator's reason.
  A connection mint (an installation token) and a federated token are also unavailable
  past their expiry; for an OAuth source the expiry can be only the time to resolve the
  token again, so after a failed re-check the proxy keeps the token it has
  (`CredentialMintSource::expiry_is_hard`).
- **Responses.** Where the proxy reads a response (to redact the credential), it asks
  for `Accept-Encoding: identity`, so responses from the git host are not compressed.

The guest holds no git credential and no git credential configuration. The askpass
helper, `forge-credential`, the `git-credential` route and `Integration::git_forge_host`
are removed; a release that removed them raised `REATTACH_GENERATION`, so every
session resumed on a build that derives its git host entries.

### Genuine wrinkles (not blockers)

- **Owner/installation resolution.** A static secret has no "account"; a GitHub App
  token does. Derive the owner from a cap's `@resource` (`provider:action@owner/repo`),
  else the session's sole installation. Path-based per-request owner (multi-install in
  one session) is deferred — the proxy already path-matches, so it's a later refinement.
- **Token refresh.** The minted value is resolved at boot/resume; GitHub App tokens
  live ~1h. Short and resumed sessions are fine; a long-lived un-resumed session needs
  the coordinator to re-push the egress policy (or the proxy to re-resolve). Deferred,
  tracked.

### Phasing

- **P1** — minted inject plane: `mint_provider` on `IntegrationInject` + orchestrator
  emit + `resolve_inject_entries` mint branch + tests. (github API = egress-injected;
  token out of the guest.)
- **P2** — generic git-askpass: trait-declared git-remote delivery; de-hardcode
  github; `forge-credential` scoped to that primitive. (Later replaced: the egress
  proxy injects git credentials and the askpass path is removed.)
- **P3** — retire `forge-credential` for API + move PR-open to inject+observe.
  Landed in three steps:
  - **P3a** (#409) — egress inject *overwrites* an existing same-name header, so a
    guest-supplied `Authorization` can't shadow the brokered token (needed once `gh`
    rides the inject plane with its own placeholder token).
  - **P3b** (#412) — the `create-pull-request` skill opens PRs with `gh pr create`
    (a placeholder `GH_TOKEN`; the proxy substitutes the scoped token on the wire to
    `api.github.com` and observes the response to emit the `pull_request` asset).
    Chose `gh` over a hand-rolled `POST /pulls` so the guest uses the idiomatic tool.
  - **P3c** — retire the now-dead server-mediated PR-open plumbing: the `engram-pr`
    bin, the `engram-agentd forge-pull-request` op, the coordinator
    `op_create_pull_request` + `POST /sessions/:id/pull-request` route, the
    `Integration::perform_action` seam (+ both impls), and the
    `ForgeOp::CreatePullRequest` / `ForgeResponse::PullRequest` wire variants. PR-open
    is now purely an egress-*observed* side effect, never a server-performed one — so
    the §4 "hybrid mediated action" exception is gone; the only forge-bridge op left is
    the git clone/push credential for askpass (since removed: the egress proxy
    injects git credentials). Removing the
    middle `ForgeResponse::PullRequest` shifts `Error`'s bincode index 2→1 (a wire
    break gated on session images re-baking with the new agentd; `Credential` stays at
    index 0 so git push keeps working on not-yet-rebaked images).

## Amendment (2026-09-21): the `settings` facet — an administrator-chosen host

**Trigger.** The first-party Cortex connector has three possible API hosts: Cortex
Cloud US (`api.getcortexapp.com`), Cortex Cloud EU (`api.eu.cortex.io`), and a
customer's self-hosted instance. A connector's `hosts` were static JSON, and the
egress allow-list, the credential-inject targets, the "Test connection" probe, and
the CLI's target all read them. A per-region seed would triple every connector
that has regions; a wildcard would open egress the deployment does not use.

**Decision.** A connector may declare `settings`: administrator-set, NON-SECRET
parameters. The only kind is `host` — a bare hostname picked from preset `options`
or typed freely when the setting declares `custom` (a self-hosted instance), with
an optional `default` and an optional `env` name.

- Values live on the provider's default `integration_connection` row, under
  `config.settings`, written by the admin-only `SetConnectorSettings` RPC. The
  connector JSON never carries a value, so one seed serves every deployment.
- `effectiveHosts(connector, settings)` = the static `hosts` ∪ every resolved
  `host` setting value. It is the ONE derivation the policy compiler (allow-list,
  inject targets, observe targets), the test probe, the Mode-A op runner, and the
  member catalog read. A connector with a host setting may declare `hosts: []`.
- Stored values are re-validated when read (`resolveSettings`); a value the
  current connector rejects falls back to the default, never into the policy.
- A setting with `env` reaches the guest as plain env (`CliIntegrationPlan.settingsEnv`),
  so the CLI targets exactly the host the policy opened.
- A setting without a `default` keeps the connector `available` until set.

**Not done.** Only `host` exists; an opaque `string` kind is a follow-up if a
connector needs one. Custom (uploaded) connectors may declare settings too; the
`display.featured` pin added in the same change is built-in-only.
