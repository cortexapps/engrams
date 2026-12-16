# ADR 0129: First-class MCP integrations

Status: Proposed (2026-12-14)

Builds on **ADR 0056** (egress proxy as universal gate, injector, and asset
observer), **ADR 0057** (profiles as session policy and the runtime-managed
connector catalog), **ADR 0058** (CLI integration facet and uploaded binary
bundles — this ADR replaces its deferred P3/P4 MCP sketch), **ADR 0059**
(body-parsed GraphQL gating in the egress proxy), **ADR 0089** (generic tool
protocol), **ADR 0106** / **ADR 0115** (sealed org and user-scoped OAuth/PAT
credentials), **ADR 0127** (generic federated credentials), and **ADR 0128**
(build-time VM capabilities).

## Summary

This decision defines MCP operations, tool grants, transport enforcement
and harness configuration. [ADR 0130](0130-integration-identity-and-native-mcp-authorization.md)
defines identity selection, endpoint credentials, OAuth discovery and
registration, consent, machine access, refresh and revocation. Apply both
decisions to the same connection. Selecting a surface cannot change the
upstream identity.

Engrams will support Model Context Protocol (MCP) servers as a first-class
surface inside the existing connector and integration-power model. Both remote
Streamable HTTP MCP servers (authenticated or public no-auth) and local stdio
MCP servers (running inside the isolated microVM) declare an `mcp` facet on a
built-in or custom connector. Individual MCP tools slot into connector
`operations` and existing powers through a third match shape (`{ mcpTool }`)
alongside REST and GraphQL.

The host egress proxy enforces remote MCP tool allowlists fail-closed on
`POST` JSON-RPC 2.0 requests, filters `tools/list` responses so the model sees
only granted tools, injects credentials host-side (or applies credential-free
gates for public servers), and observes `tools/call` responses for
`IntegrationAsset` events. Harnesses (`engram-harness-claude` and
`engram-harness-codex`) consume one environment variable (`ENGRAM_MCP_SERVERS`)
containing no secrets. Checkpoint, idle eviction, resume, teleport, ephemeral
sessions, and Firecracker/VZ parity remain unchanged.

## Context

Sessions currently access third-party integrations through raw HTTP, GraphQL,
and native CLIs (`cli` facet, ADR 0058). Many SaaS providers, internal
services, and documentation hosts now expose their primary agent interface as
an MCP server — either a remote Streamable HTTP endpoint (with bearer, OAuth,
or no authentication) or a local stdio server binary.

ADR 0058 outlined an MCP facet (P3/P4) but left four design questions open:

1. **Power gating for MCP tools.** A single remote MCP server often exposes
   both read and destructive write tools on one `POST /mcp` endpoint. Method
   and path matching cannot separate `list_issues` from `delete_issue`, just
   as `POST /graphql` could not separate a query from a mutation before
   ADR 0059.
2. **Public no-auth integrations.** `Connector.credential` currently requires
   `"inject"`, `"mint"`, or `"federated"`. Public documentation MCP servers and
   purely local stdio MCP servers have no credential, yet they still need a
   connector identity, egress host entry, and tool allowlist. Furthermore,
   `engram-coordinator/src/egress/injections.rs` and
   `engram-egress-proxy/src/inject.rs` enforce that every `IntegrationInject`
   carries a real credential source (`secret_ref`, `mint_source`, or
   `session_value`) and a valid non-empty header name.
3. **Dual-surface connectors.** Providers such as Datadog, Linear, and GitHub
   offer both CLI/REST/GraphQL and MCP surfaces. Exposing both surfaces
   unconditionally bloats model context and causes conflicting instructions in
   the mounted `integrations` skill, while forcing a strict exclusive choice
   breaks split-coverage providers (for example, Datadog `pup` covers logs and
   metrics while Continuous Profiler is MCP-only).
4. **Control-plane vs. egress-proxy execution.** An alternative design puts an
   MCP client worker outside the microVM and tunnels tool calls over
   `ENGRAM_TOOLS` (ADR 0089). That design duplicates credential and HTTP
   plumbing already built in `engram-egress-proxy`, cannot safely execute
   third-party stdio MCP binaries without a second sandbox, and creates a
   second session lifecycle that conflicts with VM checkpoint, eviction, and
   resume.

Engrams already has the right primitives:

- **The microVM is the sandbox** for untrusted guest code, including stdio MCP
  subprocesses.
- **The host egress proxy** (`engram-egress-proxyd`) already MITMs HTTP/1.1 and
  HTTP/2, parses request bodies fail-closed (GraphQL), injects static, OAuth,
  user-scoped, minted, federated, and per-session `session_value` headers,
  redacts credentials from responses, and emits `IntegrationAsset` events.
- **Both built-in harnesses already speak MCP**: `engram-harness-claude` writes
  `--mcp-config` with `--strict-mcp-config` and headlessly permits
  non-`mcp__engrams__*` tools in its PreToolUse hook; `engram-harness-codex`
  writes `CODEX_HOME/config.toml` and already translates `mcpToolCall` items to
  session events.

## Goals and Non-Goals

### Goals

- Represent remote Streamable HTTP MCP servers and local stdio MCP servers as
  first-class built-in and custom connectors using the existing admin-only
  `upsertConnector` trust boundary.
- Slot MCP tools directly into connector `operations` and existing integration
  powers using `*`-glob matching (exact names by default, `*`-globs as an
  explicit admin opt-in).
- Support public and local no-auth connectors (`credential: { source: "none" }`)
  without weakening `IntegrationInject`'s credential invariants.
- Enforce remote MCP tool allowlists fail-closed at `engram-egress-proxy` and
  filter `tools/list` responses so models see only granted tools.
- Reuse every existing credential rail (static org secrets, OAuth, user-scoped
  OAuth/PAT, mint tokens, federated tokens, and per-session `session_value`
  headers) with zero real secrets inside the guest VM.
