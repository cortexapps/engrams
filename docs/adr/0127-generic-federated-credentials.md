# ADR 0127: Generic OIDC federated credentials and connector unification

Status: Proposed (2026-12-01)

## Summary

Engrams will support secretless OIDC Workload Identity Federation (WIF) for any
built-in or custom connector, including Microsoft Entra ID (`client_assertion`
exchange) and RFC 8693 token-exchange providers. Instead of adding a second
provider-specific stack beside Google Cloud (ADR 0109), this ADR extracts one
provider-neutral OIDC issuer and token-exchange engine, generalizes connector
settings and named connections, and folds Google Cloud back into the unified
`Connector` model. The completed migration removes more code than it adds while
preserving rolling-deploy and rollback safety for live deployments.

## Context

Sessions often need access to cloud and enterprise APIs without long-lived
client secrets, static API keys, or service-account private keys. ADR 0109
introduced OIDC Workload Identity Federation for Google Cloud, but its
implementation does not generalize to other providers or custom connectors:

1. **Per-session `sub` fails exact-match providers.**
   `orchestrator/src/integrations/google-wif.ts` hardcodes `sub` to the random
   per-session UUID. Google Cloud WIF can evaluate custom claims with CEL
   expressions (`assertion.engrams_connection == '...'`), but Microsoft Entra ID
   Federated Identity Credentials (and similar OIDC relying parties) require an
   exact literal string match on `(iss, sub, aud)`.
2. **Only Google STS token exchange is supported.**
   Google Cloud uses RFC 8693 Token Exchange followed by IAM Credentials
   service-account impersonation. Entra ID, Okta, Auth0, and Keycloak use OAuth
   2.0 `client_credentials` with an RFC 7523 §2.2 JWT `client_assertion`.
3. **Declarative connectors cannot use federated credentials.**
   `Connector.credential.source` in `orchestrator/src/connectors/registry.ts`
   supports only `"inject"` (static org secret or coordinator-stored OAuth
   bundle) and `"mint"` (compiled Rust mint engines, currently only GitHub App).
4. **Google Cloud lives in a parallel one-off stack.**
   Despite ADR 0109's goal of zero provider branches, Google Cloud is wired
   through ~2,600 lines of bespoke code: `orchestrator/src/integrations/providers/`,
   `google-wif.ts`, `google-oidc.ts`, `GoogleCloudConnectionConfig` and
   `GetGoogleCloudSetup` in `integration.proto`, `GoogleCloudConnections.tsx`,
   `GoogleCloudSetupPage.tsx`, and a hardcoded `if provider == "gcp"` branch in
   `crates/engram-coordinator/src/session_boot.rs`. Adding Entra ID or AWS on
   top of that pattern would multiply duplicate code.

## Goals and Non-Goals

### Goals

- Let any built-in or custom connector authenticate with deployment-signed OIDC
  JWTs using RFC 7523 §2.2 (`client_assertion`) or RFC 8693 (`token_exchange`).
- Support stable, server-derived `sub` scopes (`session`, `connection`,
  `profile`) while preserving full per-session audit claims on every JWT.
- Expose one provider-neutral OIDC issuer at `/api/v1/oidc` with a safe
  expand-then-contract transition for existing Google Cloud WIF pools.
- Eliminate the `if provider == "gcp"` branch in the coordinator with a clean,
  trailing `CredentialMintSource::Federated` variant (matching `OauthConnector`
  and `OauthUser`) and zero behavior changes in `engram-host-agent`,
  `engram-egress-proxy`, `engram-egress-proxyd`, or `engram-agentd`.
- Unify `ConnectionProvider` and GCP-only connection/setup surfaces into the
  `Connector` model so the finished implementation is net negative in code size.

### Non-Goals

- **Built-in Azure connector and Azure IMDS guest-gateway adapter.** Custom
  Entra/Azure HTTP connectors work through egress-proxy header injection (and
  custom CLIs with dummy env/files). A built-in Azure catalog and host-side IMDS
  adapter (`169.254.169.254/metadata/identity/oauth2/token`) for native `az` CLI
  compatibility are deferred to a follow-up ADR.
- **AWS SigV4 request signing.** Adding AWS STS `AssumeRoleWithWebIdentity`
  depends on `credentialDelivery: "request-signing"` in the egress proxy and is
  outside this ADR.
- **Arbitrary user-supplied `sub` templates.** Free-text `sub` values allow
  cross-connector or cross-profile subject spoofing and are explicitly excluded.

