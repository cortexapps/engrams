# ADR 0130: Integration identity and native MCP authorization

Status: Proposed (2026-12-14)

Builds on [sealed OAuth credentials](0106-first-class-oauth-credentials.md),
[user credentials](0115-user-scoped-integration-credentials.md),
[federated credentials](0127-generic-federated-credentials.md) and
[MCP integrations](0129-mcp-integrations.md).

## Context

A profile can give a session access to Linear through GraphQL, MCP, or
both. A person can authorize the MCP server directly. A scheduled job
can use a service account. The two endpoints can require different
issuers, scopes and token audiences. A single connected flag on Linear
cannot tell us whether either launch will work.

Today the coordinator looks up OAuth credentials by subject kind, subject
ID and provider. The redirect flow derives its PKCE verifier from a client
secret. A public OAuth client has no such secret. The session compiler
also interprets a user grant differently for a programmatic launch under
ADR 0115. Adding another provider flag would leave these constraints in
place for custom connectors and named connections.

## Decision

Use one authorization model for built-in and custom connectors. ADR 0129
owns tool grants, transport, filtering and harness configuration. This
decision owns identity, endpoint credentials and their lifetime. Neither
OAuth scope nor successful tool discovery grants a session any powers.

### Separate the caller, the upstream identity and the credential

- The caller is the authenticated principal that starts the run. Verify
  permission to use the profile and connection before resolving credentials.
- The profile selects a named connection and either personal or organization
  ownership. All grants for that connection must agree.
  A shared organization credential can represent a consenting human upstream.
  Show the actual upstream account when the provider identifies it.
- An endpoint declares which authentication methods it supports. A binding
  records the selected method and the authority to use it for one identity
  and resource. Client registration identifies Engrams to the issuer. It
  does not establish a binding or grant access to an account.

| Selection | Interactive run | Unattended run |
| --- | --- | --- |
| Personal | Use the authenticated member's binding. | Reject the launch. |
| Organization | Use the shared binding approved by an administrator. | Use the same binding if the automation has permission. |
| Public endpoint | Require no binding. | Require no binding. |

Public access is an endpoint property. It needs no identity selector.
Profile powers, resource limits and public MCP gates still apply. Local
stdio needs bindings only for its outbound authenticated API requests.

For new grants, require every selected binding by default. Reject launch
before boot if any required binding is absent, revoked or incompatible.
If a profile explicitly permits omission, remove the entire connection
before deriving capabilities, network rules, tools, bundles and snapshots.
Report the omission and the reason. Never substitute a different subject,
method or endpoint. A transient infrastructure error fails the launch.

An automation selects an organization connection explicitly. A schedule
owner, task creator or webhook payload cannot supply personal authority.
A provider that only offers user consent can still support automation if
it permits offline access. An administrator signs in with a dedicated
account and approves shared use. Warn that all authorized runs act as
that account. Reconnect if the provider withdraws access. A service token
or client credentials grant can serve the same purpose. Machine access
is an authentication method, never a third ownership scope.

This decision covers session launches. Direct MCP automation actions
are outside its scope.

### Resolve once per launch

1. Normalize the connector into endpoints, operations and supported
   surfaces. An operation names its target and the surfaces that use it.
   A CLI command can use an MCP operation. Stdio can require an API.
   Neither case needs a provider-specific compiler branch.
2. Resolve grants by connection ID. Check surface, powers, constraints,
   capability overrides and the authenticated caller. Resolve the settings
   of that specific connection. Reject conflicting server names or
   indistinguishable requests that require different credentials.
3. Select the identity and required bindings for each active connection.
   Validate the resource, issuer and granted scopes for every endpoint.
   For Both, require all selected operations to be usable. An MCP token
   must never reach a GraphQL endpoint by virtue of a shared provider.
4. Project one immutable plan into the egress policy, CLI and MCP
   descriptors, tool visibility, bundle mounts and launch snapshot.
   Only the coordinator resolves sealed values. The host receives the
   headers it needs. The guest receives no real credentials.

