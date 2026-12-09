# ADR 0127: Generic OIDC federated credentials and connector unification

Status: Accepted (2026-12-08)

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
2. Add the column `integration_connection.generic_oidc_issuer`
   (`boolean NOT NULL DEFAULT false`). The new build sets it to `true` on every
   connection it creates, default connections included. An ordinary
   `UpdateConnection` keeps the stored value. There is no backfill: an existing
   row keeps `false`.
3. One helper selects the `iss`. A connection mints with the legacy `iss` only
   when `provider == "gcp"` and the flag is not set. All other connections mint
   with `/api/v1/oidc`. The session snapshot carries the flag, so a snapshot
   written before this change (flag absent) keeps the legacy `iss`.
4. A Google Cloud WIF provider has one `issuer_uri`, so changing it in place
   breaks live sessions. To migrate, the operator adds a second provider to the
   pool with the new issuer, then updates the connection to name that provider
   and to set the flag. Live sessions keep their snapshot and the old provider.
5. Retire the legacy alias and the column in the contract phase, when no row
   has the flag unset and no live session holds a snapshot without it.

A config marker (`legacyGoogleOidcIssuer: true`) with a backfill is not safe:
Google Cloud config validation rejects unknown keys, so an old orchestrator pod
fails every Google Cloud mint during the roll and after a rollback.

A connection that the new build creates cannot mint on an older build, because
the older build always signs with the legacy `iss`. This applies to a rollback
and to old pods during the roll. A session that an older build creates for such
a connection has a snapshot without the flag, so it keeps the legacy `iss` and
its mints fail for its whole life, also after the new build serves again. A new
session corrects it. The older build also shows the legacy issuer in the setup
document of such a connection.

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
- One helper, `orchestrator/src/integrations/guarded-https.ts`, sends every
  request to an operator-supplied URL: the token exchange, the in-process
  `test.path` probe, and the `run-op.ts` probe. It uses `node:https` with a
  validating `lookup` callback, so the address that passes the check is the
  address the socket dials. It rejects private, loopback, link-local,
  cloud-metadata, and unspecified addresses, including IPv4-mapped IPv6 and a
  literal-IP host. It does not follow redirects, and it bounds the time
  (10 seconds) and the response size.
- The compiled policy never adds `tokenUrl`'s host to session
  `network.allow_hosts`, and `parseConnector` rejects a connector whose
  `injects` target the `tokenUrl` host. The check runs on the literal host at
  parse time and again after `{settings.X}` interpolation. A session with
  allow-all networking can still reach the host. That is accepted: the guest
  holds no assertion, so it cannot complete an exchange.
- Tokens, assertions, and exchange response bodies are never logged. An error
  carries the HTTP status and the OAuth `error` code only.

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
- `parseConnector` handles `"federated"` as an explicit third case at each
  branch on the credential source. A federated connector cannot also declare
  an `oauth` facet or a `userCredential`. `hosts: []` is valid when a
  `kind: "hosts"` setting supplies the hosts.
- The catalog reports `credentialSource: "federated"`; the web does not map it
  to `"inject"`.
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
  overlapping `(method, path)` matchers are rejected at compile time. The
  function gains intersection logic for plain path globs. Today it treats every
  glob without the `segment-path:` prefix as overlapping, which rejects most
  pairs of connectors.
- **Connector status:** A federated connector reads `"available"` if the
  deployment lacks a public HTTPS issuer or any required setting is unset;
  otherwise `"connected"` (for singleton connectors) or derived from enabled
  connections (for named-connection connectors).

#### Generalized `settings` and `connectionModel`

- Add `connectionModel?: "singleton" | "named"` to `Connector` (default
  `"singleton"`). The catalog entry already carries `connection_model`; the
  connector field feeds it.
- Extend `ConnectorSetting.kind` from `"host"` to `"host" | "hosts" | "string"`,
  with optional `required` (default `true` when no `default` is set) and
  `pattern` (validated regex string for `"string"` fields). Setting
  descriptors travel inside `Connector.config_json`; the proto has no message
  for them.
- A `"hosts"` value is stored as exact hostnames joined by commas, because
  stored settings are a string map. One helper splits the value and validates
  each hostname.