## Decision

### 1. Provider-neutral OIDC issuer and subject scoping

Extract `orchestrator/src/integrations/oidc.ts` and
`orchestrator/src/routes/oidc.ts` to replace `routes/google-oidc.ts` and the
signing half of `integrations/google-wif.ts`.

#### Public endpoints

- Discovery: `GET /api/v1/oidc/.well-known/openid-configuration`
- JWKS: `GET /api/v1/oidc/jwks`
- Canonical `iss`: `https://<baseUrl>/api/v1/oidc`

Both endpoints are read-only, public (`Cache-Control: public, max-age=300`), and
backed by the existing `integration_oidc_key` table and scheduled/admin rotation
(`integrations/oidc-key-rotation.ts`, `routes/oidc-key-admin.ts`). Both paths
are added to the IAP public allowlist (`orchestrator/src/auth/iap-bridge.ts`)
and the Helm IAP ingress example (`deploy/helm/engram/values-iap.yaml.example`).

#### Compatibility alias for live Google Cloud WIF pools

Existing Google Cloud WIF providers pin
`issuer_uri = https://<baseUrl>/api/v1/integrations/google-cloud/oidc`. To keep
upgrades zero-downtime:

1. Keep `/api/v1/integrations/google-cloud/oidc/.well-known/openid-configuration`
   and `/api/v1/integrations/google-cloud/oidc/jwks` mounted as a thin alias
   backed by the same `IntegrationOidcKeyStore`, reporting the legacy URL as its
   discovery `issuer`.
2. Backfill existing `gcp` rows in `integration_connection` with a temporary
   config marker (`legacyGoogleOidcIssuer: true`). Connections carrying that
   marker mint JWTs with the legacy `iss`; all new connections (including new
   GCP connections) mint with `/api/v1/oidc`.
3. Retire the legacy alias and flag in the contract phase once existing GCP WIF
   pools have re-applied their updated setup.

#### Claims contract and closed `subjectScope` enum

Every signed JWT uses RS256 with `kid` from the active signing key, a 300-second
lifetime (`nbf = iat - 5`), and a unique `jti`.

The `sub` claim is derived strictly from a closed `subjectScope` enum:

| `subjectScope` | `sub` value | Max length | Intended use |
| --- | --- | --- | --- |
| `"connection"` | `connection:<connectionId>` | 47 chars | Default for new federated connectors; one stable identity per integration/connection |
| `"profile"` | `profile:<profileId>:connection:<connectionId>` | 92 chars | Stable per profile and connection; fits Entra ID's 120-char `subject` limit and prevents cross-connector spoofing on shared audiences |
| `"session"` | `<sessionId>` | 36 chars | Per-session subject; preserves existing Google Cloud WIF behavior |

Including `connection:<connectionId>` inside the `"profile"` format closes a
subtle spoofing vector: on relying parties that match only `(iss, sub, aud)`
without a `client_id` (such as Vault or STS pools), two connectors in the same
profile sharing an audience still produce distinct subjects. Editing a
connection preserves its `connectionId`, so the subject stays stable across
configuration updates.

Regardless of `subjectScope`, every minted JWT carries the full set of audit
claims (all advertised in `claims_supported` on the discovery document):

| Claim | Value | Present |
| --- | --- | --- |
| `engrams_organization` | Deployment ID (`config.deploymentId`) | Always |
| `engrams_connection` | Connection UUID | Always |
| `engrams_provider` | Provider slug | Always |
| `engrams_session` | Session UUID | Session mints |
| `engrams_profile` | Profile UUID | Profile-bound session/test mints |
| `engrams_profile_snapshot` | SHA-256 content hash of compiled snapshot | Session mints |
| `engrams_user` | Initiating principal ID (`userId` or `"automation"`) | Always |

`connection-credential-broker.ts` already queries `taskSession.profileId`; this
change threads `profileId` into `MintIdentity` so `"profile"` scope and
`engrams_profile` are populated from the immutable session record.

### 2. Generic federated token exchange engine

Create `orchestrator/src/integrations/federated-exchange.ts` implementing two
standard OAuth 2.0 exchanges over `oidc.signAssertion`:

1. **`client_assertion` (RFC 7523 §2.2 — Entra ID, Okta, Auth0, Keycloak)**
   - HTTP `POST` to `tokenUrl` with `Content-Type: application/x-www-form-urlencoded`:
     - `grant_type=client_credentials`
     - `client_id=<clientId>`
     - `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`
     - `client_assertion=<signed OIDC JWT>`
     - `scope=<scopes joined by space>` (when non-empty)
   - Parses standard `{ access_token, expires_in, token_type }`.