- Let profiles choose `cli`, `mcp`, or `both` per dual-surface integration,
  avoiding unnecessary `integrations-cli` mounts in `mcp` mode.
- Work across both `engram-harness-claude` and `engram-harness-codex`, both
  Firecracker and VZ, all ADR 0128 build capability profiles (including
  `--no-default-features`), and all VM lifecycle operations (checkpoint,
  eviction, resume, teleport, ephemeral sessions).

### Non-Goals

- **Non-HTTP stdio secrets in v1.** Delivering a real credential into a guest
  stdio subprocess that speaks a non-HTTP protocol (for example, direct
  database wire auth or local request signing) is deferred. In v1, stdio MCP
  servers either use no auth (`source: "none"`) or use harmless `dummyEnv`
  placeholders whose outbound HTTPS requests are authenticated host-side by the
  egress proxy.
- **Non-admin custom connector authoring.** Creating or editing custom MCP
  connectors stays admin-only (`upsertConnector`), matching all other custom
  connectors. Members can authorize their own accounts under ADR 0130.
- **MCP resources, prompts, sampling, and elicitation in v1.** The egress proxy
  denies `resources/*`, `prompts/*`, `logging/*`, and unknown JSON-RPC methods
  fail-closed in v1. The match-shape design leaves room to add `mcpResource` or
  `mcpPrompt` later.
- **Legacy HTTP+SSE (2024-11-05) transport.** Remote HTTP MCP targets MCP
  Streamable HTTP (single endpoint path).
- **Guest OAuth flows.** The control plane handles remote authorization
  under ADR 0130. The guest needs only the server descriptor.
- **Interactive per-tool write approval gates.** Integrations enforce authority
  through profile power grants, matching REST, GraphQL, and CLI integrations.

## Decision

### 1. Connector model (`orchestrator/src/connectors/registry.ts`)

#### A. Credential source `none`

Add `NoneCredential` to `Credential`:

```ts
export interface NoneCredential {
  source: "none";
}

export type Credential =
  | InjectCredential
  | MintCredential
  | FederatedCredential
  | NoneCredential;
```

- A public endpoint requires its settings and no credential binding.
  Reject credential material for that endpoint. Keep authenticated API
  endpoints on the same connector separate.
- Compile public HTTP MCP operations into `policy.gates` (§3). The proxy
  intercepts these hosts directly. The compiler must not also open them
  through the general network allowlist. Local stdio alone needs no gate.

#### B. Third `Operation.match` shape: `McpToolMatch`

Extend `Operation.match` alongside `HttpMatch` and `GraphqlMatch`:

```ts
export interface McpToolMatch {
  /** Exact MCP tool name or `*`-only glob (e.g., "list_issues", "get_*", "*"). */
  mcpTool: string;
  /** Optional catalog display hint; defaults to "write" (fail-conservative). */
  access?: "read" | "write";
}
```

- One connector mixes REST, GraphQL, and MCP operations under shared `grants`
  power names (for example, `issues:read` unlocks `GET /repos/*/issues`,
  `query.repository`, and `mcpTool: "list_issues"`).
- **Matching semantics**: `mcpTool` uses the egress proxy's existing
  linear-time `*`-only `glob_match` (`crates/engram-egress-proxy/src/registry.rs`,
  no regex and no exponential backtracking). A pattern with no `*` matches the
  whole tool name exactly. Bare `"*"` matches every tool name.
- **Validation**: `parseConnector()` rejects an empty `mcpTool`, whitespace or
  control characters, and patterns longer than 128 bytes.
- **Default to exact names; globs are opt-in**: built-in connectors and the
  setup-time **Discover tools** flow (§5) emit exact tool names. Patterns with
  `*` (such as `"get_*"` or `"*"`) are an explicit admin opt-in. Because a
  glob trusts the upstream server's naming convention (a server could name a
  destructive tool `get_and_delete`), any pattern containing `*` defaults
  `CatalogCapability.access` to `"write"` unless the connector explicitly marks
  `access: "read"`.
- **Observation**: an `McpToolMatch` operation may carry an `asset` spec with
  `success: { noMcpToolError: true }` and `$.resp.*` / `$.args.*` extractors.
  `parseConnector()` rejects `*` globs on `asset`-bearing MCP operations so an
  extractor cannot fire on unrelated tools.

#### C. `McpFacet` on `Connector`

```ts
export type McpFacet =
  | {
      transport: "http";
      /** Endpoint path on the target host (e.g., "/mcp" or "/api/v1/mcp?toolsets=profiling"). */
      endpoint: string;
      /** Optional host within connector.hosts when REST and MCP use separate hosts. */
      host?: string;
      /** Optional short guidance surfaced when the profile enables `both` surfaces. */
      doc?: string;
    }
  | {
      transport: "stdio";
      /** Executable name or path inside the guest. */
      command: string;
      args?: string[];
      /** Binary provenance, reusing ADR 0058. */
      binSource: "bundled" | "uploaded" | "image";
      /** Required when binSource === "uploaded" (mount_catalog bundle name). */
      bundle?: string;
      /** Harmless placeholder env values satisfying local auth gates; proxy overwrites on egress. */
      dummyEnv?: Record<string, string>;
      /** Extra non-secret literal env vars. */
      env?: Record<string, string>;
      /** Optional short guidance surfaced when the profile enables `both` surfaces. */
      doc?: string;
    };
```

Parse invariants in `parseConnector()` (admin-trust boundary):

- `connector.provider` serves as the MCP server name; `"engrams"` is reserved
  (already owned by the ADR 0089 harness bridge) and rejected for connectors
  declaring `mcp`.
- `transport: "http"` requires `endpoint` to start with `/`, requires the
  resolved MCP host to be covered by the connector's `hosts` or `host`
  settings, and requires at least one `McpToolMatch` operation.
