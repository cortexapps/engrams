# Built-in incident.io Connector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give Engrams sessions the PagerDuty-equivalent incident.io workflows and access to real incident.io AI Investigation findings.

**Architecture:** Add a native HTTP connector using the same registry, egress credential injection, and CLI bundle as PagerDuty. Use a separately configured managed MCP connection for inline Investigation findings and runbooks. Verify both in the same session.

**Tech Stack:** Connector JSON, Bun, TypeScript, POSIX shell, curl, React, and the managed tool path for findings and runbooks. Test on VZ and Firecracker.

**Spec:** [Built-in incident.io connector design](incident-io-connector-design.md)

## Global Constraints

- Use the PagerDuty REST connector pattern for the native slice. The only REST host is `api.incident.io`.
- Use separate scoped organization API keys. Seal the REST key in the existing organization secret store. Reserve the MCP key for managed tool calls outside the guest.
- Use `https://mcp.incident.io/mcp` through a trusted server-side handler. Require endpoint approval, catalog review, profile grants, and session binding. Enforce the tool allowlist on every call. Exclude direct guest access and generic tool execution.
- Limit the MCP catalog to `incident_show`, `document_search`, and `document_show` as reads. Keep existing MCP binding and credential revision checks.
- An admin selects the read grants. Incident creation, incident updates, and escalation response each require a separate opt-in grant.
- Reading existing private incident content is out of scope. An approved invite-only creation can return its own result.
- The full v1 scope includes inline findings. The native trial needs only REST. Full Investigation archives, webhook triggers, and starting or steering Investigations are outside this release.
- Follow `AGENTS.md` for public text, scoped tests, and CI. Store provider credentials and live fixture evidence outside the repository.

## Review Focus

- List filters still work. An incident ID path rule rejects extra path segments and sibling endpoints. Task 1 pins both.
- A key accepted by the identity endpoint can still lack a workflow permission. The native trial verifies read permissions. Write tests require separate authorization.
- Effective on-call coverage includes overrides and can differ from the default rotation. Use distinct values in fixtures and check the effective entry in the trial.
- Discovery success can coexist with a missing entitlement or an empty Investigation. Tasks 2 and 3 check the corresponding session result.
- An upstream findings error after launch leaves the independent REST operations available. Tasks 2 and 3 verify this on the same session.

---

## File map and order

| Slice | Files | Responsibility |
| --- | --- | --- |
| Native REST | `orchestrator/src/connectors/incident_io.json`, `orchestrator/src/__tests__/connectors.test.ts` | Register the connector and test the grants compiled for the guest proxy. |
| Credential test | `orchestrator/src/rpc/integration.ts`, `orchestrator/src/__tests__/integration.test.ts` | Check the identity request and its result. |
| Guest CLI | `deploy/bundles/integrations-cli/bin/inc`, `deploy/bundles/integrations-cli/build.sh`, `deploy/bundles/integrations-cli/tests/test_incident_io.py` | Bundle the wrapper and test its invocation, credential placeholder, and write retry behavior. |
| Profile grants | `web/src/pages/settings/SessionProfileEditor.tsx`, `web/src/pages/settings/SessionProfileEditor.test.tsx` | Disclose the effects of each write grant before an administrator selects it. |
| Managed setup | `web/src/components/integrations/IntegrationDetail.tsx`, `web/src/components/settings/IntegrationsPanel.tsx`, `web/src/components/integrations/McpConnections.tsx` and the tests named in Task 2 | Link from the built-in detail to the existing approved-endpoint setup. |
| Managed composition | `orchestrator/src/__tests__/mcp-session-compiler.test.ts`, `orchestrator/src/__tests__/mcp-effect-result.test.ts` | Exercise both connectors in the same policy and verify result delivery. |
| Setup guide | `site/src/content/docs/docs/guides/connect-incident-io.md` | Document native credentials, grants, and a read-only check. Extend the guide when findings and runbooks qualify. |