2. **`token_exchange` (RFC 8693 — Google STS, Vault, generic STS)**
   - HTTP `POST` to `tokenUrl` with `Content-Type: application/x-www-form-urlencoded`:
     - `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`
     - `audience=<audience>`
     - `subject_token_type=urn:ietf:params:oauth:token-type:jwt`
     - `subject_token=<signed OIDC JWT>`
     - `requested_token_type=<requestedTokenType>` (defaults to `urn:ietf:params:oauth:token-type:access_token`)
     - `scope=<scopes joined by space>` (when non-empty)
   - Parses `{ access_token, expires_in }`.

**SSRF and egress isolation for `tokenUrl`:**

- `tokenUrl` must be `https://` with no embedded username/password and no
  whitespace or control characters.
- Exchange requests disable HTTP redirects (`redirect: "error"`), enforce a
  bounded timeout (10 seconds), and reject private, loopback, link-local, and
  cloud-metadata IP addresses after DNS resolution.
- `tokenUrl`'s host is broker-only: it is never added to session
  `network.allow_hosts`, and `parseConnector` rejects any connector whose
  `injects` targets the `tokenUrl` host.
- Tokens, assertions, and exchange response bodies are never logged.

**Google Cloud specialization:**

Google Cloud WIF becomes a thin ~30-line adapter that calls
`exchangeTokenExchange(...)` against `https://sts.googleapis.com/v1/token` and
then posts the STS token to IAM Credentials `generateAccessToken` for the
connection's configured service account and credential purpose (`api`,
`cloud_sql_admin`, `cloud_sql_login`).

### 3. Declarative `federated` credential source and generalized `Connector` config

#### New `credential.source: "federated"`

Extend `Credential` in `orchestrator/src/connectors/registry.ts` with a third
variant alongside `"inject"` and `"mint"`:

```json
{
  "provider": "entra_graph",
  "protocol": "http",
  "hosts": ["graph.microsoft.com"],
  "credential": {
    "source": "federated",
    "federated": {
      "exchange": "client_assertion",
      "tokenUrl": "https://login.microsoftonline.com/{settings.tenant_id}/oauth2/v2.0/token",
      "audience": "api://AzureADTokenExchange",
      "clientId": "{settings.client_id}",
      "scopes": ["https://graph.microsoft.com/.default"],
      "subjectScope": "connection"
    },
    "injects": [
      { "header": "Authorization", "template": "Bearer {}" }
    ]
  },
  "settings": [
    {
      "name": "tenant_id",
      "label": "Entra Tenant ID",
      "kind": "string",
      "pattern": "^[0-9a-fA-F-]{36}$",
      "required": true
    },
    {
      "name": "client_id",
      "label": "Application (Client) ID",
      "kind": "string",
      "pattern": "^[0-9a-fA-F-]{36}$",
      "required": true
    }
  ],
  "operations": [
    {
      "grants": ["users:read"],
      "match": { "method": "GET", "path": "/v1.0/users*" }
    }
  ]
}
```

Validation and compilation rules:

- `federated.exchange` is `"client_assertion"` (`clientId` required) or
  `"token_exchange"`.
- `federated.subjectScope` defaults to `"connection"` and accepts only
  `"connection" | "profile" | "session"`.
- `credential.injects` requires at least one `{ header, template?, hosts? }`
  entry with **no `secretRef`**.
- Literal values work directly in `tokenUrl`, `clientId`, and `audience` for
  single-tenant custom connectors (no `settings` required). `{settings.<name>}`
  placeholders are validated at parse time against declared `settings` and
  interpolated at session-compile and mint time (using URI-segment encoding in
  URL path segments).
- **Fail-closed compilation:** `compileIntegrationPolicy` emits
  `mint_source: { federated: { connection_id, provider } }` with `header_name`
  and `header_template` populated, and does **not** add the connector's hosts to
  `network.allow_hosts`. Reachability rides the inject entry itself (supported
  by `crates/engram-egress-proxy/src/dns.rs`), so a failed boot mint leaves the
  upstream unreachable instead of opening an unauthenticated bypass.
- **Multi-connection conflict detection:** Generalize `matchersOverlap` (moved
  out of `google-policy.ts`) so any two connections targeting the same host with
  overlapping `(method, path)` matchers are rejected at compile time.