- `transport: "stdio"` requires a non-empty `command`, requires `bundle` if and
  only if `binSource === "uploaded"`, and rejects `dummyEnv`/`env` keys that
  collide with reserved harness environment variables (`ENGRAM_*`, `CODEX_*`,
  `ANTHROPIC_*`, `OPENAI_*`).
- A stdio connector that requires authenticated outbound access must
  declare at least one HTTP/GraphQL operation (its outbound HTTPS calls are
  what the egress proxy authenticates and gates). A `source: "none"` stdio
  connector may declare `hosts: []` and one or more symbolic powers (or
  `McpToolMatch` operations for guest-side tool filtering).

### 2. Profile surface selection and `integrations` skill mounting

Store `surface?: "cli" | "mcp" | "both"` on each profile integration
grant in JSONB. Carry the selection through the launch policy, session
and snapshot hash. ADR 0130 defines the separate identity selection and
the interpretation of legacy `credentialScope` values.

#### Validation and defaults

- All grants for one connection in a profile must carry the same `surface`.
- `"mcp"` or `"both"` requires `connector.mcp` to be defined.
- `"cli"` or `"both"` requires a CLI surface. Outbound API operations
  for a stdio server alone do not establish a CLI surface.
- Default to MCP when it is the only surface. Default to CLI for a
  dual-surface connection. Reject powers unavailable on the selection.

#### Compilation and `integrations-cli` skill interaction

Resolve each connection once using ADR 0130. Select operations by their
declared surfaces and target endpoints. Derive all columns below from
that plan. CLI-backed MCP operations still require tool enforcement even
when the harness receives no native MCP server.