Use the same endpoint and binding checks for test, discovery and launch.
These actions have different callers and permissions. Only administrators
can publish tools. Discovery can use an authorized organization
binding, or the administrator's own personal binding. It cannot borrow
another member's token. A draft cannot redirect a saved binding to a new
destination. Save and validate the target before managed authorization.
Bound discovery to initialization and listing. Require review of exact
tool names before granting them.

### Native HTTP MCP authorization

Follow the [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
Keep consent in the control plane. The harness never owns the OAuth flow.

1. Start from the configured HTTPS endpoint. Discover protected resource
   metadata through a Bearer challenge or the RFC 9728 well-known URLs.
   Verify the resource covers the configured endpoint. Keep the exact
   request path and query for host enforcement. Discover authorization
   server metadata and verify the returned issuer exactly. Require an
   approved issuer when several are available.
2. Validate each metadata, registration, authorization, token, revocation
   and resource URL independently. For server requests, reject private,
   local and special addresses, pin the validated address, verify TLS
   for the original host and refuse redirects. Bound bytes, time and
   retries. Send no existing credentials during metadata discovery.
   A change of issuer, resource or trusted endpoints requires review.
3. Use a configured client if present. Otherwise prefer a Client ID
   Metadata Document when the issuer supports it. Serve public metadata
   at a stable HTTPS URL with exact redirect URIs. Permit RFC 7591
   dynamic registration only for approved issuers that support it.
   Reuse the registration within its organization, issuer and client
   configuration. Seal any secret and registration management token.
   Offer manual registration when automatic setup is unavailable.
4. Use authorization code with PKCE S256. Store a random verifier sealed
   with a short-lived, single-use flow. Bind state to the initiating
   browser session, organization, subject, connection revision, issuer,
   client, redirect URI, resource and requested scopes. Recheck authority
   on callback. Verify the response issuer when supported and use distinct
   redirect URIs per issuer otherwise. Reject replay and expired flows.
5. Send the canonical resource indicator on authorization and token
   requests. Validate token type, expiry and granted scope before storing
   the result. Keep the client and token tied to the selected resource.
   Request additional consent when more scope is necessary. Never retry
   a write automatically after an authentication failure.

### Machine access and existing methods

Support the [MCP OAuth client credentials extension](https://modelcontextprotocol.io/extensions/auth/oauth-client-credentials)
when the issuer and resource support it. Require a provisioned confidential
client. Authenticate with a sealed client secret or a signed assertion
using a registered key. Bind assertions to the token endpoint and use a
short expiry and unique ID. Obtain a new access token before expiry.
A client ID and secret for an authorization code flow do not establish
support for the client credentials grant.

Keep static headers, service tokens, installation tokens, federation and
existing OAuth methods available for compatible endpoints. A provider
adapter can declare an existing method valid for a second resource only
with documented provider support and a verified call. Never forward a
native MCP access token to another resource. Keep profile-bound federation
unavailable for discovery without the required profile context.

### Storage, refresh and revocation

Add binding and registration records to the existing sealed credential
infrastructure. Keep the old provider lookup intact for legacy readers.
Use a stable binding ID and enforce uniqueness within organization,
connection, endpoint, subject kind and subject ID. Record the method,
resource, issuer, client reference, scopes, status and authority revision.
Use a separate token generation for refresh. Do not store raw tokens in
profiles, snapshots, client responses or logs.

Serialize refresh per binding across replicas with a bounded lease.
Atomically replace rotating refresh tokens. A stale result cannot overwrite
a newer generation or revive a revoked binding. On disconnect, invalidate
local authority first, stop host use and refresh, then attempt upstream
revocation where supported. Track failures. If a host cannot confirm
invalidation, report pending revocation and limit use with expiring host
leases. Fail closed when the lease expires. Require reconnection after
a terminal grant failure. Limit retries on transient failures.

Freeze the selected binding IDs, authority revisions, operations and
destinations in the launch snapshot. Children, queued boots, restore and
teleport must check the original authority again. Token rotation can
continue. A new account, changed target, lost membership or replacement
binding cannot silently change an existing session. Preserve historical
hashes when no new fields are present.

### Product behavior

- Settings shows configuration readiness separately from account status.
  A personal-only connector can be enabled without an organization token.
  Members see Connect for their own account. Administrators can configure
  multiple shared accounts and their authentication methods.
- Show the profile's surface, identity, required access and missing
  bindings before launch. Show the effective identity and omitted
  integrations in the session and automation history. Audit the caller,
  subject, connection, endpoint and outcome. Exclude secrets, arguments
  and response bodies.
- For Linear, offer native MCP consent without requiring a GraphQL app
  when automatic client setup works. CLI keeps its existing GraphQL setup.
  Both shows each requirement. For Datadog, keep profiling CLI and native
  MCP on the same exact tool rules. Verify each credential method against
  the intended endpoint before offering it.

## Deployment and rollback

1. Introduce endpoint contracts and additive storage readers first.
   Keep legacy profiles on ADR 0115 semantics, including organization
   credentials for programmatic launches and omission for unavailable
   personal credentials on human launches. Require explicit review to
   convert them. Preserve selections on unrelated old-client edits.
   Reject ambiguous edits that would erase a binding.
2. Introduce the shared resolver before OAuth writers. Use a versioned
   policy that incompatible readers refuse. An ignored optional field
   could select organization authority. Verify admission, stored replay
   and host renewal with mixed versions. Keep writes disabled until all
   serving readers and the rollback release enforce the new semantics.
3. Enable registration, consent and machine minting for a canary. Then
   enable authoring and provider adoption. Stopping new writes must leave
   refresh, revocation and enforcement available for existing sessions.
   Do not roll back past the compatible release while dependent data
   exists. Retire the legacy translation only after reviewed conversion
   and the rollback window.

## Alternatives

A separate MCP credential store would duplicate refresh and revocation
and split the audit history of one connection. A provider-wide token
would conflate resources and named accounts. Inferring identity from a
CLI or MCP selection would make changing a tool surface change authority.
Reject all three.

## Acceptance

- Test two connections to one provider, two members, a shared account,
  a machine and a public endpoint. Cover interactive, API key, scheduled
  and webhook launches. Verify missing credentials never
  widen access. Check legacy behavior separately.
- Exercise public and confidential clients, registration reuse, malicious
  metadata, callback replay, issuer mismatch, insufficient scope, token
  rotation races, disconnect and host lease expiry with controlled servers.
- Check real Postgres and simulator behavior, old-client updates, mixed
  readers, snapshot replay and rollback. Verify both harnesses with the
  shared VM fixture from ADR 0129.
- Demonstrate a personal Linear MCP call, an unattended machine call to
  a supporting server, custom connector setup and existing CLI workflows.
  Record the implementation commits and canary results before acceptance.

## Implementation and verification

The implementation uses the existing coordinator credential store.
The orchestrator migrations add account slots, browser consent state and
public registration IDs. Organization ownership is local to the deployment.
A personal slot includes the authenticated member. The host receives a
revision and an endpoint. It cannot select a different account at renewal.

| Change | Commits |
| --- | --- |
| Identity contract and operation resolver | `169464065`, `31954c18d` |
| Account storage and trusted metadata | `4a38f26ad`, `d813e4320` |
| Sealed consent, refresh and browser routes | `0d5279d3a`, `02672e14b` |
| Discovery and provider setup | `ae2408efc`, `9804f3972`, `c10d33c4a`, `793eeb846` |
| Machine and named accounts | `b33fb877f`, `d2b449a60` |
| Revocation, restore and launch identity | `57c65a830`, `c5b6d7de8`, `6bb5c1f93`, `9f646366a` |
| Confidential consent clients | `d217340b7` |

The local Linear check used personal consent and public client registration.
The issuer advertised no client credentials grant. The account API rejected
signed-out requests, cross-origin changes and a personal machine grant.
The public discovery check returned three tools. Postgres tests cover
independent named slots, concurrent publication, callback replay and revoked
revisions. See [the VM check](0129-mcp-integrations.md#restore-and-provider-checks).

### Limits before acceptance

- Automatic registration supports public clients. Provision confidential
  clients manually. Record the approved token endpoint and an organization
  secret name. A coordinator must confirm the selected authentication
  method before the browser can start confidential consent.
- Native bindings are required. Optional omission remains a legacy API
  behavior. Account status identifies ownership and method. It does not
  verify an upstream display name.
- Disconnect invalidates the source of new leases. A host can use the
  previous lease until expiry. New launches and children check the local
  membership record. A worker scans for deleted and banned members every
  30 seconds and retries failed revocations. The lease limit starts when
  coordinator revocation succeeds. A control plane outage can delay it.
  Organization accounts remain available when the consenting member leaves.
- Complete the live machine, confidential consent and provider checks.
  Exercise rollback and mixed readers before enabling production writes.

Commit `189ec88ff` adds membership checks and retries revocation. The
Postgres test bans a member, simulates a failed disconnect and deletes
the member. The retry retires the personal account and retains the
organization account. Commit `6142e9c92` checks an unattended launch
against Postgres and tests the machine form with local issuer responses.
The cases cover Basic, POST, a signed assertion and a consent-only issuer.
The Datadog CLI tests use a local HTTP server. These results do not
establish that a particular upstream machine client is provisioned.

### Credential boundaries and recovery

Only the user harness subject can enter the guest credential channel.
Admission and persisted session access enforce the same rule. A native
account requires an exact endpoint and an expiring API lease. The daemon
refuses a missing expiry during registration and replay. A restored expired
lease must renew before use.

The profile store prefixes a reviewed operation with `v1/` and records
its surface and endpoint credential types. The old operation grammar
rejects the slash. A new reader checks the version and the saved authority
before it projects a policy. A change from native consent to a public
endpoint or an API credential requires removal and review of the grant.
Ordinary legacy grants keep their original encoding.

Before either grant RPC, schedule the new revision for retirement. Publication
cancels that retirement and schedules the previous revision in one database
transaction. A lost response or a failed publication leaves the new revision
scheduled. A worker fences expired publications before it contacts the
coordinator. Deleting a named connection transfers its revisions to the same
queue. Unused pending slots expire after 30 minutes without a live consent.

Roll out the additive schema and readers everywhere before enabling account
writes. Keep a rollback build with the profile decoder, cleanup worker, lease
checks and snapshot reader. A rollback to an older build can deny launches.
It cannot safely maintain the retirement queue. Leave both decisions proposed
until the mixed-fleet and provider checks pass.

### Execution identity and account lifecycle

A personal grant requires an interactive member. A human-owned API key
can select that member's harness credential but cannot use personal MCP
consent. Organization consent and client credentials remain distinct ways
to authorize an unattended run.

The orchestrator checks active membership and connection status at launch
and on the internal credential broker. The coordinator checks that broker
before issuing access or refreshing an MCP token. A refresh claim uses the
credential version. Disconnect denies new leases and waits for an active
exchange to publish the rotated token before upstream revocation. Failed
revocation can retry after local invalidation.

Migration 0106 reserves a client registration for two minutes. First consent
uses a 30-second RPC deadline. Only the current reservation can publish a
client ID. A process failure after issuer registration and before publication
can still leave an unused client at the issuer.

### Destination approval and renewal

Migration 0107 stores one approved OAuth destination per connector target.
An administrator reviews the resource, issuer and authorization, token,
registration and revocation URLs before the first grant. A changed URL
requires a new review. A stale review cannot replace a later approval.
The coordinator compares fresh metadata with the approved destination
before registration or a grant. The callback checks the approval again.
Existing grants retain the endpoints sealed into their original revision.

Consent reserves the account before contacting the issuer. A disconnect
invalidates the reservation, even while registration is in progress.
The refresh scanner advances past an ineligible page. An explicit issuer
failure releases the matching version and lease deadline. An interrupted
exchange retains the lease until it expires.

### Disconnect recovery

A failed disconnect keeps the account slot unavailable until the coordinator
confirms local revocation. If the issuer still needs cleanup, first record
a retirement job for the old revision. Only then release the slot. A new
connection uses a different revision. Machine grants require an expiry and
discard any refresh token because renewal authenticates the client again.