- **Connector status:** A federated connector reads `"available"` if the
  deployment lacks a public HTTPS issuer or any required setting is unset;
  otherwise `"connected"` (for singleton connectors) or derived from enabled
  connections (for named-connection connectors).

#### Generalized `settings` and `connectionModel`

- Add `connectionModel?: "singleton" | "named"` to `Connector` (default
  `"singleton"`).
- Extend `ConnectorSetting.kind` from `"host"` to `"host" | "hosts" | "string"`,
  with optional `required` (default `true` when no `default` is set) and
  `pattern` (validated regex string for `"string"` fields).
- Store all connection configuration in `integration_connection.config` as
  validated non-secret JSON. At session launch, `task_session.integration_connections`
  captures the immutable snapshot, including resolved federated config, so the
  broker never depends on mutable rows after boot.

### 4. Coordinator routing and direct orchestrator server-side ops

#### Removing `if provider == "gcp"` from the coordinator

`engram-egress-proxy`'s refresh call (`POST /hosts/:id/sessions/:sid/inject/refresh`)
sends only `(session_id, mint_source)` — not `header_template`. Existing live
sessions with `CredentialMintSource::Connection` store `header_template = "{}"`
and expect a pre-rendered header value (`"Bearer <token>"`) on refresh, whereas
declarative connectors keep their real `header_name` and `header_template` and
expect the **raw token** on both boot and refresh (the exact reason
`OauthConnector` and `OauthUser` exist as distinct variants in
`crates/engram-core/src/types/integration.rs`).

To support custom headers/templates cleanly without breaking live sessions
during a rolling deploy:

1. Append a trailing variant to `CredentialMintSource` (with the standard
   bincode `WIRE_VERSION` bump and golden-byte test in `wire_golden.rs`):
   ```rust
   Federated {
       connection_id: String,
       provider: String,
   }
   ```
2. In `crates/engram-coordinator/src/session_boot.rs`:
   - For `CredentialMintSource::Federated`, both `resolve_inject_entries` and
     `refresh_inject_header` call `mint_remote_connection_credential` and return
     the **raw token**; `EgressInjectEntry` keeps `inj.header_name` and
     `inj.header_template` (identical to `OauthConnector` / `OauthUser`).
   - Delete `if provider == "gcp"` from the `CredentialMintSource::Connection`
     arm: add `IntegrationBroker::has_local_provider(provider)` (true for
     registered Rust mint engines such as `github`) and route any non-local
     legacy `Connection` entry to `mint_remote_connection_inject_header`
     (pre-rendered `Authorization: Bearer <token>`), keeping already-running GCP
     sessions refreshable across the roll.
3. In `crates/engram-coordinator/src/api/host_http.rs`:
   - Accept both `CredentialMintSource::Federated` and legacy
     `CredentialMintSource::Connection` for non-`"api"` host-only credential
     purposes (such as Cloud SQL tunnels).

`engram-host-agent`, `engram-egress-proxy`, `engram-egress-proxyd`, and
`engram-agentd` need zero behavioral changes; the existing refresh rail
automatically refreshes `Federated` entries for every connector.

#### Direct orchestrator execution for `TestConnector`, `TestConnection`, and `run-op.ts`

Federated connectors hold no org secrets; the orchestrator already owns
`integration_oidc_key` and performs the token exchange.

- **`TestConnector` and `TestConnection`:** Run the federated exchange directly
  in the orchestrator. When the connector defines `test.path`, issue one
  bounded, no-redirect HTTPS probe to `https://<host><test.path>` with the
  rendered inject header, validate HTTP status and JSON `ok !== false`, and
  discard the token. For `subjectScope: "profile"`, accept an optional
  `profile_id` on the test RPC so an admin can test against a granting profile;
  reject cleanly if omitted.
- **Server-side ops (`orchestrator/src/integrations/run-op.ts`):** For
  `credential.source === "federated"`, permit `subjectScope === "connection"`
  directly in-process (both Mode A request execution and Mode B bearer
  resolution with real `expiresAt`) and reject `"session"` / `"profile"` scopes
  cleanly.
- **Zero coordinator changes** in `integration_op.proto` or `integration_ops.rs`.

### 5. Retiring the `ConnectionProvider` one-off

With generic federated auth, generalized `ConnectorSetting`, and
`connectionModel: "named"` on `Connector`, Google Cloud no longer needs a
parallel integration system:

