# Built-in incident.io connector

Proposed for review on 2026-11-11.

## Intent

An engineer can use incident.io from an Engrams session to triage an incident,
find the responder on duty, and record an update when the profile permits it.
The same session can read incident.io AI Investigation findings, prior incident
context, and runbooks. The first release includes both the PagerDuty workflows
Engrams already supports and these incident.io workflows.

Example acceptance scenario. A responder asks for the on-call engineer, the
latest timeline, and the Investigation findings for a test incident. The
session returns each available result with its incident or source link. A
profile with incident write access can post an internal incident update or
resolve that test incident.

## Approaches

| Approach | Tradeoff |
| --- | --- |
| Native REST connector | Fits the PagerDuty setup and grants. Covers response and post-incident work available through the public API. Leaves out Investigation findings. |
| Hosted MCP alone | Covers Investigation findings and runbooks. Makes routine responder operations depend on the hosted tool catalog and managed MCP availability. |
| Native REST connector and managed hosted MCP | Uses the existing native connector model for response. Adds incident.io Investigation findings and runbooks through the managed tool path. Requires both paths to work in the same session. |

The selected approach is the native connector plus managed hosted MCP. AI
Investigation findings are a first-release requirement.

## Capabilities in v1

Grant names below are proposed Engrams permissions. They describe the full
operation that each grant authorizes. incident.io still enforces the API key
permissions for each request.

| Workflow | Path and grant | Behavior |
| --- | --- | --- |
| Find and inspect incidents | REST, `incidents:read` | List and filter incidents, fetch by reference or ID, and read severity and status definitions. |
| Declare an incident | REST, `incidents:create` | Create an incident with the visibility and mode the vendor permits. This includes invite-only creation if the key permits it. The grant description must disclose this. |
| Update or resolve an incident | REST, `incidents:write` | Edit an incident or post an internal incident update. Resolve using a valid incident.io status for that incident. This grant covers the fields the approved routes accept and the credential permits. |
| Acknowledge a page | REST, `escalations:respond` | Acknowledge a specific escalation through the response endpoint. An API key responds as a service actor. This endpoint also permits snooze with the same vendor permission. The grant description must disclose both operations. |
| Find on-call coverage | REST, `oncall:read` | List schedules, read the effective schedule entries after overrides, and look up escalation paths, escalations, and responders. |
| Look up services and owners | REST, `catalog:read` | Read catalog types and entries through the current v3 API. Use the incident.io organization's catalog configuration to identify its services and owners. |
| Read incident history | REST, `incident_history:read` | Read alerts attached to an incident, timeline items, internal update history, follow-ups, and post-mortem documents and content. Use the current follow-ups API. |
| Read AI Investigation findings | Managed MCP, reviewed `incident_show` | Call the tool with the incident ID and `include: ["investigation"]`. Show available findings with upstream attribution. The grant also authorizes incident details and any history the same tool exposes to the connection. Report missing findings, missing entitlement, and authorization errors as distinct outcomes when the provider response distinguishes them. |
| Find incident.io runbooks | Managed MCP, reviewed `document_search` and `document_show` | Search and read documents available to the incident.io connection. Use REST incident history for prior incident context. |

An admin selects the read grants. Incident creation, incident updates, and
escalation response each require a separate opt-in grant. Public status page
publishing, schedule changes, starting new escalations, and starting or steering
Investigations are out of scope. The provider may run its configured workflows
or send notifications after an approved write.

Reading existing private incident content is out of scope. An approved
invite-only creation can return its own result. Webhook triggers are a follow-up
that needs its own setup and delivery tests. The first release uses inline
findings. Full Investigation archives need a result format beyond the bounded
text and structured data supported by the managed MCP path.

## Connect and grant access

- Show an incident.io entry under **Incident management** in the built-in
  catalog. Use the existing injected-credential controls for its default REST
  connection, including API key setup, test, and replacement. Use
  `GET /v1/identity` for the credential test. Treat a successful authenticated
  response as proof of authentication only. Prove operation permissions with
  real calls in acceptance tests.
- Offer a link from that entry to set up the managed MCP connection with the
  fixed incident.io endpoint. Use the existing endpoint approval, connection
  controls, discovery, review, and publication. Configure the default REST
  connection and named MCP connection independently. Reuse existing connection
  records and status surfaces.
- The admin selects the REST grants and the named MCP connection explicitly
  in a profile that needs both. Setup instructions ask the admin to verify both
  credentials belong to the same incident.io organization in the provider
  dashboard and give the MCP connection a name that identifies the account.
  Use the full incident ID when passing a reference from a REST result into
  the findings tool. An unavailable lookup must be visible in the session.
  The admin's profile selection determines the MCP connection for the session.
- Use a scoped organization API key for REST. Use a separate read-only
  organization API key for MCP. This is the proposed v1 credential model.
  Qualify it against a real incident.io account with Investigations enabled.
  If the service key cannot read findings with the required scope, bring that
  result back for design review. Read-only OAuth with a dedicated incident.io
  account is the next option. The managed MCP OAuth connection is shared with
  organization sessions. It does not act as the launching Engrams user.