- Store all connection configuration in `integration_connection.config` as
  validated non-secret JSON. At session launch, `task_session.integration_connections`
  captures the immutable snapshot. The snapshot holds only the connection row
  today, so it gains the resolved federated block (settings interpolated) and
  the issuer flag. The broker never reads the mutable `connector` row after
  boot. A child session copies both fields from the parent's launch policy.

### 4. Coordinator routing and direct orchestrator server-side ops

#### Removing `if provider == "gcp"` from the coordinator

`engram-egress-proxyd`'s refresh call (`POST /hosts/:id/sessions/:sid/inject/refresh`)
sends `(session_id, mint_source, purpose)` — not `header_template`. The
orchestrator emits a `CredentialMintSource::Connection` entry with an empty
`header_name` and `header_template`; the coordinator sets the name and the
`"{}"` template at boot. These entries
expect a pre-rendered header value (`"Bearer <token>"`) on refresh, whereas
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
   - Boot and refresh share `mint_inject_header`. Its
     `CredentialMintSource::Federated` arm calls
     `mint_remote_connection_credential` and returns the **raw token**;
     `EgressInjectEntry` keeps `inj.header_name` and `inj.header_template`
     (identical to `OauthConnector` / `OauthUser`).
   - Delete the `if provider == "gcp"` test that follows the `match`: add
     `IntegrationBroker::has_local_provider(provider)` and route any non-local
     legacy `Connection` entry to `mint_remote_connection_inject_header`
     (pre-rendered `Authorization: Bearer <token>`), keeping already-running GCP
     sessions refreshable across the roll. A provider is local when it has an
     eager engine or a registered mint descriptor, so `github` stays local when
     its secrets are not configured.
3. In `crates/engram-coordinator/src/api/host_http.rs`:
   - The refresh route also serves host-only credential purposes (such as
     Cloud SQL tunnels) through its `purpose` field. For a purpose other than
     `"api"`, accept both `CredentialMintSource::Federated` and legacy
     `CredentialMintSource::Connection`.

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
  reject cleanly if omitted. The `profile_id` must name an existing profile
  that grants the connection. A test mint uses a fresh UUID as its session id
  and carries no `engrams_session` claim.
- **Broker:** A mint with `subjectScope: "profile"` fails when the session has
  no `profileId`.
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
- **Fail-closed egress and SSRF defense.** Every request to an
  operator-supplied URL is HTTPS-only, redirect-free, and dials only an address
  that passed the private/metadata range check; neither `tokenUrl`'s host nor
  federated API hosts are added to `network.allow_hosts`.
- **Legacy issuer is Google Cloud only.** No connection of another provider
  can mint with the legacy `iss`.
- **Immutable launch snapshots.** Editing or disabling a connection blocks new
  sessions without mutating or breaking active sessions mid-flight.

## Rollout and Rollback Safety (Expand, then Contract)

Every phase is safe across rolling deploys and rollbacks:

1. **Expand proto and routes first.** Add `config_json` alongside
   `google_cloud` on `IntegrationConnection` / `CreateConnectionRequest` /
   `UpdateConnectionRequest`, add generic `GetConnectionSetup` alongside
   `GetGoogleCloudSetup`, and mount `/api/v1/oidc` alongside
   `/api/v1/integrations/google-cloud/oidc`.
2. **Preserve existing GCP connections.** An existing `gcp` row keeps
   `generic_oidc_issuer = false` and the legacy `iss`, so its live WIF pool
   keeps working with zero operator action during the upgrade.
3. **Clean coordinator↔host wire evolution.** Appending trailing
   `CredentialMintSource::Federated` follows the standard `WIRE_VERSION` roll
   path (same as `OauthConnector` and `OauthUser`), while existing live GCP
   sessions carrying `Connection` continue refreshing with pre-rendered
   `Authorization: Bearer` headers until they complete.