| Surface | Before (GCP one-off) | After (Unified) |
| --- | --- | --- |
| OIDC discovery + JWKS | `routes/google-oidc.ts` (61 LOC) | `routes/oidc.ts` (~75 LOC, includes temporary legacy alias) |
| JWT signing + exchange | `integrations/google-wif.ts` (383 LOC) | `integrations/oidc.ts` + `federated-exchange.ts` (~220 LOC, generic) |
| Coordinator routing | `if provider == "gcp"` in `session_boot.rs` | `CredentialMintSource::Federated` (raw token + template) + `has_local_provider` fallback for legacy `Connection` |
| Provider seam | `integrations/providers/*` (557 LOC) + `google-policy.ts` (428 LOC) | Declarative `gcp.json` connector + ~150 LOC narrow GCP extension (impersonation, Cloud SQL tunnel, GCE metadata, denylist, setup script) |
| Proto + RPC codec | `GoogleCloudConnectionConfig`, `PROTO_CONFIG_BY_PROVIDER`, `GetGoogleCloudSetup` | Generic `config_json` on `IntegrationConnection` + generic `GetConnectionSetup` (returns Issuer, Audience, Subject, JWKS URI, and optional provider script/Terraform) |
| Web UI | `GoogleCloudConnections.tsx` (773 LOC) + `GoogleCloudSetupPage.tsx` (365 LOC) + hardcoded branch in `IntegrationDetail.tsx` | Generic `NamedConnectionsPanel` + `OidcFederationSetupCard` shared by custom federated connectors, GCP, and future cloud connectors |

## Security Model and Invariants

- **No arbitrary `sub` values.** `subjectScope` is a closed enum; subjects are
  computed solely from trusted server IDs (`sessionId`, `connectionId`,
  `profileId`).
- **No secrets stored for federated connectors.** `integration_connection.config`
  and `connector.config` hold non-secret parameters only; signing keys remain
  KEK-sealed in `integration_oidc_key`.
- **Session-lifetime enforcement.** The internal broker
  (`POST /internal/v1/integrations/credentials/mint`) continues to verify live
  control-plane session status and evicts cached tokens when a session ends.
- **Fail-closed egress and SSRF defense.** `tokenUrl` is HTTPS-only,
  redirect-free, and IP-filtered against private/metadata ranges; neither
  `tokenUrl`'s host nor federated API hosts are added to `network.allow_hosts`.
- **Immutable launch snapshots.** Editing or disabling a connection blocks new
  sessions without mutating or breaking active sessions mid-flight.

## Rollout and Rollback Safety (Expand, then Contract)

Every phase is safe across rolling deploys and rollbacks:

1. **Expand proto and routes first.** Add `config_json` alongside
   `google_cloud` on `IntegrationConnection` / `CreateConnectionRequest` /
   `UpdateConnectionRequest`, add generic `GetConnectionSetup` alongside
   `GetGoogleCloudSetup`, and mount `/api/v1/oidc` alongside
   `/api/v1/integrations/google-cloud/oidc`.
2. **Preserve existing GCP connections.** A one-time backfill sets
   `legacyGoogleOidcIssuer: true` on pre-existing `gcp` rows so their live WIF
   pools keep working with zero operator action during the upgrade.
3. **Clean coordinator↔host wire evolution.** Appending trailing
   `CredentialMintSource::Federated` follows the standard `WIRE_VERSION` roll
   path (same as `OauthConnector` and `OauthUser`), while existing live GCP
   sessions carrying `Connection` continue refreshing with pre-rendered
   `Authorization: Bearer` headers until they complete.
