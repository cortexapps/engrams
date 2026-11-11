# Built-in incident.io Connector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give Engrams sessions the PagerDuty-equivalent incident.io workflows and access to real incident.io AI Investigation findings.

**Architecture:** Add a native HTTP connector using the same registry, egress credential injection, and CLI bundle as PagerDuty. Use a separately configured managed MCP connection for inline Investigation findings and runbooks. Verify both in the same session.

**Tech Stack:** Connector JSON, Bun, TypeScript, POSIX shell or the pinned incident.io CLI, React, and the existing managed MCP runtime on VZ and Firecracker.

**Spec:** [Built-in incident.io connector design](incident-io-connector-design.md)

## Global Constraints

- Use the PagerDuty REST connector pattern for the native slice. The only REST host is `api.incident.io`.
- Use separate scoped organization API keys. Seal the REST key in the existing organization secret store. Reserve the MCP key for the existing broker.
- Use `https://mcp.incident.io/mcp` through the managed worker. Require the existing endpoint approval, catalog review, profile grants, and session binding.
- Limit the MCP catalog to `incident_show`, `document_search`, and `document_show` as reads. Keep existing MCP binding and credential revision checks.
- An admin selects the read grants. Incident creation, incident updates, and escalation response each require a separate opt-in grant.
- Reading existing private incident content is out of scope. An approved invite-only creation can return its own result.
- Inline findings are required. Full Investigation archives, webhook triggers, and starting or steering Investigations are outside this release.
- Follow `AGENTS.md` for public text, scoped tests, and CI. Store provider credentials and live fixture evidence outside the repository.

## Review Focus

- List filters still work. An incident ID path rule rejects extra path segments and sibling endpoints. Task 1 pins both.
- A key accepted by the identity endpoint can still lack a workflow permission. Task 3 checks a known read and write separately.
- Effective on-call coverage includes overrides and can differ from the default rotation. Tasks 1 and 3 use distinct fixture values.
- Discovery success can coexist with a missing entitlement or an empty Investigation. Tasks 2 and 3 check the corresponding session result.
- An upstream findings error after launch leaves the independent REST operations available. Tasks 2 and 3 verify this on the same session.

---

## File map and order

| Slice | Files | Responsibility |
| --- | --- | --- |
| Native REST | `orchestrator/src/connectors/incident_io.json`, `orchestrator/src/__tests__/connectors.test.ts` | Register the connector and test the grants compiled for the guest proxy. |
| Guest CLI | `deploy/bundles/integrations-cli/build.sh`, `deploy/bundles/integrations-cli/tests/test_incident_io.py`, and either `deploy/bundles/integrations-cli/manifest.toml` for the vendor pin or `deploy/bundles/integrations-cli/bin/inc` for the wrapper | Bundle one `inc` implementation and test its invocation, credential placeholder, and write retry behavior. If the vendor binary is selected, run its test after staging in the integrations CLI job in `.github/workflows/ci.yml`. |
| Managed setup | `web/src/components/integrations/IntegrationDetail.tsx`, `web/src/components/settings/IntegrationsPanel.tsx`, `web/src/components/integrations/McpConnections.tsx` and the tests named in Task 2 | Link from the built-in detail to the existing approved-endpoint setup. |
| Managed composition | `orchestrator/src/__tests__/mcp-session-compiler.test.ts`, `orchestrator/src/__tests__/mcp-effect-result.test.ts` | Exercise both connectors in the same policy and verify result delivery. |
| Setup guide | `site/src/content/docs/docs/guides/connect-incident-io.md` | Document credentials, grants, and partial availability. Publish with the qualified feature. |

