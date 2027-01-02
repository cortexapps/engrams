# ADR 0131: Amazon Bedrock for agent sessions and orchestrator inference

Status: Proposed (2026-12-15)

Builds on [ADR 0117](0117-first-class-model-routers.md) (model routers),
[ADR 0119](0119-block-based-automation-workflow-engine.md) (automations),
[ADR 0121](0121-node-local-egress-proxyd.md) (host egress),
[ADR 0122](0122-aws-backend-support.md) (AWS clients) and
[ADR 0127](0127-generic-federated-credentials.md) (credential minting).

## Summary

Establish the shared model router contract with OpenRouter first. Move
its session, title and decision calls behind the contract and verify
existing deployments before adding Bedrock. Each router declares the
operations it supports. Each target declares its own capabilities.

Any administrator-approved Bedrock model can serve any inference purpose
for which it has the required capabilities. Check each purpose separately.
For example, a model can generate task titles even if it cannot call tools.
One model can serve several purposes, or each can use a different model.
When both Bedrock and OpenRouter can serve the same model for a task,
the model picker shows a separate entry for each router.

An administrator can restrict all managed calls to Bedrock or OpenRouter.
This includes calls before a session exists. For example, Slack Smart
Routing can send the opening message to a model to select a profile.
A setting on that profile comes too late.

Implement the same contract for Bedrock. Start with Claude Code and
Codex sessions. Add task titles and automation decisions, then enforce
the deployment policy on every managed path. Use short-term Bedrock bearer
tokens from an AWS Identity and Access Management (IAM) role first. Add
AWS Signature Version 4 (SigV4) for deployments that prohibit bearer
tokens. Both methods keep AWS credentials outside the guest.

## Context

The orchestrator already chooses a harness and a model router separately.
It checks model policy before launch. The harness receives a model, an API
base URL, a protocol and a placeholder. The host proxy supplies the secret.
Several parts of this path assume that every router works like OpenRouter.

- `orchestrator/src/model-routers/registry.ts` requires a secret name and
  both protocols. `connected.ts` checks for that secret. `catalog.ts`
  parses every catalog as an OpenRouter response.
- `orchestrator/src/rpc/model-routers.ts` checks the secret independently
  and builds OpenRouter links for every model. The settings panel assumes
  that every router needs an API key.
- `orchestrator/src/rpc/task-create.ts` permits the router host and brokers
  a key for that host. Any program in a guest can construct another request
  to the same host. A launch check alone cannot restrict its model.
- The Claude harness sets all model tiers and the subagent model. The Codex
  harness writes an OpenRouter provider into its configuration even though
  the wire protocol is the OpenAI Responses API.

Two other callers bypass the harness. The task title consumer sends part
of the first prompt to OpenRouter. The automation `decide` block uses the
OpenRouter Decisions API. Other blocks use its probabilities to choose
branches. The Bedrock adapter must preserve the meaning of these values.

## Goals and non-goals

- Let the same deployment offer native providers, OpenRouter and Bedrock.
  Preserve current behavior until an operator changes the configuration.
- Let a deployment run all managed inference through one router. A
  failed call must never cause a call to another provider.
- Keep the same session, tool, usage and resume behavior on Firecracker
  and VZ. A deployment can use Bedrock without moving its storage to AWS.
- Keep the existing harnesses and proxy. Do not give the guest general
  AWS access or add a public signing service or an inference relay.
- Limit the guarantee to model calls that Engrams manages. It does not
  establish network isolation for arbitrary user programs, external tools
  or third-party services. Those require their own egress policies.

## Decision

### 1. Select a route for each purpose

The deployment sets `allowedRouters` and `allowNativeProviders`.
Administrators set defaults within that policy. A route identifies the
purpose, router, target, protocol, API operation, adapter version and
configuration revision. The policy revision records which rules applied
when the resolver authorized the route. Save both revisions with it.

| Purpose | Selection | Required Bedrock capabilities | If the Bedrock route cannot run |
| --- | --- | --- | --- |
| Agent session | Task, then profile, then deployment default | Harness protocol, streaming, tool calls and results, and follow-up turns with local history | Refuse the launch or report a turn error. |
| Task title | Administrator's title model | Text input and a result that passes the title schema | Keep the existing title. |
| Automation decision | Saved selection or explicit inheritance of the decision default | Valid answers, scores and distributions for the requested question types | Apply the block's error policy. |
| Slack Smart Routing | Administrator's routing model before session creation | Decision capabilities and a passing routing evaluation for this version | Use the default profile or ask the user to select one. |

