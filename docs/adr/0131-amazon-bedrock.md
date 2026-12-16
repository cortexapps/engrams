# ADR 0131: Amazon Bedrock for agent sessions and orchestrator inference

Status: Proposed (2026-12-15)

Builds on [ADR 0117](0117-first-class-model-routers.md) (model routers),
[ADR 0119](0119-block-based-automation-workflow-engine.md) (automations),
[ADR 0121](0121-node-local-egress-proxyd.md) (host egress),
[ADR 0122](0122-aws-backend-support.md) (AWS clients) and
[ADR 0127](0127-generic-federated-credentials.md) (credential minting).

## Summary

Any administrator-approved Bedrock model can serve any inference purpose
for which it has the required capabilities. Check each purpose separately.
For example, a model can generate task titles even if it cannot call tools.
One model can serve several purposes, or each can use a different model.
When both Bedrock and OpenRouter can serve the same model for a task,
the model picker shows a separate entry for each router.

An administrator can also require Bedrock for every model call that
Engrams manages. This includes calls made before a session exists. For
example, Slack Smart Routing can send the opening message to a model to
select a profile. A setting on that profile comes too late.

Add `bedrock` to the model router registry. Start with Claude Code and
Codex sessions. Add task titles and automation decisions, then let an
operator enforce a Bedrock-only deployment. Use short-term Bedrock bearer
tokens from an AWS Identity and Access Management (IAM) role first. Add
AWS Signature Version 4 (SigV4) for deployments that prohibit bearer
tokens. Both methods keep AWS credentials outside the guest.

## Context

The orchestrator already chooses a harness and a model router separately.
It checks model policy before launch. The harness receives a model, an API
base URL, a protocol and a placeholder. The host proxy supplies the secret.
Three parts of this path need changes for Bedrock.

- `orchestrator/src/model-routers/registry.ts` requires a secret name and
  both protocols. `connected.ts` checks for that secret. `catalog.ts`
  parses every catalog as an OpenRouter response.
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
  Preserve current behavior until an operator configures Bedrock.
- Let a deployment run all managed inference with only AWS access. A
  failed Bedrock call must never cause a call to another provider.
- Keep the same session, tool, usage and resume behavior on Firecracker
  and VZ. A deployment can use Bedrock without moving its storage to AWS.
- Keep the existing harnesses and proxy. Do not give the guest general
  AWS access or add a public signing service or an inference relay.
- Limit the guarantee to model calls that Engrams manages. It does not
  establish network isolation for arbitrary user programs, external tools
  or third-party services. Those require their own egress policies.

## Decision

### 1. Select a route for each purpose

The orchestrator resolves a route before it sends input to any model.
The deployment sets the allowed providers. Administrators set defaults
within that set. A route identifies the purpose, router, target, protocol,
API operation, adapter version and configuration revision. A Bedrock
revision binds the AWS account, source Region, endpoint, role and
authentication method. A caller cannot override them.

| Purpose | Selection | Required capabilities | If the Bedrock route cannot run |
| --- | --- | --- | --- |
| Agent session | Task, then profile, then deployment default | Harness protocol, streaming, tool calls and results, and follow-up turns with local history | Refuse the launch or report a turn error. |
| Task title | Administrator's title model | Text input and a result that passes the title schema | Keep the existing title. |
| Automation decision | Saved selection or explicit inheritance of the decision default | Valid answers, scores and distributions for the requested question types | Apply the block's error policy. |
| Slack Smart Routing | Administrator's routing model before session creation | Decision capabilities and a passing routing evaluation for this version | Use the default profile or ask the user to select one. |

Each caller declares its inputs, expected output and required features.
Apply this rule to new purposes as well. The resolver selects an adapter
that meets these requirements for the chosen target. If several qualify,
use a stable order for that caller. Save the route before dispatch.
Keep the same adapter on retry.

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
using it in a Bedrock-only deployment. An incompatible selection is an
error. Do not reinterpret a native model alias as a Bedrock target.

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

### 2. Discover models and check compatibility by purpose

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

Replace the registry's fixed key check and parser with provider operations
for readiness, target discovery and route compilation. Discover foundation
models and system-defined inference profiles with `ListFoundationModels`
and `ListInferenceProfiles`. Read all pages. Use the operator's target
policy as the upper bound. Do not filter the catalog by agent features
or a fixed list of model IDs in code. A new model that works with an
existing adapter needs no code change.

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

Keep the transactional refresh and the `enabled` and `user_enabled` gates
from ADR 0117. New targets start disabled. An incomplete refresh leaves
the last complete catalog intact. A complete refresh marks missing targets
unavailable. Check current policy separately from the catalog at launch.
Scope catalog and policy to the configuration revision so a change of
account, Region or role cannot inherit approval for an identically named
target. Keep prior revisions available for sessions that refer to them.

### 3. Compile and enforce the session route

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

### 5. Route orchestrator calls through Bedrock

The orchestrator makes its own calls with the same route validation and
credential issuer. Authorize them by purpose and configured model with
separate cache entries. They have no guest, session grant or proxy. Check
the programmatic model gate and active revision on each call. A disabled
purpose makes no inference call.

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