| Effective surface | Egress policy compiled | `ENGRAM_CLI_INTEGRATIONS` & `integrations` skill | `ENGRAM_MCP_SERVERS` |
| --- | --- | --- | --- |
| `"cli"` | CLI operations, including explicitly declared MCP tools | Included (mounts `integrations-cli` if `cli` facet exists) | Omitted |
| `"mcp"` (HTTP) | `mcpTool` ops + MCP host/endpoint only (raw API stays closed) | Omitted (`integrations-cli` bundle and `integrations` skill do **not** mount) | Included |
| `"mcp"` (stdio) | Connector REST/GraphQL ops (for the stdio subprocess's outbound HTTPS) | Omitted (`integrations` skill stays un-wired even if a `bundled` stdio binary mounts `integrations-cli`, because `mount.json` gates the skill on `requires_env: "ENGRAM_CLI_INTEGRATIONS"`) | Included (+ `dummyEnv` + bundle) |
| `"both"` | Union of selected CLI and MCP operations | Included, annotated with `mcpServer` (and `mcpDoc`) | Included |

When a provider is compiled in `"both"` mode, its `ENGRAM_CLI_INTEGRATIONS`
entry carries `mcpServer: "<provider>"` (and optional `mcpDoc`). The
`engrams-integrations` helper and `deploy/bundles/integrations-cli/skills/integrations/SKILL.md`
print a short note stating that both the CLI and the named MCP server are
active for that provider, so the agent uses each surface cleanly (for example,
`pup` for REST/CLI workflows and the `datadog` MCP server for Continuous
Profiler) instead of choosing conflicting surfaces.

On a mixed profile where Connector A uses `"cli"` and Connector B uses `"mcp"`,
`ENGRAM_CLI_INTEGRATIONS` contains only A and `ENGRAM_MCP_SERVERS` contains
only B.

### 3. Host-side MCP protocol gating (`engram-egress-proxy` and wire types)

#### A. Wire types and dedicated `gates` (`engram-core`, `engram-protocol`, `engram-coordinator`)

On `main`, `engram-coordinator/src/egress/injections.rs` treats an
`IntegrationInject` with no credential source (`secret_ref`, `mint_source`, or
`session_value`) as a policy-shape defect, and
`engram-egress-proxy/src/inject.rs::check_static_header_name` rejects empty
header names. We keep that invariant intact:

1. **Append trailing MCP fields to existing inject and observe structs** (all
   `#[serde(default)]` for persisted JSON compatibility; positional bincode
   evolution covered by a `WIRE_VERSION` bump and
   `engram-protocol/tests/wire_golden.rs`):
   - `IntegrationInject` and `EgressInjectEntry`: trailing `pub mcp_tool: String`
     (empty = REST/GraphQL; non-empty = MCP tool name or `*`-glob).
   - `IntegrationObserve` and `EgressObserveEntry`: trailing
     `pub mcp_tool: String` and `pub success_no_mcp_error: bool`.
2. **Add a dedicated credential-free gate type** as a trailing
   `#[serde(default)] pub gates: Vec<...>` field on `IntegrationPolicy` and
   `SessionEgressPolicy` (sibling of `injects` and `observes`):

```rust
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct IntegrationGate {
    pub hosts: Vec<String>,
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EgressGateEntry {
    pub allow_hosts: Vec<String>,
    pub allow_host_patterns: Vec<String>,
    pub methods: Vec<String>,
    pub path_globs: Vec<String>,
    #[serde(default)]
    pub graphql_operation: String,
    #[serde(default)]
    pub graphql_field: String,
    #[serde(default)]
    pub mcp_tool: String,
}
```

- `engram-coordinator/src/egress.rs` copies `policy.gates` straight through to
  `SessionEgressPolicy.gates` (identical to `observes`) with no secret
  resolution and no `#[cfg(feature = "integrations")]` dependency, so no-auth
  gating and MCP protocol gating work in every ADR 0128 build profile including
  `--no-default-features`.
- Direct API callers using per-session `session_value` headers can also set
  `mcp_tool` on an `IntegrationInject` in `mcp_injects` to gate a session-scoped MCP server
  without creating an org connector.
- Conflict rule: `projectPolicy()` and proxy evaluation reject a
  host+path combination that mixes a `gate` entry with an `inject` entry, so a
  no-auth gate can never silently bypass credential injection on an
  authenticated endpoint.

#### B. Request gating and `tools/list` filtering (`crates/engram-egress-proxy/src/mcp.rs`)

`RequestPolicy` gains `pub mcp_tool: Option<String>`. `SessionState` gains
`pub gates: Vec<GateEntry>`, and `Registry::decide()` returns `Intercept` when
a host matches `secrets`, `injects`, `gates`, or `observes`.

An endpoint is MCP-gated (`is_mcp_endpoint`) when any matching `inject`,
`gate`, or `observe` entry on that SNI host has `policy.mcp_tool.is_some()` and
`policy.path_matches(path)`.

**Fail-closed request gating (both HTTP/1.1 and HTTP/2 `run_h2`):**

- **`POST <mcpEndpoint>`**:
  - Buffer the full request body up to a strict cap (`MCP_REQUEST_BODY_BUDGET =
    512 KiB`). Reject over-cap bodies, unbounded framing, unsupported
    `Content-Encoding`, non-UTF8, malformed JSON, JSON-RPC batch arrays, and
    non-`"2.0"` objects.
  - Extract top-level `method` (must be a string):
    - Lifecycle methods permitted automatically when >=1 MCP entry matches the
      endpoint path: `"initialize"`, `"notifications/initialized"`, `"ping"`,
      `"tools/list"`, `"notifications/cancelled"`.
    - `"tools/call"`: require `params.name` to be a non-empty string. Permit if
      and only if at least one active MCP entry (`inject` or `gate`) on that
      endpoint satisfies `glob_match(entry.mcp_tool, name)`. Deny all other tool
      names with `403 Forbidden` (and a clear message naming the denied tool).
    - All other JSON-RPC methods (`resources/*`, `prompts/*`, `logging/*`,
      unknown): deny with `403 Forbidden`.
  - When matched via `injects`, run the normal refresh +
    `CredentialUnavailable` (`503`) check and inject auth headers.
- **`DELETE <mcpEndpoint>`**: permit when >=1 MCP entry matches the path
  (Streamable HTTP session teardown, injecting auth if the endpoint uses
  `injects`).
- **`GET <mcpEndpoint>`**: permit on the exact `mcpEndpoint` path when >=1 MCP
  entry matches (optional Streamable HTTP SSE notification stream; carries no
  tool invocation; stateless servers answer `405 Method Not Allowed`, which MCP
  clients ignore cleanly).
- Any other method or unmapped path on an MCP-gated host: deny with `403`.

**`tools/list` response filtering:**

- When the gated request is `tools/list`:
  - **Fast path**: if any active MCP entry on that endpoint has
    `mcp_tool == "*"`, stream the response without buffering or rewriting.
  - **Filtered path**: set `Accept-Encoding: identity` (matching the existing
    response-inspection rule in `intercept.rs`) and buffer the response up to
    `MCP_TOOLS_LIST_RESPONSE_BUDGET = 2 MiB`.
  - Support both `application/json` (single JSON-RPC response) and
    `text/event-stream` (`data:` SSE frames, rewriting the JSON-RPC response
    frame containing `result.tools` while preserving SSE framing).
  - Retain only entries in `result.tools` whose `name` matches at least one
    active MCP entry via `glob_match`. Preserve `nextCursor` if present (the
    next page is filtered identically).
  - Rewrite `Content-Length` (or HTTP/2 data frames) with the filtered body.
  - On parse error, unsupported encoding, or buffer overflow: fail closed with
    `502 Bad Gateway` so ungranted tools never leak to the guest.

**Asset observation (`observe.rs`):**

- Add `SuccessRule::NoMcpToolError`: HTTP 2xx, no top-level JSON-RPC `error`,
  and `result.isError != true`.
- On a `tools/call` matching an `ObserveEntry` (exact `mcp_tool` name),
  evaluate `$.resp.*` against JSON-RPC `result` (including `structuredContent`
  when present) and `$.args.*` against `params.arguments`, emitting an
  `IntegrationAsset` to the coordinator.

### 4. Harness delivery (`ENGRAM_MCP_SERVERS`)

`projectSession()` in `orchestrator/src/connectors/plan.ts` projects the same
resolved grants into policy, CLI and MCP configuration. Its `projectMcp()` step produces

- `servers`: enabled MCP server descriptors, serialized into one `harness_env`
  variable `ENGRAM_MCP_SERVERS` (zero secrets, zero `CreateSessionRequest`
  schema change).
- `dummyEnv` and `settingsEnv` for enabled stdio MCP servers (merged into
  `harness_env`, respecting the same reserved-key guards as `cliPlan`).
- `bundles`: any `mount_catalog` bundle (for `binSource: "uploaded"`) or
  `integrations-cli` bundle (for `binSource: "bundled"`) unioned into
  `selected_skills`.

`ENGRAM_MCP_SERVERS` shape:

```json
[
  {
    "name": "docs_mcp",
    "transport": "http",
    "url": "https://docs.example.com/mcp",
    "writeTools": []
  },
  {
    "name": "ui_kit",
    "transport": "http",
    "url": "https://mcp.ui.example.com/mcp",
    "writeTools": ["publish_component"]
  },
  {
    "name": "local_ast",
    "transport": "stdio",
    "command": "ast-mcp",
    "args": ["--workspace", "/workspace"],
    "env": {},
    "allowedTools": ["search_*", "get_definition"],
    "writeTools": []
  }
]
```

#### Claude harness (`crates/engram-harness-claude/src/main.rs`)

- Parse `ENGRAM_MCP_SERVERS` once at engine startup alongside `ENGRAM_TOOLS`.
- `write_mcp_config()` writes `mcp-config.json` whenever either `ENGRAM_TOOLS`
  has injected tools or `ENGRAM_MCP_SERVERS` is non-empty, passing
  `--mcp-config <path> --strict-mcp-config`.
- `"engrams"` keeps `"alwaysLoad": true`. External integration servers omit
  `alwaysLoad` so Claude's native `ToolSearch` lazy-loads their schemas instead
  of inflating every turn's prompt.
- The existing PreToolUse hook already allows non-`mcp__engrams__*` tools
  headlessly. In **plan mode** (ADR 0107), extend the hook's write-class
  backstop to deny external MCP tool calls `mcp__<server>__<tool>` when
  `<tool>` matches that server's `writeTools` patterns (consistent with denying
  `Write`/`Edit` during plan mode).