Task 1 includes the native live trial and can ship independently. It needs
the built-in connector infrastructure and a test organization with API
access. Tasks 2 and 3 cover findings and runbooks. Their managed setup
steps describe the implementation where those controls are available.
They are independent of native setup, testing, and release.

### Task 1 — Add the native REST connector and CLI

**Consumes** the auto-loaded connector registry, `compileIntegrationPolicy`, and
the bundle used by `pagerduty.json` and `bin/pd`.

**Produces** provider `incident_io`, secret reference `incident_io.api_key`,
the `inc` executable, and `INCIDENT_API_KEY=x-engrams-managed` in the guest
environment for profiles with a grant. The CLI interface used in this plan is
`inc api METHOD PATH`, with repeated `--field name=value` for GET query
parameters and `--input -` for a JSON mutation body on stdin.

Use this allowlist. Each comma-separated path is a separate rule. Prefix each
pattern with `segment-path:` to exclude the query string and keep each `*`
inside a single URL segment. Confirm the list against the [provider OpenAPI
specification](https://api.incident.io/v1/openapiV3.json) on the implementation base.

| Grant | Method | Paths |
| --- | --- | --- |
| `incidents:read` | GET | `/v2/incidents`, `/v2/incidents/*` |
| `metadata:read` | GET | `/v1/severities`, `/v1/severities/*`, `/v1/incident_statuses`, `/v1/incident_statuses/*` |
| `incidents:create` | POST | `/v2/incidents` |
| `incidents:write` | POST | `/v2/incidents/*/actions/edit`, `/v2/incident_updates` |
| `escalations:respond` | POST | `/v3/escalations/*/actions/respond` |
| `oncall:read` | GET | `/v2/schedules`, `/v2/schedules/*`, `/v2/schedule_entries`, `/v3/escalations`, `/v3/escalations/*`, `/v3/escalation_paths`, `/v3/escalation_paths/*`, `/v2/users`, `/v2/users/*` |
| `catalog:read` | GET | `/v3/catalog_types`, `/v3/catalog_types/*`, `/v3/catalog_entries`, `/v3/catalog_entries/*` |
| `incident_history:read` | GET | `/v2/incident_alerts`, `/v2/incident_timeline_items`, `/v2/incident_updates`, `/v3/follow_ups`, `/v3/follow_ups/*`, `/v1/postmortem_documents`, `/v1/postmortem_documents/*`, `/v1/postmortem_documents/*/content` |

Use the [provider OpenAPI specification](https://api.incident.io/v1/openapiV3.json)
when checking routes and scopes. Use v3 for escalation routes.
Select each power independently in the session profile. A new profile starts
with no incident.io access.

#### Native checks

Use the [local incident.io mock](../deploy/bundles/integrations-cli/tests/README.md)
to test the CLI against synthetic records. Its optional OpenAPI check compares
the successful responses and covered routes with the provider schema and
connector seed. Record the guest proxy and live provider checks separately.

- [ ] **Check the registry and computed policy.** Confirm the name, category,
  fixed host, identity probe, CLI environment, and complete grant table.
  Confirm each compiled grant uses the correct bearer template and secret
  reference, a profile with no grants gets no incident.io access, and each
  write grant omits the other write routes.
- [ ] **Test the connection.** Verify that the administrator can test a draft
  key with a single identity request. Reject authentication errors. Report
  redirects, rate limits, and provider failures as inconclusive checks.
- [ ] **Check request and error handling.** Confirm bracketed list filters
  and schedule window fields reach the fixture. Use distinct scheduled and
  final entries and verify the wrapper preserves both. An HTTP error returns
  a nonzero exit and the provider error body. A mutation response lost after
  receipt results in one request and a nonzero exit.
- [ ] **Check guest policy in a real session.** Use an isolated HTTPS fixture
  with a synthetic key if needed. Verify the bundled CLI uses the proxy and a
  placeholder, a permitted filtered GET reaches the fixture with the injected
  credential, and wrong methods, extra route segments, sibling endpoints,
  and operations outside a profile's grants are denied. Confirm a read-only
  profile denies create, edit, update, and escalation response without
  forwarding those requests to the fixture.
- [ ] **Run affected checks.** In `orchestrator/`, run `bun run typecheck`
  and `bun test src/__tests__/connectors.test.ts src/__tests__/integration.test.ts`. Run
  `sh -n deploy/bundles/integrations-cli/bin/inc` and
  `python3 -m unittest discover -s deploy/bundles/integrations-cli/tests -p 'test_*.py'`.
  To check the packaged binary on Linux, stage it with
  `deploy/bundles/integrations-cli/build.sh --stage var/integrations-cli`.
  Use the affected-package gates in `AGENTS.md` for web, site, workflow, or
  shared backend changes. The orchestrator and integrations CLI bundle lanes
  cover the native policy and CLI tests.

#### Live read-only trial

- [ ] **Prepare a test organization with API access.** Use a non-production
  organization, a scoped read-only API key, and known records. Use a free
  trial when it provides the required API access. If the available trial
  lacks access, record the blocked operations and keep any mock result
  separate from the live result. A paid plan or upgrade requires separate
  authorization.
- [ ] **Connect and test the native key.** In **Settings → Integrations**,
  connect incident.io. A successful identity check verifies authentication.
  Confirm the test and replacement controls with disposable keys. In
  **Settings → Session profiles → Integrations**, enable only the read grants
  needed for the fixture. Start a fresh session with that profile.
- [ ] **Check reads against known data.** List and filter incidents and
  fetch the fixture by its reference number or full ID. For fixtures in
  incident.io's test mode, include `--field 'mode[one_of]=test'` when listing.
  Check pagination. Verify the known timeline and internal updates,
  attached alerts, follow-ups, a post-mortem including available content,
  and service ownership in the configured catalog. Check the effective
  responder after a schedule override using `schedule_entries.final`.
  Verify the key denies reading an existing invite-only incident.
- [ ] **Record native trial evidence.** Use VZ for local acceptance and
  repeat on a Linux/KVM test deployment for production acceptance. Record
  source revision, harness, backend, profile grants, requests, and a redacted
  comparison with the expected provider data. A launch, identity check, or
  mock result cannot pass the live read cases. Store provider identifiers
  and restricted evidence outside the public repository. Revoke temporary
  credentials and remove temporary grants after the test.

#### Authorized write qualification

- [ ] **Obtain separate authorization before live writes.** Use disposable
  test incidents and three independently granted profiles. Keep the
  write-capable provider key scoped to each operation. Use an escalation
  routed only to a test responder and suppress external notifications.
- [ ] **Verify each write and its limits.** Check declaration visibility
  including invite-only creation when permitted, an internal update, and
  resolution with a valid status. Check acknowledgement and snooze and
  confirm the provider records the API key as the actor. Confirm the other
  write grants are absent. Repeat a profile-permitted route with a key that
  lacks the vendor permission and confirm provider denial. Reuse the same
  idempotency key for a retry of the same create or update operation. For an
  uncertain edit or escalation response, read current state before retrying.
- [ ] **Record the write outcome separately.** List cases awaiting
  authorization as unverified. Retire temporary keys and grants and
  preserve the authorized test records and evidence.

The native release uses the applicable current-head `CI Gate` and its own
native acceptance evidence. The live read-only trial can run as soon as native
deployment and provider API access are available.

### Task 2 — Link incident.io to the managed MCP setup

**Consumes** provider `incident_io`, `getMcpSetup`, the existing connection,
credential, and catalog RPCs, and `McpGrantEditor`.

**Produces** an administrator setup path from the incident.io detail to the
existing managed MCP controls. Extend `McpConnections` props to
`{ setup: GetMcpSetupResponse; preferredEndpoint?: string }`.
Use `https://mcp.incident.io/mcp` as the preferred endpoint. Preselect it
when one published destination matches. For multiple matching zones, require
a manual choice among the matches. For zero matches, show that the deployment
requires operator setup.
Use separate connection controls and profile grants for REST and MCP.

- [ ] **Write the setup UI tests.** Add `IntegrationDetail.test.tsx` covering the incident.io admin link to `/settings/integrations#incident-io-investigations`. Extend `McpConnections.test.tsx` so the setup opens with the incident.io destination when exactly one matching approved entry exists. Assert no automatic selection when zero or multiple entries match. Assert an unrelated approved endpoint cannot be created from the incident.io setup. Cover unavailable managed setup and preservation of the existing REST controls.
- [ ] **Run the failing UI tests.** From `web/`, run `pnpm test src/components/integrations/IntegrationDetail.test.tsx src/components/integrations/McpConnections.test.tsx`. Expect failures for the absent link and preferred destination.
- [ ] **Wire the setup.** Add the link to `IntegrationDetail.tsx`. In `IntegrationsPanel.tsx`, read the route hash and use the managed MCP section as its target. Pass the preferred endpoint only when the hash is `incident-io-investigations`. Filter new-connection choices from `getMcpSetup` in that flow. Keep existing connection rows and the general setup usable. Admins supply the account name and confirm both keys belong to the same incident.io organization. Reuse `McpCatalogReview.tsx` and `McpGrantEditor.tsx` for review and grants.
- [ ] **Add managed composition coverage.** Extend `mcp-session-compiler.test.ts` with `incident_io REST and findings share a session`. Use `makeMcpSessionCompiler` with the Task 1 direct policy and a named MCP fixture. Assert REST injection is scoped to `api.incident.io`, the managed deny set contains `mcp.incident.io`, and the compiled binding exposes only the three reviewed reads. Assert a native-only profile exposes none. A managed alias overlapping the native host must still fail compilation. Assert the MCP key reference never appears in the native policy.
- [ ] **Add managed result coverage.** Extend `mcp-effect-result.test.ts` to assert `verifiedExecutionResult` preserves a fixture finding and its source as a successful result, an empty finding as an available result, and a provider entitlement error as a failed result. Preserve the upstream error when the provider does not distinguish causes. Keep the existing launch failure when a required binding is unavailable. Task 3 verifies REST after a tool error on the same live session.
- [ ] **Extend the native setup guide.** Update `site/src/content/docs/docs/guides/connect-incident-io.md`. Explain REST key permissions, separate read-only MCP credentials, same-account setup, key replacement, explicit tool review, and per-profile grants. Describe invite-only creation, snooze authority, and the incident history that the findings tool can expose. Give the command and prompt for the combined workflow and explain the native-only profile option. Include setup copy for deployments where managed MCP is unavailable.
- [ ] **Run the focused gates.** From `web/`, run `pnpm format:check`, `pnpm lint`, `pnpm test src/components/integrations/IntegrationDetail.test.tsx src/components/integrations/McpConnections.test.tsx src/components/integrations/McpCatalogReview.test.tsx src/components/profiles/McpGrantEditor.test.tsx`, and `pnpm build`. From `orchestrator/`, run `bun run typecheck` and `bun test src/__tests__/mcp-session-compiler.test.ts src/__tests__/mcp-session-conflicts.test.ts src/__tests__/mcp-effect-result.test.ts`. From `site/`, run `pnpm build`. Expect all changed-path checks to pass.
- [ ] **Commit the managed slice.** Stage the setup link, tests, and guide. Commit as `feat: add incident.io Investigation setup`.

### Task 3 — Qualify findings and runbooks with native REST in Claude and Codex

**Consumes** the two connector slices, the managed runtime and operator
publication on the deployment under test, real Claude and Codex model access,
and a test incident.io organization with Investigations enabled.

**Produces** a result for each harness and backend, with evidence of an actual
provider finding and separate evidence of native REST and isolation behavior.

- [ ] **Prepare the provider fixtures.** Use a non-production incident.io organization. Identify a shared incident with an already populated Investigation, a known finding with a source link, a searchable runbook, an incident with no findings, an existing invite-only incident, and test on-call data with an override. Record the full incident IDs and the expected findings privately. Prepare write fixtures separately. Use an escalation routed only to the test responder and suppress external notifications from the test setup.
- [ ] **Qualify the read-only service key early.** Enable the published managed MCP runtime and approve the exact resource URL in its public zone. Follow `docs/operator-mcp-publication.md` on the managed base. In Settings → Integrations, use the approved destination to create a named connection, seal the read-only key, discover, classify and publish the three reads, and enable the connection. The existing RPC sequence is `getMcpSetup`, `createConnection`, `putMcpCredential`, `discoverMcp`, `publishMcp`, and enable. Use the normal revision checks. Grant `incident_show` to a temporary test profile and confirm an actual live call returns the known finding. If the required scope cannot return it, record the provider error and take the read-only OAuth fallback back for design review. If test access is missing, record the missing prerequisite as blocked.
- [ ] **Configure test profiles.** Connect the separate REST key through the built-in integration and test it with `GET /v1/identity`. Configure an otherwise identical Claude and Codex session profile with the read grants and the reviewed MCP connection. Also configure a REST-only profile and test profiles that each opt into one write grant. Verify the write-capable provider key has only the required scopes for the test and neither key can read existing invite-only records.
- [ ] **Run the live VZ cases.** Launch one new real Engrams session for each harness through the UI. Wait for the session to be active and confirm the reviewed binding. Ask it to look up the fixture incident by the numeric part of its reference with `inc api GET /v2/incidents/123`, using the fixture number in place of `123`. Ask it to read the timeline and effective on-call coverage from `schedule_entries.final`, pass the returned full incident ID to `incident_show` with `include: ["investigation"]`, and find and open the fixture runbook. Request a cited finding from the tool response without including the expected finding in the prompt.
- [ ] **Run the live Firecracker cases.** Repeat the same Claude and Codex prompts on a Linux/KVM test deployment built from the same candidate source. Observe the managed MCP call in the session tool stream. Inspect the authorized test session's network results to confirm the guest cannot contact the managed origin directly and the permitted REST request succeeds through the proxy.
- [ ] **Check live read and denial cases.** Verify a REST-only profile cannot call MCP tools. Verify the approved MCP profile cannot invoke Investigation writes and can read the documented incident detail without the REST history grant. Use a known empty Investigation and a test organization without the required entitlement to confirm how the provider reports each case. Verify both keys deny private content. Test revoked credentials and changed tool schema using disposable connection state and managed fixtures for any provider state that cannot be controlled. After a provider tool error on an already active session, read incident history through REST in that session. Confirm pagination and the effective on-call override using known data.
- [ ] **Check live write cases.** Only with separate authorization and against test records, verify declaration, update, resolution, and escalation response under their separate grants. Verify the read-only profile cannot perform them. Confirm declaration visibility and the service actor recorded for escalation response. Repeat an authorized route with a deliberately narrower test key and confirm that incident.io denies it despite the profile grant.
- [ ] **Record acceptance evidence.** For each harness/backend pair, record source revision, backend, harness, approved tool name and arguments, completed call, incident match, and a redacted finding and source-link comparison. Confirm the UI answer attributes the finding to the returned tool result. A launch, a successful discovery, a prose answer with no matching tool result, or a mock response cannot pass the live case. Store provider identifiers and restricted evidence outside the public repository. Record blocked and failed cases explicitly.
- [ ] **Retire temporary test access.** Remove the temporary grants and connections and revoke keys created only for this run. Preserve the provider records and evidence needed to verify the result.
- [ ] **Confirm the release gate.** Require all four live harness/backend cases, the provider permission cases, and the current-head `CI Gate`. If implementation changes Rust, Cargo, shared backend behavior, or a Rust protobuf, run the repository's `just check` gate before the PR. Check that any added Firecracker test appears in the existing CI test list. Release the full v1 after the evidence is available. The native REST slice can be qualified separately.