**Automation decisions.** Make the decision client a capability of a
router. Use it for authoring, dry runs and execution. Replace the checks
for a particular router in the block registry, draft catalog, workflow
dependencies and settings. Keep the checkpointed step. A replay reuses a
recorded answer. A retry before the checkpoint can incur another charge.

An existing `decide` block with no model selects its pinned OpenRouter
model. Preserve that meaning for old definitions and run snapshots.
Reject an incompatible selection until the author migrates it. For new
selections, save the router and target together or explicitly inherit
the decision default. Use the same choices in the editor and dry run.

Record the resolved route, model and scoring version in the existing
run snapshot before any decision call. Retry against that selection and
recheck policy. Preserve the step order and names from ADR 0119.

The selected adapter submits the state and prepared questions. Validate
the entire response before mapping it to the block's existing fields.

| Question | Required result |
| --- | --- |
| `choice` | A supplied option, a probability for each option and a ranking by probability. |
| `score` | A score within the supplied scale, its level and a distribution over the levels. |
| `yes_no` | A probability of yes and the boolean from the existing threshold. |

Require the exact question IDs, finite probabilities in range and complete
distributions that sum to one within a documented tolerance. Reject missing
confidence data instead of filling it with certainty. A disabled decision
route returns `decided: false`. For an invalid answer or exhausted retries,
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

**Slack Smart Routing.** Give the built-in `decide` block an explicit
routing model selection when the administrator enables Bedrock for this
purpose. Keep existing run snapshots unchanged. A change to the general
decision default must not change the routing model.

A model's estimate of confidence has no proven relationship to the error
rate of the existing decision model. Version the route, model, prompt,
calibration and thresholds together. Fit calibration on labeled examples
and evaluate on a separate set. Keep automatic routing off until that
version meets the release criteria below. Apply the same rule when the
profile picker times out. If the user requested a choice, the score falls below
the approved threshold or the version lacks approval, use an allowed
default or stop without launching. An unanswered question gives no new
authority. Keep channel overrides and continued sessions unchanged.
Report the actual provider and omit confidence claims without evidence.

### 6. Enforce Bedrock-only operation

Make this an explicit deployment policy. A check before activation reports
incompatible profiles, automations, pinned models, grants, unfinished
workflow steps, live sessions and resumable sessions. Reject activation
until the operator resolves each conflict. Do not terminate a session or
rewrite a saved selection. Pause new launches and inference dispatches
during the final check. Wait for in-flight calls to other providers to
finish. Store the transition and policy revision in Postgres. Require
every dispatcher to check the current revision before admitting work.
A stale or restarting worker must wait until it can confirm the policy.
Only report activation after all dispatchers enforce it.

In this mode, enforce the policy in the orchestrator and coordinator.

- Reject native and other router selections, incompatible harnesses and
  direct session requests without a verified Bedrock route. This includes
  the operator CLI path that can call the coordinator directly. Validate
  the saved route on resume, reattach and child creation. A guest-supplied
  environment variable cannot establish a route.
- Block other managed inference clients, their discovery jobs and built-in
  model connector grants, including OpenRouter chat. Check before each
  dispatch, including queued work and retries. An old key can remain in
  the secret store without enabling traffic.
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
2. Record the minimum compatible release for each enabled method and
   for Bedrock-only mode. Check it before rollout and rollback across
   workers, orchestrators, coordinators, hosts, proxies and harnesses.
   [ADR 0126](0126-reattach-generation-and-upgrade-drain.md) protects
   live VM adoption. Queued work, saved routes and evicted sessions also
   require compatible readers when there are no live VMs.
3. Stop new Bedrock launches first on rollback. Retain the data, readers
   and credential service for existing sessions. Refuse a downgrade
   below the required release while any saved work depends on it. Keep
   Bedrock-only policy active until an operator explicitly changes it.

## Phased implementation and acceptance

Each phase records its test evidence here. A probe with a local server
can verify the client contract. Only a live AWS test can establish that
IAM, the target and the selected Region work together.

### Phase 1. Agent sessions with short-term tokens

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

### Phase 2. Titles and decisions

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

### Phase 3. Bedrock-only deployments

Run a deployment without other provider keys. Repeat with valid alternative
credentials configured and traffic captured at test endpoints. Verify
that the picker offers only Bedrock models in both runs. Exercise
all purposes, including Slack routing before launch, a child session,
automation drafting, PR review and direct coordinator admission. Force
throttling, denied access, expired credentials and a rollback. Require
zero inference requests to other providers in both runs. Attempt a
downgrade with no live VMs, one evicted session, a queued title and
a configured alternative provider. It must stop before dispatch.

### Phase 4. SigV4

Check canonical requests against fixed signing vectors. Verify that a
changed host, body or signed header invalidates the signature. Repeat
the session and orchestrator tests with bearer use denied in IAM.
Verify each supported adapter and purpose with temporary credentials
and a refresh. Repeat the target checks for body and path parameters.
Keep each unverified combination disabled. Record the implementation
chain and change this ADR to Accepted after both methods pass.