#### Codex harness (`crates/engram-harness-codex/src/main.rs`)

- Generalize `write_router_config()` into `write_codex_config()` writing
  `CODEX_HOME/config.toml` with mode `0600`, composing `[model_providers.*]`
  (when a model router is active) and `[mcp_servers.<name>]` entries (when
  `ENGRAM_MCP_SERVERS` is non-empty):
  - HTTP: `url = "https://..."`
  - Stdio: `command = "..."`, `args = [...]`, `env = { ... }`
  - Include `enabled_tools` when supported by the pinned Codex CLI (verified in
    Phase 0).
- Existing `mcpToolCall` item translation already emits `ToolCallStarted` /
  `ToolCallCompleted` events to the session transcript.

#### Pluggable harnesses (ADR 0063)

Any custom harness receives `ENGRAM_MCP_SERVERS` in its environment with the
same stable JSON schema and needs no coordinator change.

### 5. Authoring, tool discovery, and UI

- **Admin-only custom connector authoring (`CustomConnectorModal` + `upsertConnector`)**:
  - Form mode and JSON Import gain:
    - Endpoint authentication options from ADR 0130, including public access.
    - An **MCP** section (`HTTP` endpoint URL, or `stdio` command/args,
      `binSource`, inline binary upload for `uploaded`, and `dummyEnv`).
    - Operation row kind `MCP tool` alongside `REST` and `GraphQL`, supporting
      exact tool names and opt-in `*`-globs.
- **Setup-time tool discovery (`DiscoverMcpTools`)**:
  - For remote HTTP MCP connectors, add an admin-only `DiscoverMcpTools` RPC on
    `IntegrationService` backed by `IntegrationOpService`
    (`engram-coordinator/src/providers/integration_ops.rs`) so sealed org or
    draft credentials stay coordinator-side.
  - The probe sends `initialize` + `tools/list` (bounded size and timeout) to
    the connector's effective MCP URL and returns discovered tool names,
    descriptions, and MCP `annotations.readOnlyHint`.
  - The modal populates candidate exact-name `operations` rows grouped into
    `read` (`readOnlyHint === true`) and `write` (all others, fail-conservative)
    for the administrator to review, rename powers, or delete before saving.
  - Because discovered tools are stored explicitly in `operations`, an upstream
    server cannot silently introduce a new destructive tool that sessions gain
    access to automatically.
- **Profile editor and Session Overview**:
  - MCP-only connectors display their powers identically to every other
    connector.
  - Dual-surface connectors display a `Surface: CLI | MCP | Both` control
    beside the identity options defined in ADR 0130.
  - Session Overview reuses the existing integration provenance surface to list
    active MCP connections and granted powers.

## Security Model

The guest microVM remains untrusted. Security boundaries depend on transport
and are explicit:

| Integration shape | Credential boundary | Tool / operation boundary |
| --- | --- | --- |
| **Remote HTTP MCP (authenticated)** | Host egress proxy injects static, OAuth, user-scoped, minted, federated, or `session_value` headers. Zero secrets enter the VM. Response redaction strips leaked credential bytes. | **Host-enforced (security boundary).** Egress proxy gates `POST` JSON-RPC `tools/call` fail-closed against granted `mcpTool` rules and filters `tools/list`. Raw non-MCP paths on that host are denied. |
| **Remote HTTP MCP (`source: "none"`)** | No credential. | **Host-enforced (security boundary).** Dedicated `EgressGateEntry` MITMs the MCP host, gates `tools/call` fail-closed, and filters `tools/list`. |
| **Stdio MCP calling external HTTPS API** | Host egress proxy injects real credentials onto the upstream API host; guest holds only harmless `dummyEnv`. | **Host-enforced on upstream API.** Egress proxy gates every outbound REST/GraphQL request against granted powers. Any guest-side `allowedTools` filter on stdio is a **model guardrail**, not a host boundary. |
| **Purely local stdio MCP (`source: "none"`)** | No credential. | MicroVM isolation (filesystem, default-deny network). Guest-side `allowedTools` filter is a **model guardrail** only. |

Additional security notes:

- **Guest metadata probes** can occur even when authentication succeeds.
  Keep discovery URLs outside the MCP tool grant. If the host cannot
  obtain the required credential, return `503 CredentialUnavailable`.
  Never send an unauthenticated request as a fallback.
- **Glob trust boundary**: `*`-globs on `mcpTool` are an explicit admin opt-in.
  Built-in connectors and **Discover tools** pin exact tool names.
- **Stdio provenance** is limited to the image, a bundle or an approved
  upload. Runtime package installation is unavailable.

## Alternatives Considered

### A. Control-plane-mediated MCP worker over `ENGRAM_TOOLS` (ADR 0089)

Run an isolated MCP client worker outside the microVM, tunnel tool calls out of
the guest through `ENGRAM_TOOLS` -> coordinator -> worker -> upstream HTTPS,
and deny direct guest egress to the MCP host.

**Rejected because:**
- It cannot run third-party stdio MCP servers without building and operating a
  second sandbox runtime outside Firecracker/VZ.
- It duplicates TLS, credential resolution, OAuth refresh, user-scoped
  credentials, and host allowlisting that `engram-egress-proxy` already owns.
- Putting MCP state and call execution in the coordinator/worker introduces a
  separate session authority that conflicts with ordinary VM checkpoint,
  eviction, resume, and migration.
- Flattening external MCP servers into `ENGRAM_TOOLS` loses native harness MCP
  features (Claude's `ToolSearch` lazy schema loading, native `mcpToolCall`
  transcript items, structured MCP content blocks).