4. **Contract in a tracked follow-up.** Legacy compatibility shims
   (`/api/v1/integrations/google-cloud/oidc`, `legacyGoogleOidcIssuer`,
   `GoogleCloudConnectionConfig` proto fields, and `GetGoogleCloudSetup`) are
   removed once deployed builds and existing GCP WIF pools have rolled over
   (tracked in #1847).

## Phased Implementation Plan

1. **Phase 1 — Generic OIDC issuer, exchange engine, and coordinator routing**
   - Extract `oidc.ts`, `federated-exchange.ts`, and `routes/oidc.ts` (with
     legacy GCP issuer alias, IAP public paths, and Helm example update).
   - Add `engrams_session` and `engrams_profile` claims; thread `profileId` into
     `MintIdentity` in `connection-credential-broker.ts`.
   - Rewrite `google-wif.ts` exchange onto `federated-exchange.ts`.
   - Add `CredentialMintSource::Federated` (with `WIRE_VERSION` bump and
     `wire_golden.rs` pin) and replace `if provider == "gcp"` in
     `crates/engram-coordinator/src/session_boot.rs` with `has_local_provider`.
2. **Phase 2 — Declarative `credential.source: "federated"` on `Connector`**
   - Extend `Connector` (`credential.source: "federated"`, `connectionModel`,
     `ConnectorSetting.kind: "host" | "hosts" | "string"`, `{settings.X}`
     interpolation, generalized overlap detection).
   - Wire `connection-credential-broker.ts`, `connectorStatus`, `TestConnector`
     / `TestConnection` (with optional `profile_id`), and `run-op.ts`.
   - Add the generic **OIDC Federation Setup** card to the web UI and add a
     sample Entra ID custom connector JSON in `orchestrator/src/connectors/samples/`.
3. **Phase 3 — Unify GCP onto `Connector` and retire one-off UI/provider code**
   - Add `gcp.json` + narrow GCP extension (impersonation, Cloud SQL tunnel,
     GCE metadata, denylist, setup templates); remove `integrations/providers/*`,
     `google-wif.ts`, and `PROTO_CONFIG_BY_PROVIDER`.
   - Expand `integration.proto` with `config_json` and `GetConnectionSetup`, and
     replace `GoogleCloudConnections.tsx` / `GoogleCloudSetupPage.tsx` with the
     generic named-connection and setup components.
4. **Phase 4 — Contract (#1847)**
   - Remove the legacy `/api/v1/integrations/google-cloud/oidc` route,
     `legacyGoogleOidcIssuer`, `GoogleCloudConnectionConfig`, and
     `GetGoogleCloudSetup` after live deployments and GCP WIF pools migrate.

## Testing Strategy

- **Orchestrator unit & security tests:**
  - `oidc.ts`: discovery document, JWKS publication, key rotation overlap,
    `subjectScope` derivation (`session`, `connection`, `profile`), and full
    claim emission.
  - `federated-exchange.ts`: RFC 7523 `client_assertion` (Entra payload shape)
    and RFC 8693 `token_exchange`, HTTP error handling, SSRF rejection (HTTP,
    credentials in URL, redirects, loopback/private/metadata IPs).
  - `registry.ts`: `parseConnector` validation for `source: "federated"`,
    `{settings.X}` resolution, rejection of `tokenUrl` host in `injects`,
    fail-closed `network.allow_hosts` exclusion, and cross-connection overlap
    rejection.
  - `connection-credential-broker.ts`: connector-backed federated minting,
    `profileId` claim/subject propagation, session-end eviction, and snapshot
    immutability.
  - `rpc/integration.ts` and `run-op.ts`: `TestConnector`/`TestConnection`
    (including `profile_id` validation for `profile` scope) and direct
    `connection`-scoped server ops.
- **Coordinator Rust tests:**
  - `session_boot.rs`: `CredentialMintSource::Federated` routes to the remote
    broker and returns the raw token on both boot and refresh while keeping
    `inj.header_name` / `inj.header_template`; `github` stays on the local mint
    engine even when unconfigured; legacy `Connection` remote entries still
    refresh with pre-rendered `Authorization: Bearer`.
  - `engram-protocol/tests/wire_golden.rs`: bincode golden round-trip for
    `CredentialMintSource::Federated`.
- **Web tests:**
  - Generic named-connection CRUD and OIDC setup display for both GCP and a
    custom Entra federated connector.
- **Staging smokes:**
  - Real Microsoft Entra ID Federated Identity Credential exchange (`connection`
    and `profile` scopes) from a live microVM session.
  - Existing and newly created Google Cloud WIF connections (REST, gRPC, and
    Cloud SQL tunnel) verifying zero regression.

## Alternatives Considered

- **Add a new `oauth.grant` in the coordinator's sealed OAuth store.**
  Rejected: coordinator `oauth_credentials` stores long-lived or proactively
  refreshed org-wide tokens in Postgres. Federated credentials hold no secret at
  rest, bind per-session and per-profile audit claims at mint time, and depend
  on the orchestrator's OIDC signing keys and immutable session snapshot.
- **Route federated `TestConnector` and `run-op.ts` through coordinator `IntegrationOpService`.**
  Rejected: it would add a round-trip from orchestrator → coordinator →
  orchestrator broker with new proto and Rust code for no security gain, because
  the orchestrator already holds the OIDC signing keys.
- **Allow arbitrary `sub` templates on connectors.**
  Rejected: any admin-uploaded connector or profile could mint a JWT matching
  another connection's or profile's trust policy.