Task 1 can land independently as native functionality. Tasks 2 and 3 use the
implementation base that contains managed external MCP. The current design
checkout has only the native connector infrastructure. Use the landed paths and
tests when they become available. Task 3 releases the full v1 after both slices
qualify. As soon as a managed test deployment is available, start Task 3's
provider credential check while the native slice is in progress.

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
| `incidents:read` | GET | `/v2/incidents`, `/v2/incidents/*`, `/v1/severities`, `/v1/severities/*`, `/v1/incident_statuses`, `/v1/incident_statuses/*` |
| `incidents:create` | POST | `/v2/incidents` |
| `incidents:write` | POST | `/v2/incidents/*/actions/edit`, `/v2/incident_updates` |
| `escalations:respond` | POST | `/v2/escalations/*/actions/respond` |
| `oncall:read` | GET | `/v2/schedules`, `/v2/schedules/*`, `/v2/schedule_entries`, `/v2/escalations`, `/v2/escalations/*`, `/v2/escalation_paths`, `/v2/escalation_paths/*`, `/v2/users`, `/v2/users/*` |
| `catalog:read` | GET | `/v3/catalog_types`, `/v3/catalog_types/*`, `/v3/catalog_entries`, `/v3/catalog_entries/*` |
| `incident_history:read` | GET | `/v2/incident_alerts`, `/v2/incident_timeline_items`, `/v2/incident_updates`, `/v3/follow_ups`, `/v3/follow_ups/*`, `/v1/postmortem_documents`, `/v1/postmortem_documents/*`, `/v1/postmortem_documents/*/content` |