- Host-side JSON-RPC gating in `engram-egress-proxy` provides the same
  credential isolation and fail-closed per-tool allowlist without adding a new
  runtime service or altering VM lifecycle.

### B. Overloading `IntegrationInject` with an empty `header_name` for no-auth servers

Represent `credential: { source: "none" }` as an `IntegrationInject` with empty
`header_name`, empty `secret_ref`, and `mint_source: None`.

**Rejected because:**
- `engram-coordinator/src/egress/injections.rs` enforces that an inject with no
  credential source is a policy-shape defect and skips it.
- `engram-egress-proxy/src/inject.rs::check_static_header_name` explicitly
  rejects empty header names, and `InjectEntry` fails closed with `503` when a
  credential is unavailable.
- A dedicated trailing `gates: Vec<IntegrationGate>` / `Vec<EgressGateEntry>`
  keeps `IntegrationInject` strictly credential-bearing and works across all
  ADR 0128 build capability profiles.

### C. Separate `provider: "mcp"` namespace outside connectors

Store MCP servers in a standalone table and grant model separate from
connectors and integration powers.

**Rejected because:**
- Existing providers (Datadog, Linear, GitHub, Sentry, Notion) would split into
  two duplicate connection cards, two credential stores, and two grant surfaces.
- Slotting `mcpTool` into `Connector.operations` lets every custom MCP server
  be a normal connector in the catalog with its own icon, credentials, powers,
  and audit identity, while dual-surface providers share one connection and one
  set of powers.

## Rolling-Deploy and Rollback Safety

- **Deploy enforcement before writers.** Wire v41 (retained by v42) appends `mcp_injects`
  and `gates` to the session policy. Both the stored and wire policies keep
  MCP credentials in `mcp_injects` only. An older reader skips this collection.
  Putting an MCP matcher in ordinary `injects` would let that reader authorize
  any POST to the endpoint. Reject that shape. Resolve all headers for an
  MCP endpoint or fail the boot. Never derive git credentials from MCP grants.
- **An older reader can still discard a public gate.** An independent host
  permission can then permit unfiltered traffic. Verify that the rollback
  release enforces the policy and reads stored connector definitions and
  profile selections before enabling writes. A switch that stops new writes
  cannot protect a stored policy on resume. Keep compatible readers while
  any stored sessions or profiles need them.
- **Intermediate builds refuse gated policies.** Check create, live apply,
  warm capture and replay before changing any bindings or registrations.
  Remove the temporary refusal only when both HTTP paths enforce the rules
  and the host verifies the daemon protocol.

- The surface and tool fields fit in existing JSON. ADR 0130 requires
  additive storage for identity bindings and client registrations.
  Its reader and rollback requirements also apply to combined launches.
- **JSON forward/backward compatibility**: every new field on
  `IntegrationPolicy`, `IntegrationInject`, and `IntegrationObserve`
  (`gates`, `mcp_tool`, `success_no_mcp_error`) carries `#[serde(default)]` and
  `skip_serializing_if` for empty defaults, so pre-upgrade coordinators decode
  new policies and post-upgrade coordinators decode persisted policies on resume
  (pinned by a previous-shape deserialization test mirroring
  `the_previous_inject_shape_reads_a_new_policy`).
- **Positional bincode wire compatibility**: `mcp_tool`, `success_no_mcp_error`,
  and `SessionEgressPolicy.{mcp_injects,gates}` are strictly **trailing** fields, bumping
  `WIRE_VERSION` and updating `engram-protocol/tests/wire_golden.rs`. Host and
  coordinator roll in lockstep per the existing wire-version contract.
- **No behavior change for existing profiles**: omitted `surface` defaults to
  `"cli"` for dual-surface connectors; `ENGRAM_MCP_SERVERS` is emitted only
  when a session has at least one active MCP server.

## Phasing

Keep the harness probe, policy contracts and proxy enforcement as the
first three changes. Introduce ADR 0130 before the connector rewrite.
Then deliver endpoint and surface definitions, binding storage and the
shared launch resolver in that order. Rebase the harness consumers on
the resolved descriptors. Add OAuth metadata and client registration,
then consent and machine access, before publishing the authoring UI.
Extend the shared VM tests before activating built-in connectors.
The phases below group the work by responsibility.


### Phase 0 — Harness spike (pre-code gate)

Verify three runtime details against the pinned `claude` and `codex` binaries
before writing harness code:

1. Exact JSON schema for `claude --mcp-config --strict-mcp-config` HTTP
   (`type: "http"`, `url`) and stdio (`type: "stdio"`, `command`, `args`,
   `env`) entries, plus confirmation that omitting `alwaysLoad` routes tools
   through `ToolSearch`.
2. Exact TOML schema for `CODEX_HOME/config.toml` `[mcp_servers.<name>]` HTTP
   and stdio entries, whether `enabled_tools` is supported, and how Codex
   handles `GET <mcpEndpoint>` returning `405`.
3. Confirmation that neither CLI triggers interactive OAuth when the proxy
   injects `Authorization` and upstream responds `200 OK`.

Record spike findings in this ADR before starting Phase 2.

### Phase 1 — No-auth `gates` and host MCP proxy gating (Rust + Orchestrator)

- **Rust**: add `IntegrationGate`, `EgressGateEntry`, trailing `mcp_tool` /
  `success_no_mcp_error` / `gates`, bump `WIRE_VERSION` + `wire_golden.rs`,
  pass `gates` through `engram-coordinator/src/egress.rs`, and implement
  `crates/engram-egress-proxy/src/mcp.rs` (`tools/call` fail-closed gate using
  `glob_match`, `tools/list` JSON + SSE response filter, `NoMcpToolError`
  observation, HTTP/1.1 + HTTP/2 tests). Verify `cargo check` and tests with
  both default features and `--no-default-features` (ADR 0128).