Each caller declares its purpose, inputs, expected output and required
features. The shared resolver checks deployment policy, caller permissions,
router readiness, supported operations and target capabilities. For
sessions it also checks the harness protocols. If several adapters qualify,
use a stable order for that caller. Ask the router to compile the selected
route. The resolver persists it with the session, title event or workflow
run before VM creation or dispatch. Recheck policy on retry. Never select
another route to recover from a failure.

**Model picker.** Use one searchable list across all enabled routers.
Users can select a model without first choosing a router. Offer only
models allowed for the caller and purpose. For sessions, also check
compatibility with the selected harness. Show the router name beside
the model in the list and after selection. A search for `Model A`
can return both `Model A · Bedrock` and `Model A · OpenRouter`.

Identify each routed entry by its router ID and exact target ID. Use
the pair to mark, save and restore a selection. A task override replaces
the whole pair, even when only the router changes.
If a saved choice becomes unavailable, keep its label and show why.
Never switch to the same model on another router automatically. Keep
direct access and inheritance distinct from explicit router choices.

Keep the ADR 0117 meaning of a saved profile with no router. It selects
the native provider. A deployment default applies to new launches without
a profile and to profiles that explicitly inherit the default. Save that
choice separately. An administrator must update a native profile before
using it where native providers are disabled. Reject an incompatible
selection. Never reinterpret a native model alias as a Bedrock target.

Use the same resolver for the web, CLI, API, saved profiles, automation
runs, editor dry runs and draft sessions. PR review uses the session path.
A child inherits the route of the calling session.
Read it from the task session row by task ID and caller session ID. A
task can have workers on different routes. Its first launch snapshot
cannot identify which worker made the call. Treat an allowed override
as a new selection. Check the resulting route and current policy again.

In a mixed deployment the background defaults are independent of the
session route. Show them when an administrator enables Bedrock. In
particular, choosing Bedrock for a session can still leave its title or
an earlier routing decision on OpenRouter. Let the administrator disable
these calls from the first release. Never infer consent to use a different
provider from the presence of its key.

### 2. Define the shared model router contract

The registry maps a router ID to an implementation. It has no required
secret name or fixed protocol set. A router can support session routing,
text generation, decisions or any combination. Titles need text generation.
Slack Smart Routing needs decisions. Router support alone does not qualify
every target for that operation.

| Operation | What the router returns |
| --- | --- |
| Describe | Stable ID, label, supported operations, session protocols, defaults and the setup fields or actions for administrators. |
| Check readiness | Configuration revision, readiness for each operation and a safe explanation of missing configuration or failure. No credential values. |
| Discover | A complete set of targets for the requested operation and revision or an error. Each target has an ID, label, operations, protocols and features. Links, limits and prices are optional. |
| Compile | A route for the exact authorized selection or a typed error. A session gets client settings and a separate host rule. A background call gets an operation and a reference to the configured client. Neither contains credentials. |
| Generate text or decide | The requested result, usage and cost when known, or a typed error with retry information. The caller validates the result and applies its error policy. |

The router owns provider configuration, discovery and authentication.
Keep AWS role selection, Region rules and request signing inside the
Bedrock implementation. The shared resolver applies the same checks to
all routers.

The resolver rejects a changed revision or a compiled route that differs
from the authorized selection. The catalog service commits a complete
refresh atomically. On failure or partial results, keep the last complete
catalog and record the error. A refresh for one operation cannot mark
another operation's targets unavailable.

Use one readiness check in `connected.ts`, manual and scheduled refreshes
and `rpc/model-routers.ts`. Settings render the supplied setup actions,
readiness and optional links. Only administrators can inspect setup or
change policy. In `rpc/task-create.ts`, pass the compiled protocol, model,
base URL and placeholder to the harness. The harness configures its
client for that protocol. Forward the router's compiled egress rule to
the coordinator. Reserve the route fields against overrides.

**OpenRouter first.** Its implementation checks the organization key,
resolves the configured host and compiles the existing brokered grant
for that host. Preserve its provider ID, protocol paths and model defaults.
Use its chat client for titles and its Decisions client for decisions.
Move the tool filter out of the discovery query and parser. Apply the
existing non-batch, text and tool requirements to session choices only.
For the migrated bindings in section 5, the OpenRouter adapter declares
the existing chat or Decisions operation for the exact target, including
an ID resolved at run time. No session catalog row or new probe is
required. This supplies capability information only. The resolver still
checks authorization. Apply normal discovery checks to new selections.