- [ ] **Write the registry tests.** In `connectors.test.ts`, add `incident_io ships with scoped REST grants`. Assert catalog name and category, fixed host, `GET /v1/identity` probe, CLI environment, and the complete grant-to-method/path table above. Use `compileIntegrationPolicy` once per grant and assert the resulting injection has the fixed host, bearer template, and secret reference. Assert empty grants compile no incident.io access. For each write grant, assert the other two write route sets are absent.
- [ ] **Run the failing registry test.** From `orchestrator/`, run `bun test --test-name-pattern incident_io src/__tests__/connectors.test.ts`. Expect the missing provider assertion to fail.
- [ ] **Add the connector seed.** Set `protocol: "http"`, `credential.source: "inject"`, `Authorization: Bearer {}`, and the probe above. Reuse the generic connect, test, replacement, and profile controls. State in the grant descriptions that creation can include invite-only visibility, edit applies fields the key permits, and escalation response includes snooze. Use a separate diagnostic `GET /v1/identity` rule only if the chosen CLI needs it in the guest. Keep the admin probe independent of guest grants.
- [ ] **Qualify the CLI candidate.** Inspect the official [incident.io CLI](https://github.com/incident-io/inc) release for both Linux bundle architectures. Pin the release and verify its published checksum if it qualifies. In a dev session, use a synthetic upstream key and confirm the placeholder request goes through the proxy with no login, survives the guest trust configuration, and returns structured errors. Verify that a dropped mutation response does not cause a second mutation request. If the vendor CLI fails qualification, choose the thin POSIX shell and curl wrapper. Record the reason in the commit.
- [ ] **Write the CLI test.** Add `test_incident_io.py` with a local request fixture. Assert that the CLI process has the placeholder, and that list filters and the `schedule_id`, `entry_window_start`, and `entry_window_end` query fields reach the request fixture. Return different values in `schedule_entries.scheduled` and `schedule_entries.final` and assert the CLI preserves both. Assert a mutation response lost after receipt produces one request and a nonzero exit. Assert that a successful request and a provider error remain distinguishable. Use the source wrapper when present. For a vendor binary, select the staged path with a test-only `ENGRAM_INC_TEST_BIN` value.
- [ ] **Run the CLI test before installing the command.** From the repository root run `python3 -m unittest discover -s deploy/bundles/integrations-cli/tests -p test_incident_io.py` against the planned executable path. Expect the executable check to fail. On the vendor path, set `ENGRAM_INC_TEST_BIN=var/integrations-cli/bin/inc` for the same test.
- [ ] **Bundle one CLI.** Pin the vendor version in `manifest.toml` and add the verified Linux archives to `build.sh`. In that case, move the existing CI unittest discovery after staging and pass `ENGRAM_INC_TEST_BIN=var/integrations-cli/bin/inc`. For the fallback, add `bin/inc` to the existing shell copy loop. Pass GET query fields as encoded parameters and POST JSON via stdin. Forward the provider response and preserve a failure exit on HTTP errors. Use the provider's documented idempotency key for retried create and update operations. Treat uncertain edits and escalation responses as unresolved until a read confirms the current state.
- [ ] **Prove native behavior.** Run `bun run typecheck` and `bun test src/__tests__/connectors.test.ts` from `orchestrator/`. Stage the bundle on Linux with `deploy/bundles/integrations-cli/build.sh --stage var/integrations-cli`. Run `python3 -m unittest discover -s deploy/bundles/integrations-cli/tests -p 'test_*.py'` with the staged binary variable on the vendor path. Expect all tests to pass. Run `sh -n deploy/bundles/integrations-cli/bin/inc` if the wrapper is selected. In an existing guest proxy fixture or Task 3's test session, verify a list filter passes and the profile denies wrong methods, nested and sibling paths, and operations outside the allowlist. Confirm denied requests do not reach the fixture or receive an injected key. For a workflow change, also parse the YAML and run `actionlint` when available.
- [ ] **Commit the native slice.** Stage the registry, bundle, and associated tests. Commit as `feat: add incident.io REST connector`. The orchestrator and integrations CLI bundle CI lanes cover their test files.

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
- [ ] **Write the setup guide.** Add `site/src/content/docs/docs/guides/connect-incident-io.md`. Explain REST key permissions, separate read-only MCP credentials, same-account setup, key replacement, explicit tool review, and per-profile grants. Describe invite-only creation, snooze authority, and the incident history that the findings tool can expose. Give the command and prompt for the combined workflow and explain the native-only profile option. Include setup copy for deployments where managed MCP is unavailable.
- [ ] **Run the focused gates.** From `web/`, run `pnpm format:check`, `pnpm lint`, `pnpm test src/components/integrations/IntegrationDetail.test.tsx src/components/integrations/McpConnections.test.tsx src/components/integrations/McpCatalogReview.test.tsx src/components/profiles/McpGrantEditor.test.tsx`, and `pnpm build`. From `orchestrator/`, run `bun run typecheck` and `bun test src/__tests__/mcp-session-compiler.test.ts src/__tests__/mcp-session-conflicts.test.ts src/__tests__/mcp-effect-result.test.ts`. From `site/`, run `pnpm build`. Expect all changed-path checks to pass.
- [ ] **Commit the managed slice.** Stage the setup link, tests, and guide. Commit as `feat: add incident.io Investigation setup`.

### Task 3 — Qualify against live incident.io in Claude and Codex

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
- [ ] **Check live write cases.** Against test records only, verify declaration, update, resolution, and escalation response under their separate grants. Verify the read-only profile cannot perform them. Confirm declaration visibility and the service actor recorded for escalation response. Repeat an authorized route with a deliberately narrower test key and confirm that incident.io denies it despite the profile grant.
- [ ] **Record acceptance evidence.** For each harness/backend pair, record source revision, backend, harness, approved tool name and arguments, completed call, incident match, and a redacted finding and source-link comparison. Confirm the UI answer attributes the finding to the returned tool result. A launch, a successful discovery, a prose answer with no matching tool result, or a mock response cannot pass the live case. Store provider identifiers and restricted evidence outside the public repository. Record blocked and failed cases explicitly.
- [ ] **Retire temporary test access.** Remove the temporary grants and connections and revoke keys created only for this run. Preserve the provider records and evidence needed to verify the result.
- [ ] **Confirm the release gate.** Require all four live harness/backend cases, the provider permission cases, and the current-head `CI Gate`. If implementation changes Rust, Cargo, shared backend behavior, or a Rust protobuf, run the repository's `just check` gate before the PR. Check that any added Firecracker test appears in the existing CI test list. Release the full v1 after the evidence is available. The native REST slice can be qualified separately.