- **Orchestrator**: add `NoneCredential`, `McpToolMatch`, `McpFacet`,
  `ProfileIntegrationGrant.surface`, `projectPolicy` (`gates` +
  `mcp_tool` + surface filtering + conflict check), and
  `projectMcp`. Update `projectCli` to skip `"mcp"`
  connectors and annotate `"both"` connectors.

### Phase 2 — Harness consumers and Firecracker / VZ e2e

- Wire `ENGRAM_MCP_SERVERS` in `engram-harness-claude` (including plan-mode
  `writeTools` backstop) and `engram-harness-codex` (unified `config.toml`
  writer).
- Update `deploy/bundles/integrations-cli/bin/engrams-integrations` and
  `skills/integrations/SKILL.md` for `"both"` surface notes.
- Add Firecracker and VZ integration tests covering:
  1. Authenticated remote HTTP MCP: secret never enters guest, granted tool
     succeeds, ungranted tool returns `403`, `tools/list` hides ungranted tools.
  2. Public no-auth remote HTTP MCP (`gates` path): granted tool succeeds,
     ungranted tool returns `403`, `tools/list` hides ungranted tools.
  3. Stdio MCP inside guest: no-auth local tool and proxy-authenticated
     external HTTPS call via `dummyEnv`.
  4. Checkpoint/resume survival for a session with active MCP integrations.

### Phase 3 — Tool discovery, custom connector UI, profile toggle, and built-in adoption

- Add `DiscoverMcpTools` RPC (orchestrator + `IntegrationOpService`).
- Update `CustomConnectorModal` (no-auth, MCP facet, `MCP tool` rows, Discover
  tools button) and profile editor (`Surface: CLI | MCP | Both` control).
- Adopt the `mcp` facet on a split-coverage built-in connector (Datadog
  `profiling:read` alongside `pup` via `"both"`) and one dual-surface
  connector (for example, Linear). Record the rollout checks below before
  accepting this decision. Track identity acceptance separately in ADR 0130.

## Implementation evidence before the identity rewrite

The following results describe the initial implementation. Repeat affected
checks after the shared resolver replaces the original compiler.

### Phase 0 results — pinned client probe

Run `python3 scripts/mcp-probe.py /path/to/claude /path/to/codex` with
Claude Code 2.1.285 and Codex 0.161.0. The probe uses temporary homes, a
local model stub, and local JSON, SSE, and stdio servers. Both clients called
the echo tool over all three connections. Both completed calls after the
fixture returned 404 for an expired HTTP session.

- Claude accepts the strict JSON configuration above. With ToolSearch on,
  the first request included the always-loaded bridge and omitted external
  schemas. A PreToolUse hook denied `mcp__local__other` before execution.
  Claude continued after GET returned 405 and discovered both tool pages.
- Codex accepts the TOML entries next to a custom Responses provider.
  Its app-server inventory included only the first page in this probe.
  `enabled_tools = ["echo"]` selected the tool. `["ech*"]` selected none.
  Use exact stdio names for native filtering. No relay is required for exact names.
- Codex probed OAuth metadata even on a server that accepted requests.
  Deny unrelated paths and allow the MCP client to continue. Neither
  client required interactive login. The probe does not exercise real
  host injection, provider accounts, or the production VM network.

### Host enforcement

The proxy resolves gated hosts through the DNS policy, so an MCP-only
grant needs no independent network permission. The host checks daemon
protocol v2 on the same connection it uses for gated apply and replay.
A daemon restart therefore cannot redirect a policy to an older reader.
The coordinator validates MCP policies on admission. Capture requests
cannot carry integration gates. MCP is available without a deployment
flag. A process-wide opt-in would also disable CLI powers that use MCP,
including Datadog profiling. The host enforces the same policy on replay.

### Connector compilation

A remote MCP grant uses only the exact endpoint host. The compiler puts
authenticated rules in `mcp_injects` and public rules in `gates`. Neither
collection needs a separate network allow entry. An MCP operation can explicitly
include the CLI in its `surfaces` list. The compiler emits
no native server in CLI mode.

The profile stores the surface on each connection grant. Older update
requests retain an existing selection. The launch snapshot carries
`mcpServersJson` only when the session has native servers. Children use
the saved descriptors, bundles and policy. The input compiler reserves
`ENGRAM_MCP_SERVERS` across profile and trigger environment merges.

Stdio binaries can come from the image, the integrations bundle or an
administrator upload. Runtime package installation remains unavailable,
as it does for the CLI facet. The admin who configures an uploaded server
must own its catalog bundle.

### Harness integration

Both adapters reject invalid descriptors and duplicate names. Claude
combines external servers with the internal bridge in strict mode. Only
the bridge sets `alwaysLoad`. The hook checks external grants and denies
write patterns in plan mode.

Codex writes its provider and server tables to one private file. It sends
`enabled_tools` only for exact selections. If any pattern contains a star,
the pinned client cannot express that selection. HTTP still has the host
gate. A stdio server with a wildcard selection can show all its tools in
Codex. Use exact names for that model guardrail. No relay runs in the guest.

### VM validation

The existing Firecracker proxy test and VZ egress test use one TLS fixture.
The fixture checks public and authenticated lists, direct denials, allowed
calls and a local stdio process with and without an outbound API call.
It repeats the checks after a checkpoint in the same boot. The stdio
process is a shell fixture. The pinned client probe tests real harness
protocol behavior separately.

The live VZ egress test passed locally with the staged test image. The
Linux Firecracker test passed cross-target Clippy. The KVM run remains
a release requirement. Both targets already run in the VM lanes.

### Discovery and authoring

Only administrators can start discovery. A draft must supply its own
header values. Save the connector before using a managed credential.
A profile identity cannot be used for sessionless discovery. The coordinator
pins one public IPv4 address and prohibits redirects. The exchange has
a 20 second deadline, a 2 MiB total response budget, a 16 page limit,
and a 1024 tool limit. The editor treats only an explicit read-only hint
as read access. An administrator reviews the proposed powers before save.