**Bedrock catalog.** Bind the AWS account, source Region, endpoint, role
and authentication method to a configuration revision. A caller cannot
override them.

Start with one active Bedrock configuration per deployment. The operator
specifies the source Region, a dedicated inference role and the allowed
targets. Derive the public `bedrock-runtime.{region}.amazonaws.com` host
from the AWS endpoint rules for the commercial partition. Do not accept
an arbitrary base URL from a profile.

The first session adapters use two [Bedrock Runtime APIs](https://docs.aws.amazon.com/bedrock/latest/userguide/endpoints.html).

| Bundled client | Router protocol | Base path | Allowed request |
| --- | --- | --- | --- |
| Claude Code | `anthropic_messages` | `/anthropic` | `POST /anthropic/v1/messages` |
| Codex | `openai_responses` | `/openai/v1` | `POST /openai/v1/responses` |

Any harness that declares a compatible protocol can use the route. Do not
infer compatibility from a model family or harness name. For example,
Chat Completions support alone cannot satisfy a Responses client. A
harness can add an adapter for another API such as `ConverseStream` if
it preserves the required stream, tool and history behavior. The host
must support the corresponding request checks before use.

Discover foundation models and system-defined inference profiles with
`ListFoundationModels` and `ListInferenceProfiles`. Read all pages.
Use the operator's target policy as the upper bound. Do not filter the
catalog by agent features or a fixed list of model IDs in code. A new
model that works with an existing adapter needs no code change.

Use [model metadata](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_FoundationModelSummary.html)
for facts such as input and output types and streaming support. Verify
the remaining requirements with an operator-authorized probe for the
purpose. Use test data and the same target, endpoint, permissions and
adapter as the proposed route. Catalog refresh alone makes no inference
calls. Record the configuration revision, target, purpose, API operation,
client version and adapter version with the result. Recheck when those
inputs or the required features change. An unknown capability blocks
only the routes that need it.

Use the same checks for display and dispatch. Show the configuration,
last successful refresh, errors and why a target is unavailable for a
purpose. Discovery alone proves neither permission to invoke a model
nor support for an API.

The [Responses API](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html)
has no Runtime model list and does not accept application inference profiles.
Leave application profiles and additional endpoint families for later work.

For a fixed Region policy, allow in-Region models and explicitly approved
geographic profiles. Resolve each profile with `GetInferenceProfile`
from the source Region. Record the approved destinations in the revision.
Block new launches and renewals on a change outside that set, even when
a previous catalog is available. Enforce the same limits in AWS.

[Global profiles](https://docs.aws.amazon.com/bedrock/latest/userguide/global-cross-region-inference.html)
can gain [destination Regions](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html).
Their authorization includes a Region-independent resource. Exclude them
under a fixed Region policy. Allow them only if the operator explicitly
accepts all current and future commercial destinations for that target.

Keep the `enabled` and `user_enabled` session gates from ADR 0117.
New targets start disabled. A complete refresh marks missing targets
unavailable for the operations it covers. Check current policy at launch.
Scope catalog and policy to the configuration revision so a change of
account, Region or role cannot inherit approval for an identically named
target. Keep prior revisions available for sessions that refer to them.

### 3. Enforce the compiled Bedrock session route

Record the resolved route with the task session before the coordinator
creates the VM. Send the coordinator a typed inference rule with the same
revision, target, protocol, API operation, destination and credential
method. Keep router authority separate from connector grants. Reject
conflicting grants or secret substitutions on the reserved destination.

Keep `ENGRAM_MODEL_ROUTER_*` as the harness interface. Supply a fixed
non-secret value where a client requires an API key. Never register that
value for general placeholder substitution. Remove native provider
credentials, endpoint overrides and native model hosts from the launch.
Pin Claude's tiers and subagents to the target. Make the Codex provider
name and URL follow the route. Neither client needs AWS SDK credentials.

The host must report support for the rule and its credential method.
Apply [ADR 0111](0111-honest-egress-registration.md) to this mandatory rule.
Persist the rule before acknowledging it. Require a positive result for
the exact binding and rule revision on initial apply, adoption and replay.
The current bulk sync can report success while retaining a previous
policy. A failed or missing result must block the affected binding until
the proxy confirms the required rule. Preserve unrelated sessions. A
missing proxy blocks launch and resume. Use Process for fake tests only.

For each request the proxy performs these checks before authentication.

1. Match the session, TLS server name, authority, port, method and exact
   path. Deny redirects, tunnels, upgrades and other operations on this
   host. Permit only query parameters verified for the selected adapter.
2. Read a bounded JSON request. Reject ambiguous framing, unsupported
   encodings and duplicate keys. Match the exact target, including any
   profile prefix. Messages and Responses require `model` in the body.
   For APIs that put the target in the path, such as
   [ConverseStream](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html),
   build the expected path from the saved target. Reject missing or
   conflicting targets. Limit concurrent buffered bytes per session
   and per host.
3. For Responses, require `store: false` on the outgoing request. Set it
   when absent. Reject `store: true`, `previous_response_id` and background
   jobs. Bedrock stores responses by default in a project shared by
   callers. The client must send its own history. Keep tool execution in
   the sandbox and reject unsupported server-side tools.
4. Build the outbound request from allowed headers. Remove client
   authentication and AWS signing fields. Apply the configured credential
   to the final request. Stream the response with backpressure and cancel
   upstream work when the caller disconnects. Never replay a submitted
   inference request in the proxy.

Apply the same rules to HTTP/1.1 and HTTP/2. Bind them to the session
even if a broader network grant allows the host. Never forward an
unvalidated request to that host without inspection.

### 4. Use short-term tokens first

The orchestrator's credential broker uses a workload identity to assume
the configured inference role through AWS Security Token Service (STS).
The operator grants the workload permission to assume only that role.
Keep discovery permissions on the control plane. Do not reuse the host's
storage role or accept a role ARN from a session.

Grant the inference role only the required `bedrock:InvokeModel` and
`bedrock:InvokeModelWithResponseStream` permissions. Include the profile
and its backing model resources for cross-Region inference and the default
project where the selected API requires it. Restrict the STS session
policy to the selected target and its required resources. Check the
account and role before use. Where applicable, restrict backing models
to the approved profile with the `bedrock:InferenceProfileArn` condition.
Reject a target if its policy exceeds the [STS session limits](https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRole.html).
Never broaden a policy to fit. Apply AWS [bearer token controls](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys-permissions.html)
to permit only short-term tokens in this mode.

Use [AWS's token generator](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys-generate.html)
with the assumed credentials and source Region. A short-term token inherits
the role session's permissions. Its lifetime cannot exceed the remaining
session lifetime or 12 hours. Track the earliest expiry and allow for clock
skew. The browser and guest never receive the token.

Extend the credential refresh path for model routes. The current
deployment bearer authenticates membership in the fleet. It does not
identify the calling host. Require an authenticated, encrypted channel
on both the broker and proxy hops. Bind the caller's verified identity
to the assigned host. Refuse Bedrock configuration where the deployment
cannot supply these guarantees.

Use the session, host, sandbox and [binding epoch](0073-binding-epoch-and-durable-delivery.md)
to identify the assignment. The host's own lease epoch can change during
an agent roll. It cannot identify a session assignment. Check the binding
and rule revision on apply, replay, removal, renewal and each reply.
Ignore a late result for a previous assignment.

1. Persist only the rule and a reference to the saved route in the session
   and host egress records. The proxy requests a credential before first
   use. Keep the rule in force while the credential is absent.
2. The coordinator authenticates the host and checks the current assignment,
   live session and exact rule. The broker checks the saved session route,
   revision and purpose. It rejects an expired or revoked authorization.
   A connector grant cannot authorize this request.
3. Return a bearer value and expiry through the authenticated, encrypted
   control path. The proxy sets the bearer token in `Authorization` once,
   after all request checks. The caller cannot supply a second header.
4. Cache only in trusted memory. Key by session, assignment, purpose, route
   revision and target. Combine concurrent refreshes. Use the same refresh
   window in the broker and proxy so the broker returns a fresh token.
   Retry a transient mint failure with backoff only until hard expiry.
   Reject new calls after expiry or an explicit denial. Let an authorized
   stream finish without changing its credentials.

**Launch policy and revocation.** The two model switches in ADR 0117
control new launches, including children. Changing them leaves existing
sessions on their saved route. To stop an existing route, an operator
can revoke its revision. A revoked revision cannot resume or mint again.

Keep authorization and AWS credential expiry separate. Limit a grant to
the earlier of five minutes from issue and the coordinator's current
[binding lease deadline](0116-binding-leases-and-explicit-release.md).
The normal host lease defaults to 45 seconds. Renew before the deadline
with an allowance for clock skew. A renewal checks the assignment and
revision but can reuse a valid credential. If ownership moves early,
withhold the new grant until the old proxy confirms removal or its last
grant expires. Record that deadline durably before returning a grant.

Check the shared binding again just before each outbound request, including
new streams on an existing HTTP/2 connection. An explicit denial revokes
it immediately. A transient error cannot extend either deadline. A late
renewal cannot restore a revoked grant. Only submitted calls may finish.

On eviction, reassignment or session end, remove the old binding and
discard its credentials. Restore the rule from the saved route and mint
again after assignment. A host-agent roll can keep the existing proxy and
its active streams. A new proxy must recover the rule before accepting
traffic. A new binding needs fresh authorization.

### 5. Authorize background calls by purpose

The orchestrator uses the shared resolver without a guest, session grant
or proxy. Check a background grant for the purpose, router and target
on each call. Check current policy, readiness and the saved revision
even on a cache hit. A disabled purpose makes no call. New selections
require explicit authorization. A title grant cannot authorize a decision,
a session or connector access.

**Upgrade OpenRouter before adding Bedrock.** Today these calls require
an OpenRouter connection. They do not consult the tool-filtered session
catalog, where a missing policy row means disabled. Before switching
readers, backfill the following bindings and their background grants.
Use the configured OpenRouter host. Leave session policy unchanged.

| Existing use | Binding to preserve |
| --- | --- |
| Task titles | OpenRouter chat with `deepseek/deepseek-v4-flash`. Keep this exact ID, including for queued events. |
| Explicit `decide` model | OpenRouter Decisions with the exact saved model ID. |
| Omitted `decide` model, including Slack Smart Routing | OpenRouter Decisions with the existing pin `typesafe/jev-1.13`. An omission does not inherit a new default. |

Migrate the built-in title default and the effective selections in stored
workflow versions, overrides and pending runs. Bind each decision grant
to the original workflow version, block and selection. For an existing
template or reference, preserve the saved expression only in that block.
Resolve it in the step and bind the resulting OpenRouter target before
the first request. A copied or edited graph cannot claim a grant by
omitting fields.

Keep these bindings available independently of the session catalog.
Do not grant session access to make a background call work. A missing
key still skips title generation and returns `decided: false` with
`router_not_connected` for decisions. Restoring a key cannot restore
a revoked grant. Do not change the built-in Slack graph during upgrade.
Publishing a new version can stop active runs, including pending choices.

**Bedrock binding.** Use the Bedrock credential issuer with separate
cache entries for each purpose, target and configuration revision.

Use [Converse](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html)
as the default adapter for titles and decisions when it meets the
requirements. Also accept compatible Messages, Responses, Chat Completions
or model-specific `InvokeModel` adapters. Each adapter builds the request
from the saved route and maps the result to the caller's schema. Apply
the same target and storage rules as for sessions. Adding an adapter here
does not grant a guest access to its API.

Use [structured output](https://docs.aws.amazon.com/bedrock/latest/userguide/structured-output.html)
when available. An adapter can also parse a complete JSON response from
a text model. Validate every result locally before use. Reject incomplete
or invalid output. Neither purpose requires session tools or streaming.

**Task titles.** Save the route or a decision to skip with the source
session and event before the first call. A retry or listener restart
must use the saved selection. If policy now forbids it, skip generation.
Keep the prompt limit, title schema, retry limit and custom title
precedence. On failure keep the original title.

**Automation decisions.** Use the decision operation in the block registry,
draft catalog, editor, dry runs and execution. For new selections, save
the router and target together or explicitly inherit the decision default.
Pin the selection in the run snapshot. Before dispatch, persist the
resolved route and scoring version by run and block occurrence, including
for old snapshots. Reuse them across attempts. Preserve step order and
names from ADR 0119. Replay reuses a recorded answer. A retry before the
checkpoint can incur another charge.

Keep the OpenRouter response mapping, including its handling of absent
confidence or probability fields. For Bedrock, validate the complete
response against the following requirements before mapping it to the
block's existing fields.

| Question | Required result |
| --- | --- |
| `choice` | A supplied option, a probability for each option and a ranking by probability. |
| `score` | A score within the supplied scale, its level and a distribution over the levels. |
| `yes_no` | A probability of yes and the boolean from the existing threshold. |

For Bedrock, require exact question IDs, finite probabilities in range
and complete distributions that sum to one within a documented tolerance.
Reject missing confidence data. A disabled decision route returns
`decided: false`. For an invalid answer or exhausted retries,
honor `onError` (`fail` or `undecided`). Preserve explicit model selections
on existing graphs. Require an explicit migration for incompatible pins.

For custom workflows, the author must opt in to the Bedrock decision
model and review the thresholds in a dry run. Show the model version
and identify its probabilities as estimates. Save the version with the
graph. Record human approval separately from the graph. The drafting
agent can save a graph under its owner's identity ([ADR 0120](0120-automation-drafting-session.md)).
Bind approval to the reviewed definition, route, model and scoring version.
An agent preview cannot substitute for an authorized dry run. Require
fresh approval after any change to those inputs.
Workflow authors assess their own questions. The release tests below
cover the common output contract and the built-in routing decisions.

**Slack Smart Routing.** Keep existing OpenRouter behavior until an
administrator explicitly selects a Bedrock route for new runs. Store
this selection separately from the built-in graph and the general
decision default. Let existing runs finish on their saved route.

For Bedrock, verify how confidence estimates relate to the observed
error rate. Version the route, model, prompt, calibration and thresholds
together. Fit calibration on labeled examples and evaluate on a separate
set. Keep automatic routing off until that version meets the release
criteria below. Apply the same rule when the
profile picker times out. If the user requested a choice, the score
falls below the approved threshold or the version lacks approval, use
an allowed default or stop without launching. An unanswered question
gives no new authority. Preserve channel overrides and continued sessions.
Report the actual provider and omit confidence claims without evidence.

### 6. Enforce the deployment policy

Use one policy for all routers. Allow a routed call only if its router
is in `allowedRouters`. Permit direct use of a harness's native provider
only when `allowNativeProviders` is true. An empty list allows no routers.
Adding a router to the registry never adds it to the policy.

| Deployment | `allowedRouters` | `allowNativeProviders` |
| --- | --- | --- |
| Existing behavior on upgrade | `["openrouter"]` | `true` |
| Mixed deployment with native providers | `["openrouter", "bedrock"]` | `true` |
| OpenRouter only | `["openrouter"]` | `false` |
| Bedrock only | `["bedrock"]` | `false` |

The policy limits which providers may run. It grants no credentials or
model permissions. Apply it in the resolver from Phase 0. Allow an
operator to require one router only after every path enforces the policy.

A check before activation reports incompatible profiles, automations,
pinned models, grants, unfinished workflow steps, live sessions and
resumable sessions. Reject activation until the operator resolves each
conflict. Do not terminate a session or rewrite a saved selection.
Pause new launches and inference dispatches during the final check.
Wait for in-flight calls to providers that the new policy excludes to
finish. Store the transition and policy revision in Postgres. Require
every dispatcher to check the current revision before admitting work.
A stale or restarting worker must wait until it can confirm the policy.
Only report activation after all dispatchers enforce it.

Enforce the same rules in the orchestrator and coordinator.

- Reject disallowed providers, incompatible harnesses and routed requests
  without a verified route. Check native launches against the explicit
  native setting, including direct calls from the operator CLI. Validate
  the saved route on resume, reattach and child creation. A guest-supplied
  environment variable cannot establish a route.
- Block inference clients, discovery jobs and built-in model connector
  grants for excluded routers. For example, Bedrock-only deployments
  block OpenRouter chat even when a key remains in the secret store.
  Check before each dispatch, including queued work and retries.
- If a required policy, role or capability is missing, refuse the operation.
  Keep the local fallback for optional features. Never switch providers,
  targets, Regions or authentication methods after a failure.

### 7. Add SigV4 as a second authentication method

An operator can select `sigv4` instead of `bearer` on a new configuration
revision. Use the same IAM role selection, STS session restrictions,
request checks and expiry rules. A deployment that denies
`bedrock:CallWithBearerToken` must work without generating a bearer token.

Add a separate typed response for temporary signing credentials. Deliver
the access key ID, secret access key, session token and expiry only to the
authorized signer. Keep this material out of the header injection and
placeholder types. Use the host proxy for session traffic and the
orchestrator for its own requests.

Use AWS signing libraries to [sign the final request](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html).
Bind the service, Region, host, method, path, query, headers and payload
hash. Include the STS session token. No component can change signed bytes
after this step. A new attempt needs a new signature. Keep Rust SDK
configuration in `engram-aws` under the TLS rules of ADR 0122.

This resolves the signing question in [ADR 0058](0058-cli-and-mcp-integrations.md)
for Bedrock inference only. General connector signing and delivery of AWS
credentials to guest CLIs remain out of scope.

## Security and accounting

The guest can choose prompt content and run tools. It cannot select the
AWS identity, use the proxy as a general signer or invoke a second model
with the route's credentials. IAM limits the resources even if a client
sends an unexpected request. The proxy enforces the narrower session rule.

Record the purpose, target, Region, credential method, policy outcome,
latency, AWS request ID when available and token usage. Retain only safe
error fields. Exclude bodies, credentials, signed headers and presigned
URLs from diagnostics. Test error responses and streamed chunks for
credential disclosure. Keep AWS invocation logging and retention under
the operator's control.

Record usage per upstream attempt at the proxy for sessions and in the
orchestrator for background calls. Keep missing fields unknown. A
cancelled stream can have partial usage. Harness events summarize turns
and must not be added to the same attempts. Label estimates separately
from AWS billing.

Use the price for the actual Bedrock target and Region when known.
Mark cost unknown when a rate or required usage field is absent.
Do not apply native provider prices or report a missing price as zero.

## Alternatives considered

- **Short-term bearer tokens only.** This reuses header injection and
  lets both clients keep their protocols. Some organizations deny all
  bearer authentication. They could not use this route.
- **SigV4 only from the first release.** This meets those organizations'
  policies, but requires a new credential type and two signing paths before
  the first session can run.
- **Both methods, in sequence (chosen).** The first release establishes
  the request checks and token lifecycle. The second method adds signing
  behind those checks. Both methods need continuous compatibility tests.

A Claude-specific Bedrock mode would leave Codex and the orchestrator
without a route. A single tool-use filter would hide models that can
generate titles. A separate model gateway would add another service that
handles prompts and credentials. The harnesses and orchestrator can
adapt requests directly to compatible Bedrock APIs.

## Rolling deploy and rollback

1. Ship the readers and enforcement checks one release before enabling
   new writes. Keep existing rows and formats readable. Test the previous
   release's session records and persisted egress policies. Check both
   the coordinator and host wire version and the separate proxy control
   protocol on adoption. Update their compatibility fixtures when a
   format changes. A reader must reject an unknown required rule.
2. Backfill background bindings without overwriting revocations or
   duplicating grants. Include writes from old workers until they drain.
   Reconcile again before switching readers.
   Verify that every existing selection retains its authorization.
   Do not enable new selection formats until all executors understand
   them. Remove the old read path after the rollback window closes.
3. Record the minimum compatible release for each enabled method and
   policy. Before rollout or rollback, check all workers, orchestrators,
   coordinators, hosts, proxies and harnesses.
   [ADR 0126](0126-reattach-generation-and-upgrade-drain.md) protects
   live VM adoption. Queued work, saved routes and evicted sessions also
   require compatible readers when there are no live VMs.
4. Stop new Bedrock launches first on rollback. Retain the data, readers
   and credential service for existing sessions. Refuse a downgrade
   below the required release while any saved work depends on it. Keep
   the active policy until an operator explicitly changes it.

## Phased implementation and acceptance

Each phase records its test evidence here. A probe with a local server
can verify the client contract. Only a live AWS test can establish that
IAM, the target and the selected Region work together.

### Phase 0. Establish the contract with OpenRouter

Complete this phase before implementing Bedrock.

- Move OpenRouter behind the shared contract. Verify the configured
  host, key rotation, catalog refresh, model links, both harness protocols,
  brokered grants and session resume. Keep native launches and existing
  model permissions unchanged. Test an incomplete refresh.
- Upgrade a deployment that uses only OpenRouter. Start with an existing
  workflow, a queued title and a pending Slack profile choice. Omit the
  background models from the session catalog and leave their session
  policies absent. Compare title and decision requests and results before
  and after upgrade. Cover explicit, omitted and computed model IDs.
  Include answers without probabilities and a Slack choice that times
  out. Run the migration twice. Verify the same grants, no new session
  permissions and no Bedrock calls. Verify the pending run finishes
  without a change to its workflow version or routing behavior.
- Exercise a retry, replay, a disconnected router and an upstream error.
  Remove the key with a warm client cache. Verify no requests, no title
  change and the existing disconnected decision result. Test revocation,
  a copied workflow, a rolling upgrade and rollback.
- Register a fake third router with one session protocol, a test signer
  that needs no API key, a session model and a title-only model. Omit
  decision support. Allow it in the test policy and authorize both uses.
  Generate a title and keep that target out of the agent picker. Launch
  a compatible session. Reject the title target and an incompatible
  harness before VM creation.
  Verify that the editor omits unsupported decisions and that direct
  execution rejects them without an upstream call. Add only the router
  implementation and its registration to the system under test.
  Require no provider-specific branches in task creation, model selection,
  catalog refresh, automation execution or settings.

### Phase 1. Bedrock agent sessions with short-term tokens

- First probe the bundled Claude Code and Codex versions against a local
  endpoint and then an approved Bedrock account. Record request paths,
  required headers, query fields, tool schemas, usage and stream events.
  Complete a tool call and a follow-up turn with local history. Block
  any unsupported client and target combination.
- Discover a new model ID without a code change. Verify that it starts
  disabled. After approval and a successful probe, offer it to each
  compatible harness, including a custom harness. Reject a protocol
  mismatch before VM creation. Check that a failed probe for one API
  leaves other verified routes available.
- Add the catalog, launch policy, broker, proxy rule, harness changes and
  settings. Test human and programmatic policy, catalog failures, disabled
  background inference, native launches and OpenRouter regressions.
- Give both routers the same model name and ID. In the task composer and
  profile editor, verify that a search returns two labeled entries.
  Select each in turn, save and reopen the profile, then launch a task.
  Check the displayed router and the actual destination. Override the
  profile with the other entry for one task. Disable one entry and
  verify that only its saved selection blocks a new launch.
- Exercise both harnesses on Firecracker and VZ. Check streaming, tool use,
  cancellation, credential refresh, checkpoint, eviction, resume, a host
  roll and reassignment. Verify the actual destination and the absence of
  AWS credentials from the guest, snapshots and persisted policy.
- Use fake clocks and local AWS fixtures in CI. Test wrong hosts, paths,
  model IDs, ambiguous bodies, concurrent refresh, hard expiry, stale host
  requests, missing proxy and mixed versions. Assert zero upstream calls
  for rejected requests. Wire the Firecracker tests into the KVM lane.
  Use Firecracker for isolation evidence and VZ for functional parity.
- Partition a host through reassignment. Delay an old grant and removal
  past a new binding on the same host. Try a new stream on a connection
  opened before denial. Test an invalid rule and a lost acknowledgment
  on both adopted and restarted proxies.
- Pause the upstream after one small, safe event. Require that event to
  arrive before resuming the stream, even with a long credential. Verify
  redaction across chunk boundaries on both HTTP versions. Count one
  attempt per upstream request and test a missing final usage event.

### Phase 2. Bedrock titles and decisions

- Use a model without agent tools for a title through Converse. Verify
  that it remains unavailable for a session that needs tools. Test one
  model for both titles and decisions, then select different models.
  Include a non-Anthropic model and a second API. Verify that a new
  target needs no change to the caller. Reject malformed JSON with and
  without native schema support.
- Test title generation and failure, all three question types, malformed
  answers, dry runs, retries, replay, routing overrides and human choice.
  Verify that the picker for each background purpose lists only eligible
  choices. Check that the editor, saved graph and dry run agree on the
  router and target.
- Change defaults during title redelivery and between a decision call
  and its checkpoint. Verify that neither retry changes provider. Test
  an old graph without a model and a draft that copies approval fields.
  Spawn a child of the second of two workers on different routes.
- Before testing, set a maximum error rate and minimum coverage for each
  built-in decision. Compare with the current model on the same held-out
  examples. Report calibration, accuracy, abstentions, coverage, latency
  and cost. Include unanswered profile choices in the evaluation.
  Test a request for human choice and a change to the confidence threshold.
  Enable automatic routing only for versions that pass. Repeat after a
  route, model or prompt change. Confirm that approval for a custom
  decision cannot enable Slack Smart Routing.

### Phase 3. Enforce Bedrock-only and OpenRouter-only deployments

Run the same tests for each single-router policy. Start with only the
allowed credentials. Repeat with valid alternatives and capture traffic
at test endpoints. Verify that allowed calls succeed and that the picker
offers only the allowed router. Exercise Slack routing before launch,
titles, decisions, child sessions, automation drafting, PR review,
connector grants and direct coordinator admission. Reject native launches.
Force throttling, denied access, expired credentials and a rollback.
Require zero discovery or inference requests to excluded providers.
Attempt a downgrade with no live VMs, one evicted session, a queued
title and a configured alternative provider. It must stop before dispatch.

### Phase 4. SigV4

Check canonical requests against fixed signing vectors. Verify that a
changed host, body or signed header invalidates the signature. Repeat
the session and orchestrator tests with bearer use denied in IAM.
Verify each supported adapter and purpose with temporary credentials
and a refresh. Repeat the target checks for body and path parameters.
Keep each unverified combination disabled. Record the implementation
chain and change this ADR to Accepted after both methods pass.