- Document the provider key permissions and require a key without access to
  existing private incidents for each path. The profile selects operations, while
  incident.io decides which records the credential can see. Confirm this
  with a known private fixture on both paths before release. Test the effect of
  the separate creation grant on the vendor's supported visibility choices.

## Native REST execution

Use the built-in connector registry and existing egress credential injection.
The only REST host is `api.incident.io`. Seal the key in the organization
secret store and inject it as a bearer credential at the proxy. The guest CLI
receives a placeholder. Add explicit method and path rules for the operations
in the table. Disallow unlisted endpoints and HTTP methods, including when
a session uses the CLI's raw API command.

First qualify the vendor's pinned `inc` binary for the architectures supported
by the shared integrations CLI bundle. Verify that its API requests use the
session proxy with a placeholder key, that it works without a local login,
and that its retry behavior is suitable for permitted writes. If it fails these
checks, use a small shell wrapper like `pd` for the approved operations. Both
options use the same network grants.

The incident list and create operations share a path and use different
methods. The create, edit, update, and escalation response routes accept
multiple choices in the body. Use grant labels and narrow incident.io key
permissions that reflect those boundaries. The egress rules do not inspect
request bodies. For writes with a documented idempotency key, reuse the same
key when retrying the same logical operation. On an uncertain result for a
write without such support, report uncertainty and read the current provider
state before a retry.

## Investigation and document execution

Use the Engrams managed MCP worker for
`https://mcp.incident.io/mcp`. The operator approves that exact endpoint.
The session uses the existing managed tool binding for Claude or Codex. The
worker gets its MCP credential from the existing credential broker. Reserve
that key for MCP and keep it out of native secret injection.

The catalog is an allowlist. Review and publish only `incident_show`,
`document_search`, and `document_show` as reads, after checking their
descriptions and argument schemas. Grant only these reviewed tools to the
profile. The `incident_show` grant covers the readable detail returned by the
whole tool, including any supported history fields. Its description must
make clear that a profile can get this detail through MCP without a REST
history grant. Existing MCP catalog revision and binding rules apply when a key
is replaced or a reviewed tool changes.

The managed host policy must allow the native REST host for its approved
operations and block direct guest access to the managed MCP host. Prove the
two hosts and credentials can coexist with the external MCP authority and
alias conflict checks. Keep the existing conflict checks in force if the
operator configuration prevents this combination.

Investigation summaries, incident records, and runbooks are source data.
Preserve links and source attribution where the provider supplies them.
A response can give the agent context for a later action. It cannot grant
write authority. Keep results in the existing session data path with its
access and retention rules.

## Verification and release

| Gate | Required evidence |
| --- | --- |
| Native connector | The entry loads in the catalog. Credential testing and replacement work. The CLI works through the guest proxy. A read-only profile can list and fetch data. It cannot create, edit, resolve, or respond to an escalation. Each write grant permits only its own set of routes. Verify declaration visibility and the actor recorded for escalation response against test records. Calls to unlisted routes stay denied, and the real key never reaches the guest. |
| Incident.io data | A test session reads effective on-call coverage, service ownership, timeline and update history, follow-ups, and a post-mortem from known records. Confirm pagination where the provider returns paged data. |
| Managed MCP | A live session gets actual findings from a seeded Investigation and can find and open a known runbook. A session without the MCP grant cannot call the tools. The catalog excludes Investigation mutations and any other write. Check revoked credentials, a changed tool schema, an incident with no findings, a missing product entitlement, and private-record access. Confirm the tool grant's documented access to incident details with the REST history grant absent. |
| Combined session | A profile with both connections can read REST incident history and MCP findings for the same known incident. The combination works for Claude and Codex. Use VZ as the local check and Firecracker for production isolation. Confirm the managed origin stays blocked from the guest while REST succeeds through the proxy. |
| Release readiness | The managed external MCP runtime and operator publication must be available in the target deployment. Pass the applicable current-head CI gates. Verify a real incident.io organization has the necessary products, permissions, and test data. A mock server can verify the wiring. Release requires provider evidence for findings. |

Implement the native and managed portions in separate changes if helpful. Expose
the integration as complete when both are qualified. Keep the connector usable
for native triage when an upstream MCP call fails after session start. Report
that Investigation access is unavailable in the tool result. If a new session
requires an unavailable MCP binding, use the platform's existing failure
behavior. An admin can also provide a native-only profile for triage.

## Implementation boundaries

Use the [PagerDuty connector](../orchestrator/src/connectors/pagerduty.json),
[shared CLI bundle](../deploy/bundles/integrations-cli/build.sh), and
[connector registry](../orchestrator/src/connectors/registry.ts) as
the native reference. Use the external MCP runtime once it lands on the
implementation base. Reuse its existing reviewed catalog and credential
authority. The builder chooses the specific CLI release, fixtures, and
user-facing text after qualification. The design needs no new credential
store or generic execution path.

## Provider references

- [incident.io API and authentication](https://docs.incident.io/api-reference/introduction)
- [incident.io OpenAPI specification](https://api.incident.io/v1/openapiV3.json)
- [Official incident.io CLI](https://github.com/incident-io/inc)
- [Remote MCP tools and authentication](https://docs.incident.io/ai/remote-mcp)
- [incident.io webhook setup and private-resource behavior](https://docs.incident.io/api-reference/webhooks)