Session Overview uses the task launch snapshot. It receives names and
powers without server URLs, arguments, or environment values.

### Built-in connectors and activation

Datadog uses twelve exact names from the
[profiling tool list](https://docs.datadoghq.com/mcp_server/tools/).
The CLI uses the same rules as the native server. A REST grant alone
does not open the profiling host. There is no generic POST rule.

Linear uses the [Streamable HTTP endpoint](https://linear.app/docs/mcp).
The connector maps a subset of the [published tool inventory](https://www.speakeasy.com/product/mcp-gateway/catalog/linear)
to existing powers. The default CLI keeps GraphQL on the API host.
MCP uses separate consent at the [MCP issuer](https://mcp.linear.app/.well-known/oauth-authorization-server).
Verify both harnesses with that account before release.

1. Deploy compatible readers and the enforcing proxy. Verify wire v42 and
   daemon v2 across the fleet. The scheduler excludes hosts with a different
   wire version. Check capacity during the roll.
2. Use a controlled profile to test allowed and denied calls, list filtering,
   renewal, restore and child sessions. Check both clients against both vendors.
3. Keep a rollback build that enforces stored policies and accepts the
   Datadog profiling rules. A pre-MCP reader cannot safely resume all sessions.
4. Check denial, credential, filtering, discovery and startup errors.
   Exclude credentials, arguments and bodies.

Implementation chain through authoring: `cab98247f`, `09dadecbf`,
`7774b7715`, `253dadb87`, `169464065`, `31954c18d`, `b30e4edb6`,
`ed6664dd8`, `ae2408efc`, `9804f3972`, `c10d33c4a`. The authorization
changes are recorded in ADR 0130. Record the built-in release commit
and canary evidence before acceptance.

## Restore and provider checks

The Linear rules landed in `793eeb846`. A personal Linear grant returned
95 tools during administrator discovery. The mapped names were present.
A VZ guest with only issue read access saw `get_issue`, `list_comments`
and `list_issues`. A read succeeded. A direct `list_teams` call returned
403. The same checks passed after idle eviction and restore.

The first restore lost DNS access. A plain VM skipped the frame that
registers its policy on the destination host. Commit `c5b6d7de8` sends
a readiness frame for a plain VM with a policy and shares one secret
resolution between the guest and the proxy. Commit `6bb5c1f93` limits
early renewal to the final 30 seconds of a five-minute binding lease.
Commit `9f646366a` records the visible powers with the selected account.

The live check used a plain VM. It does not cover the complete harness
and provider matrix. Verify canary and rollback behavior before acceptance.

The VZ check also passed after a supervised proxy restart with the VM
active. A separate slow start exposed a race. A daemon that missed the
readiness deadline could bind the port after the supervisor started its
replacement. The next VM launch failed closed. Commit `b8d640cdc` reaps
an unconfirmed child before retry. The regression test uses a zero
deadline and checks that the child has exited.

### Activation boundary and child sessions

The Datadog profiling seed is a separate release after reader deployment.
Enable coordinator admission, then the orchestrator writer, before deploying
that release. The writer checks the generated rules even when no server is
visible to the model. Keep the seed release out of deployments with writes
disabled. Restore the compatible seed release before disabling new writes.
Do not downgrade a running host or its policy reader.

The launch snapshot stores the generated CLI environment, native descriptors,
selected bundles, published capabilities and original egress authority.
A child checks the original credential owners and uses these saved values.
Only historical CLI snapshots without the generated environment use the
legacy CLI projection. Retire this read path when those snapshots expire.

The separate Datadog activation commit is `2a733e052`.

## Enforcement and session behavior

Each session reports its own frozen MCP powers and account type. Launch,
profile validation and account preflight use the same connection resolver.
An MCP write operation takes precedence over a read label on its power.

Codex uses command overrides when a user configuration file exists. A plan
turn uses the read-only sandbox with interactive approvals disabled. Codex
denies calls that require approval in this mode. The external sandbox permits
them in build mode. A read-only HTTP server relies on the host tool gate.
For mixed servers and stdio, only exact read names bypass approval. Write
patterns take precedence. Reads granted only by a glob can be unavailable
in plan mode. Claude checks the requested tool in its plan hook. These
controls guide planning. The session policy still governs outbound access.

Restricted endpoints reject stream resumption with a cursor. The proxy
cannot associate the cursor with the original list request. An ordinary
GET is still available. A filtered list preserves the upstream error status
and authentication challenge and discards the error body.

The two VM tests destroy the source sandbox, restore into a new one and
register the policy for its egress identity. They exercise transport and
authorization. The fixture supplies the registration directly. It does not
exercise the coordinator or a live model. VZ can use its disk fallback.

### Connector reads and streaming lists

Only built-in definitions are cached across operations. A fresh launch
reads custom definitions from the database. A failed read stops planning.
Restored sessions retain their recorded policy.

The proxy inspects restricted tool lists for up to 30 seconds. HTTP/1.1
and HTTP/2 use one decoder. A complete matching SSE reply ends the list
even when the server keeps the stream open. The byte limit still applies
to the full list, including events that precede the reply.

The profile editor shows CLI and MCP account status separately. A new
grant defaults to MCP when the provider uses native consent and the CLI
account is absent. Existing grants retain their surface. The catalog
identifies HTTP servers that need a tool grant when Both is selected.

### Admission and replay checks

Profile save resolves surfaces and credential requirements without acquiring
credentials. Preflight and launch assess the same connections and project the
same policy. Host authorization also applies to MCP operations used by a CLI. Server names cannot end in an underscore because
the harness uses two underscores to separate the server from the tool.

On bulk replay, the daemon removes any stale registration for an invalid
gated policy, logs the rejection, and processes valid peers. An individual
apply still rejects an invalid policy before replacing a registration.