4. **A build without the variant cannot read a policy that contains it.**
   The session policy is stored as JSON in Postgres and in each host's egress
   file. A coordinator or a host-agent without `Federated` cannot parse a
   policy that contains it: a resume fails, and a restarted host-agent skips
   the file. The rule is stated per release, because an operator upgrades a
   release at a time:
   - Phase 1 and Phase 2 can ship in one release. No federated connector
     exists before the upgrade, so no policy holds the variant until an
     administrator adds one on the new build. During the roll, a session with
     such a connector fails to start on a coordinator that is not yet
     upgraded.
   - Phase 3 changes an existing feature: a new Google Cloud session then
     carries the variant. It ships one release after the variant, so that a
     rollback of one release still reads every stored policy. A deployment
     that takes Phases 1 to 3 in one upgrade accepts two costs: a Google Cloud
     session created during the roll can fail to start on an old coordinator,
     and after a rollback the Google Cloud sessions created on the new build
     cannot resume.
   - The rollback floor for a deployment with a federated connection is the
     release that has the variant.
5. **Contract in a tracked follow-up.** Legacy compatibility shims
   (`/api/v1/integrations/google-cloud/oidc`, `generic_oidc_issuer`,
   `GoogleCloudConnectionConfig` proto fields, and `GetGoogleCloudSetup`) are
   removed once deployed builds and existing GCP WIF pools have rolled over
   (tracked in #1847).

## Phased Implementation Plan

1. **Phase 1 — Generic OIDC issuer, exchange engine, and coordinator routing**
   - Extract `oidc.ts`, `federated-exchange.ts`, `guarded-https.ts`, and
     `routes/oidc.ts` (with legacy GCP issuer alias, IAP public paths, and Helm
     example update).
   - Add the `generic_oidc_issuer` column and carry the flag in the session
     snapshot.
   - Add `engrams_provider`, `engrams_session`, and `engrams_profile` claims;
     thread `profileId` into `MintIdentity`.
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
   - Add generic `GetConnectionSetup` to `integration.proto`, the generic
     **OIDC Federation Setup** card, and a JSON import path in the custom
     connector dialog (the form builds `inject` connectors only).
   - Add a sample Entra ID custom connector JSON in
     `orchestrator/src/connectors/examples/` (`samples/` holds event fixtures).
   - Divergences from the plan, recorded after implementation:
     - `connectionModel: "named"` and `profile_id` on `TestConnection` move to
       Phase 3. A federated connector in Phase 2 has one connection, the
       provider's default, and `TestConnector` takes the `profile_id`.
     - The check that two integrations do not select different credentials for
       the same requests applies when one of them is federated. It applies to
       all connections in Phase 3, when Google Cloud joins the same compile
       path. Applied to all in Phase 2, it rejects profiles that work today.
       The check runs at session create. The entries of a Google Cloud
       connection are added after it until Phase 3, so it does not see them.
     - A `host` setting that is the whole host of `tokenUrl` names the token
       endpoint. It is not one of the connector's hosts.
     - A federated connection whose exchange does not resolve (a required
       setting has no value) gets no policy entry and no exchange in the
       session snapshot. The session starts without that credential.
     - A server-side operation (`run-op.ts`) signs, exchanges, and sends the
       request in the orchestrator, through the guarded client. The
       coordinator holds no secret for a federated connector.
     - A federated host is not added to the network allow list. The egress
       proxy resolves a host that has an inject entry.
3. **Phase 3 — Unify GCP onto `Connector` and retire one-off UI/provider code**
   - Add `gcp.json` + narrow GCP extension (impersonation, Cloud SQL tunnel,
     GCE metadata, denylist, setup templates); remove `integrations/providers/*`,
     `google-wif.ts`, and `PROTO_CONFIG_BY_PROVIDER`.
   - Expand `integration.proto` with `config_json`, and replace
     `GoogleCloudConnections.tsx` / `GoogleCloudSetupPage.tsx` with the generic
     named-connection and setup components. The web also reads the Google
     Cloud config in `useConnectorViews.ts`, `SessionProfileEditor.tsx`,
     `IntegrationsPanel.tsx`, and `profileIntegrations.ts`.
   - Add the issuer migration action for an existing connection.
   - Divergences from the plan, recorded after implementation:
     - The extension (`connectors/extensions.ts`, `connectors/gcp-extension.ts`)
       is larger than the estimate in section 5. The curated operation table,
       the policy compiler for it, and the setup templates are content that
       the connector JSON cannot express, so they moved into the extension
       unchanged. The seam is one interface with one implementation.
     - A stored Google Cloud connection keeps its flat config shape. The
       extension maps it to and from setting values, so a rollback to the
       previous release reads every row.
     - On the wire, `config_json` is `{"settings": {"<name>": "<value>"}}` for
       every named connector. The server still accepts and returns
       `google_cloud` until Phase 4.
     - A Google Cloud snapshot holds no resolved exchange, before and after
       this phase. The broker resolves the exchange from the built-in
       connector and the snapshot config. The snapshot shape does not change,
       so the Phase 2 build mints for a session that this build created (it
       uses its Google Cloud provider), during a roll and after a rollback.
     - A custom connector with `connectionModel: "named"` reads as a connector
       with one connection on the Phase 2 build. Do not roll back past this
       phase with such a connector in use.
     - The check that two integrations do not select different credentials
       for the same requests keeps its Phase 2 scope: one of the two is
       federated. Google Cloud entries are now compiled before the check. An
       entry of an extension is checked against federated entries only, which
       is the rule Google Cloud had: two Google Cloud connections, or a Google
       Cloud connection and a federated connector. A wider check would refuse
       profiles that start today, for example a Google Cloud grant beside a
       connector that injects a stored secret on the same host.
     - Startup makes no default connection for a named connector.
     - The coordinator and the host agent need no change. The metadata
       endpoint gives the guest a placeholder and the proxy injects the
       header, as for every federated connector. A tunnel mints through the
       refresh route, which accepts the variant since Phase 1.
     - The provider catalog reports `credentialSource: "federated"` for Google
       Cloud (before: `"mint"`).
     - Two wire fields serve the generic web. `CatalogCapability.requires_setting`
       names the setting an operation needs (the Cloud SQL operation needs the
       instance), so the web does not test an operation name.
       `GetConnectionSetupResponse.current_issuer` shows the issuer of a moved
       connection before the move, so an operator can add the new identity
       provider first.
     - The generic form asks for the full provider resource name and a host
       list. The Google form built the resource name from a project number
       and ids, and offered a list of Google APIs.
     - The extension refuses a credential purpose before the token exchange
       (`checkMint`), so a refused request sends nothing to the provider.
4. **Phase 4 — Contract (#1847)**
   - Removed: the `/api/v1/integrations/google-cloud/oidc` issuer and its
     routes, the per-connection issuer choice, the issuer move in the API and
     the web, the `GoogleCloudConnectionConfig` message and the `google_cloud`
     fields, `GetGoogleCloudSetup`, and the coordinator route that sent a
     `Connection` entry of a provider with no local engine to the
     orchestrator broker. The removed proto fields are `reserved`.
   - Precondition for a deployment: each Google Cloud connection is moved to
     the `/api/v1/oidc` issuer, and no session that can still run holds a
     snapshot from before its move or an egress policy from before Phase 3.
     Such a session loses its Google Cloud access when this phase deploys,
     because its snapshot names the identity provider of the removed issuer.
   - Divergences from the plan:
     - The column `generic_oidc_issuer` and the snapshot field
       `genericOidcIssuer` stay for one more release, and no code reads them.
       The Phase 3 build reads both, and both builds run during a roll and
       after a rollback. The column default is now `true` and each new
       snapshot holds `true`, so the Phase 3 build uses the `/api/v1/oidc`
       issuer for what this build writes. A row that was not moved keeps
       `false`, so a rollback gives it its issuer back. The next release drops
       the column and the field.
     - The response field `IntegrationConnection.generic_oidc_issuer` stays
       for the same release and is always `true`. A Phase 3 web client reads
       an absent field as `false` and then offers the issuer move, and the
       update it sends disables the connection.
     - The stored config of a Google Cloud connection keeps its flat shape.
       It is the extension's own format, not a compatibility shape.

## Commit chain

- Phase 1: #1878. Phase 2: #1879. Phase 3: #1880. Phase 4: #1847.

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
