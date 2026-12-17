/** Compile task sessions and persist their authorization snapshots before boot. */

import { restoreIntegrations, restoreWorkerIntegrations } from "../integrations/snapshot.ts";
import { planIntegrations, type IntegrationOptions } from "../integrations/launch.ts";
import type { ExecutionIdentity } from "../auth/execution.ts";
import { ConnectError, Code } from "@connectrpc/connect";
import { and, eq, isNull } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { errorMessage, log as rootLog } from "../log.ts";
import type { ProfileRow, ProfileStore } from "../db/profiles.ts";
import { makeUserIdentityStore, type UserIdentityStore } from "../db/users.ts";
import {
  checkWorkerSecrets,
  workerEffort,
  workerFields,
  workerSession,
  type ChildOverrides,
  type Worker,
} from "./worker-session.ts";
import { isServiceAccountEmail } from "./api-key.ts";
import {
  makeSessionAppStore,
  type SessionAppRow,
  type SessionAppStore,
} from "../db/session-apps.ts";
import { buildIngressEnv, interpolateEnv, normalizeApps } from "../apps/env.ts";
import { config } from "../config.ts";
import type { ImagesClient } from "./profiles.ts";
import { evictOwnerCacheEntry } from "../authz/resolve.ts";
import {
  sessionListener as sessionListenerTable,
  task as taskTable,
  taskSession as taskSessionTable,
  type ProfileNetwork,
  type IntegrationConnectionSnapshot,
} from "../db/schema.ts";
import * as schema from "../db/schema.ts";
import {
  policyHasContent,
  type CustomConnectorSource,
} from "../connectors/registry.ts";
import { compileToolManifest } from "../tools/manifest.ts";
import { tools as productionTools, type ToolRegistry } from "../tools/registry.ts";
import { systemPromptForTaskType } from "../prompts/base.ts";
import type { SpecPromptContext } from "../prompts/spec-mode.ts";
import { OauthSubjectKind } from "../gen/engram/app/v1/oauth_pb.ts";
import { oauthCredential as defaultOAuthCredential } from "../control-plane/client.ts";
import {
  makeIntegrationConnectionStore,
  type IntegrationConnectionStore,
} from "../db/integration-connections.ts";
import { integrationSnapshotHash, withConnectionMemo } from "../integrations/grants.ts";
import { decodeWorkerLaunch, encodeWorkerSession } from "../integrations/worker-launch.ts";
import { FRESH_WORKER_READER_LEVEL, readSessionRollout } from "../db/session-route-rollout.ts";
import type { SessionRouteBinding } from "../db/session-routes.ts";
import type { ModelRouterStore } from "../db/model-routers.ts";
import type { SecretNameClient } from "../model-routers/registry.ts";
import {
  applySessionRoute,
  isRouterEnv,
  normalizeSessionSelection,
  resolveSessionRoute,
  savedRouteUnavailable,
  type SessionRouteDeps,
} from "../model-routers/session.ts";

const log = rootLog.child({ component: "task" });

/** Max length (in code points) of the truncated-prompt default title. */
const DEFAULT_TITLE_MAX_CHARS = 80;

/**
 * Derive a session's initial (default) title from the user's prompt: collapse
 * whitespace/newlines to single spaces, trim, and clip to
 * `DEFAULT_TITLE_MAX_CHARS` code points with an ellipsis. Code-point-aware
 * (`[...s]`) so a multi-byte glyph / emoji is never split mid-surrogate.
 * Returns `null` for an empty/whitespace-only prompt (no default).
 */
export function truncatePrompt(prompt: string | undefined | null): string | null {
  if (prompt == null) return null;
  const collapsed = prompt.replace(/\s+/g, " ").trim();
  if (collapsed === "") return null;
  const chars = [...collapsed];
  if (chars.length <= DEFAULT_TITLE_MAX_CHARS) return collapsed;
  return `${chars.slice(0, DEFAULT_TITLE_MAX_CHARS).join("").trimEnd()}…`;
}

/** Drizzle DB handle the task-persist transaction runs on. */
export type Db = NodePgDatabase<typeof schema>;

// ---------------------------------------------------------------------------
// Profile → CreateSession compilation
// ---------------------------------------------------------------------------

/** The control-plane CreateSession request the orchestrator compiles. Mirrors
 *  the `SessionsClient.createSession` request shape (rpc/tasks.ts). */
export interface SessionCreateInput {
  integrationEnv?: Record<string, string>;
  surfacedCapabilities?: string[];
  /** ADR 0109: reserved before boot so the authorization snapshot exists. */
  requestedSessionId?: string;
  /** ADR 0118: the session's apps, already resolved to public hostnames. The
   *  coordinator persists them and hands them to the host's egress proxy, which
   *  uses them to splice a same-session app-to-app call back into the sandbox
   *  instead of sending it out to the internet. */
  apps?: Array<{ hostname: string; port: number }>;
  imageUri: string;
  mode: string;
  prompt?: string;
  harnessEnv?: Record<string, string>;
  selectedSkills?: string[];
  capabilities?: string[];
  integrationPolicyJson?: string;
  /** Immutable connection authority persisted before coordinator boot. */
  integrationGrants?: ProfileRow["integrationGrants"];
  /** Immutable connection configuration used by host-side refresh. */
  integrationConnections?: IntegrationConnectionSnapshot[];
  /** ADR 0062/0063: the selected harness (catalog name) the coordinator mounts
   *  + execs (the proto `CreateSessionRequest.harness`). Resolved from the
   *  per-session override ?? profile ?? deployment default. */
  harness?: string;
  /** The task and its launch policy store the resolved selection. */
  model?: string;
  modelRouter?: string;
  effort?: string;
  /** ADR 0106: provider + opaque owner only; never contains OAuth bytes. */
  oauthCredential?: {
    subject: { kind: OauthSubjectKind; id: string };
    provider: string;
  };
  /** ADR 0107: session mode for the initial prompt (e.g. "plan"). */
  harnessMode?: string;
}

/** One harness's catalog descriptor (the bits the compiler needs): the model +
 *  effort enums map an option id → the env vars that select it (ADR 0063 §1). */
export interface HarnessDescriptorView {
  /** Human label for error/UI copy; falls back to the catalog name. */
  label?: string;
  /** The env-var names the harness authenticates with (ADR 0063 §1): `userEnv`
   *  is the human credential (per-user token, injected for human tasks);
   *  `orgEnv` is the programmatic credential (B4, host-side resolved). The
   *  `*Hint` fields are free-text setup instructions surfaced to the user
   *  (e.g. "Run `claude setup-token`"). */
  auth?: {
    userEnv?: string;
    userOauth?: { provider: string; delivery: number };
    orgEnv?: string;
    userEnvHint?: string;
    orgEnvHint?: string;
  };
  models: Array<{
    id: string;
    default: boolean;
    env: Record<string, string>;
  }>;
  effort: Array<{
    id: string;
    default: boolean;
    env: Record<string, string>;
  }>;
  /** ADR 0107: declared session modes (pure declaration — no env). */
  modes?: Array<{ id: string; default: boolean }>;
  routerProtocols?: string[];
  egress?: { allowHosts?: string[]; allowHostPatterns?: string[] };
  nativeEgress?: { allowHosts?: string[]; allowHostPatterns?: string[] };
}
export interface HarnessCatalogClient {
  listHarnesses(req: Record<string, never>): Promise<{
    harnesses: Array<{ name: string; descriptor?: HarnessDescriptorView }>;
  }>;
}

export interface SessionCompileDeps extends SessionRouteDeps {
  images: ImagesClient;
  harnessCatalog: HarnessCatalogClient;
  /** Tool registry to compile into the harness manifest. Production uses the
   *  process-wide registry; tests may inject a focused registry. */
  toolRegistry?: ToolRegistry;
  /** A native human session needs the harness's declared user token. */
  resolveUserToken: (envVar: string) => Promise<string | null>;
  /** Resolve ALL of the owner's saved harness tokens (envVar → value). Called
   *  only when the profile sets includeUserTokens, to additionally carry the
   *  user's OTHER credentials into the sandbox. */
  resolveAllUserTokens: () => Promise<Record<string, string>>;
  /** Resolve whether the human owner has a live provider connection. */
  hasOAuthCredential?: (provider: string) => Promise<boolean>;
  oauthSubject?: { kind: OauthSubjectKind; id: string };
  /** ADR 0115: list the owner's personal CONNECTOR credentials (subject kind
   *  `user_connector`) — one call serves every user-scoped integration gate.
   *  Only `status === "connected"` rows satisfy the gate (a broken credential
   *  must block, not boot an unauthenticated session). */
  listUserConnectorCredentials?: () => Promise<Array<{ provider: string; status: string }>>;
}

export interface SessionCompileOpts extends IntegrationOptions {
  prompt?: string;
  /** Orchestrator task context used to select prompt and tool surfaces. This
   *  value is not sent to the sandbox. */
  taskType?: string;
  /** ADR 0114 D6: the template snapshot that the new spec owns. It shapes the
   *  spec-mode system prompt (structure, done criteria, and process stages) and
   *  is used only when `taskType` is "spec". A `SpecTemplateSnapshot` from the
   *  template catalog satisfies this shape. */
  specTemplate?: SpecPromptContext;
  /** ADR 0107: session mode riding the initial prompt (e.g. "plan").
   *  Validated against the selected harness's declared modes. */
  harnessMode?: string;
  harness?: string;
  /** A session can inherit the profile model only on the same route. */
  model?: string;
  /** An empty string selects native login. Omit to inherit the profile router. */
  modelRouter?: string;
  effort?: string;
  /** Trigger settings cannot replace native credentials or model router fields. */
  extraHarnessEnv?: Record<string, string>;
  /** The initiating human's identity for git commit attribution (ADR 0031 §7),
   *  stamped as ENGRAM_USER_NAME/ENGRAM_USER_EMAIL — the guest writes them into
   *  /etc/gitconfig's [user] block so in-session commits are authored by the
   *  human who started the session. Omit for service-account owners. */
  owner?: { name: string; email: string };
  /** Child sessions report blockers through output and cannot pause on a
   *  direct human interaction tool (ADR 0113). */
  excludeHumanInteractionTools?: boolean;
  snapshot?: schema.TaskLaunchPolicy;
  /** The saved selection for an inherited launch. */
  expectedRoute?: SessionRouteBinding;
}

/** The deployment's fallback harness when neither the session nor the profile
 *  selects one (the canonical built-in). */
const DEFAULT_HARNESS = "claude";

/** The session's note about integrations the profile runs with the user's
 *  personal credential, turned off because that credential is not connected.
 *  Empty when nothing was turned off. */
export function droppedIntegrationsPrompt(names: readonly string[]): string {
  if (names.length === 0) return "";
  const list = names.join(", ");
  const verb = names.length === 1 ? "is" : "are";
  return (
    `${list} ${verb} turned off in this session. This profile uses each person's own ` +
    `${list} credential, and the person who started this session has not connected one. ` +
    `The organization's ${list} connection is not the cause, and it does not need a change. ` +
    `If the task needs ${list}, tell the person to connect their personal credential under ` +
    `Settings → Credentials in engrams, then start a new session.`
  );
}

function checkCredentialDestination(name: string): void {
  if (isRouterEnv(name)) {
    throw new ConnectError(
      "A credential uses a reserved model router environment variable.",
      Code.FailedPrecondition,
    );
  }
}

/**
 * Compile a CreateSession request from an active profile. Throws
 * `FailedPrecondition` if the profile's image is no longer enabled.
 */
export async function compileSessionCreateInput(
  profile: ProfileRow,
  deps: SessionCompileDeps,
  opts: SessionCompileOpts = {},
): Promise<SessionCreateInput> {
  return (await compileSession({ profile, opts }, deps)).input;
}

/** Prepare a fresh worker from the profile after the caller applies its limits. */
export async function prepareProfileWorker(
  profile: ProfileRow,
  deps: SessionCompileDeps,
  opts: Omit<SessionCompileOpts, "snapshot" | "expectedRoute">,
  {
    taskId,
    sessionId,
    role,
    integrationPrincipalId,
  }: CreatedTask & {
    role: string;
    integrationPrincipalId: string | null;
  },
) {
  if ("snapshot" in opts || "expectedRoute" in opts) throw savedRouteUnavailable();
  const audience = opts.programmatic ? "programmatic" : "human";
  if (
    audience === "human" &&
    (deps.oauthSubject?.kind !== OauthSubjectKind.USER ||
      deps.oauthSubject.id !== integrationPrincipalId)
  ) {
    throw new Error("The worker principal must match the user who starts the session.");
  }

  // The route and grants must use the same connector definitions and connection settings.
  let definitions: ReturnType<CustomConnectorSource["list"]> | undefined;
  const connectors = { list: () => (definitions ??= deps.connectors.list()) };
  const connections = withConnectionMemo(deps.connections);
  const compiled = await compileSession({ profile, opts }, { ...deps, connectors, connections });
  const { input, route, integrations, auth, activeLogin, imageUri, effort, selectedSkills } =
    compiled;
  if (effort !== null && !compiled.effortOption) {
    throw new ConnectError(
      "The selected effort is not available for this session.",
      Code.InvalidArgument,
    );
  }
  if (!("mcpServers" in integrations)) throw savedRouteUnavailable();
  const { capabilities, integrationGrants, integrationConnections } = integrations;
  const snapshot = { profileId: profile.id, integrationGrants, integrationConnections };
  const authority = {
    ...snapshot,
    taskId,
    sessionId,
    integrationPrincipalId,
    integrationSnapshotHash: integrationSnapshotHash(snapshot),
    capabilities,
    route,
  };
  const session = encodeWorkerSession(
    authority,
    {
      version: 1,
      audience,
      execution: integrations.execution,
      profileNetwork: profile.network,
      imageUri,
      effort,
      includeUserTokens: profile.includeUserTokens,
      envVars: workerEnvironment(profile.envVars, auth),
      skills: selectedSkills,
      integrationEnv: workerEnvironment(integrations.integrationEnv, auth),
      surfacedCapabilities: integrations.surfacedCapabilities,
      mcpServers: integrations.mcpServers,
      policy: integrations.policy,
    },
    role,
  );
  const worker = await decodeWorkerLaunch(authority, session.workerLaunch);
  checkWorkerSecrets(worker, auth, activeLogin);
  return {
    input: { ...input, requestedSessionId: sessionId },
    session,
    launchPolicy: structuredClone(buildLaunchPolicy(profile, input)),
  };
}

function workerEnvironment(env: Record<string, string>, auth: HarnessDescriptorView["auth"]) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        !workerFields.has(name) &&
        !isRouterEnv(name) &&
        name !== auth?.userEnv &&
        name !== auth?.orgEnv,
    ),
  );
}

/** Compile from the calling worker. The saved launch excludes the new login grant. */
export async function compileWorkerChild(
  worker: Worker,
  deps: SessionCompileDeps,
  overrides: ChildOverrides,
) {
  const source = workerSession(worker, deps.oauthSubject, overrides);
  const { input, route, effort } = await compileSession(source, deps);
  const launch = structuredClone({ ...worker.launch, effort });
  return { input, route, launch };
}

async function enabledImageUri(profile: ProfileRow, deps: SessionCompileDeps) {
  const catalog = await deps.images.listEnabledImages({});
  const image = catalog.images.find((i) => i.id === profile.imageId);
  if (!image) {
    throw new ConnectError(
      "the profile's image is no longer enabled — contact an admin",
      Code.FailedPrecondition,
    );
  }
  return image.imageUri;
}

type SessionSource =
  | { profile: ProfileRow; opts: SessionCompileOpts; worker?: never }
  | ReturnType<typeof workerSession>;

async function compileSession(source: SessionSource, deps: SessionCompileDeps) {
  const { profile, worker } = source;
  const opts: SessionCompileOpts = source.opts;
  // The legacy policy already specifies the broker and host.
  if (opts.expectedRoute !== undefined && opts.snapshot !== undefined)
    throw savedRouteUnavailable();

  const [imageUri, { harnesses }] = await Promise.all([
    worker ? worker.launch.imageUri : enabledImageUri(source.profile, deps),
    deps.harnessCatalog.listHarnesses({}),
  ]);
  const selectedHarness = opts.harness ?? profile.harness ?? DEFAULT_HARNESS;
  const descriptor = harnesses.find((h) => h.name === selectedHarness)?.descriptor;
  if (!descriptor) {
    throw new ConnectError(
      `harness \`${selectedHarness}\` is not in the catalog`,
      Code.FailedPrecondition,
    );
  }
  const isHuman = !opts.programmatic;
  const selection = normalizeSessionSelection(profile, opts);
  const { binding, route: router } = await resolveSessionRoute(
    {
      ...selection,
      harness: selectedHarness,
      protocols: descriptor.routerProtocols ?? [],
      human: isHuman,
      nativeModels: descriptor.models,
      expectedRoute: opts.expectedRoute,
    },
    deps,
  );
  const { modelId } = binding;
  const modelOption = router ? undefined : descriptor.models.find((m) => m.id === modelId);
  const effortId = worker
    ? workerEffort(profile.effort, opts.effort, descriptor.effort, router?.supportsEffort ?? true)
    : router && !router.supportsEffort
      ? undefined
      : (opts.effort ??
        profile.effort ??
        descriptor.effort.find((e) => e.default)?.id ??
        descriptor.effort[0]?.id);
  const effortOption = descriptor.effort.find((e) => e.id === effortId);

  // ADR 0107: a create-time session mode must be one the harness declares.
  // The coordinator re-validates; failing fast here gives the create surface
  // a clean error instead of a queued-then-rejected first prompt.
  if (
    opts.harnessMode != null &&
    !(descriptor.modes ?? []).some((mode) => mode.id === opts.harnessMode)
  ) {
    throw new ConnectError(
      `harness \`${selectedHarness}\` does not declare mode \`${opts.harnessMode}\``,
      Code.InvalidArgument,
    );
  }

  const harness: Record<string, string> = {};
  const userEnv = descriptor.auth?.userEnv;
  const userOauth = descriptor.auth?.userOauth;
  const orgEnv = descriptor.auth?.orgEnv;
  const nativeHuman = isHuman && !router;
  // A native model can set org_env to an empty string to disable the credential.
  const orgLogin =
    !isHuman && !router && orgEnv && !Object.hasOwn(modelOption?.env ?? {}, orgEnv)
      ? orgEnv
      : undefined;
  const activeLogin = nativeHuman ? userEnv : orgLogin;
  if (worker) checkWorkerSecrets(worker, descriptor.auth, activeLogin);
  const projection = worker
    ? { integrations: await restoreWorkerIntegrations(worker, deps) }
    : { profile: source.profile };
  let humanUserToken: string | undefined;
  let oauthCredential: SessionCreateInput["oauthCredential"];
  if (nativeHuman) {
    if (userEnv) {
      checkCredentialDestination(userEnv);
      const userToken = await deps.resolveUserToken(userEnv);
      if (!userToken) {
        const label = descriptor.label || selectedHarness;
        const hint = descriptor.auth?.userEnvHint;
        throw new ConnectError(
          `${label} needs your ${userEnv} credential, which isn't set.` +
            (hint ? ` ${hint}` : "") +
            ` Add it under Settings → Credentials, then start the task again.`,
          Code.FailedPrecondition,
        );
      }
      humanUserToken = userToken;
    }
    if (userOauth) {
      const connected = await deps.hasOAuthCredential?.(userOauth.provider);
      if (!connected || !deps.oauthSubject) {
        const label = descriptor.label || selectedHarness;
        const hint = descriptor.auth?.userEnvHint;
        throw new ConnectError(
          `${label} needs your ${userOauth.provider} connection.` +
            (hint ? ` ${hint}` : "") +
            ` Connect it under Settings → Credentials, then start the task again.`,
          Code.FailedPrecondition,
        );
      }
      const { kind, id } = deps.oauthSubject;
      oauthCredential = { subject: { kind, id }, provider: userOauth.provider };
    }
    // The profile toggle additionally carries the user's OTHER saved tokens
    // (credentials for other harnesses / tools) into the sandbox.
    if (profile.includeUserTokens) {
      for (const [name, token] of Object.entries(await deps.resolveAllUserTokens())) {
        if (!worker || !workerFields.has(name)) harness[name] = token;
      }
    }
  }
  const integrations =
    projection.integrations ??
    (opts.snapshot
      ? await restoreIntegrations(opts.snapshot, deps)
      : await planIntegrations(projection.profile, deps, opts));
  const { integrationEnv, capabilities, surfacedCapabilities, droppedIntegrations } = integrations;
  Object.assign(harness, integrationEnv);
  const baseToolRegistry = deps.toolRegistry ?? productionTools;
  const manifestRegistry: ToolRegistry = opts.excludeHumanInteractionTools
    ? {
        register: (definition) => baseToolRegistry.register(definition),
        get: (name) => baseToolRegistry.get(name),
        all: () =>
          baseToolRegistry
            .all()
            .filter((tool) => tool.name !== "ask_user_question" && tool.name !== "exit_plan_mode"),
        complete: (sessionId, toolCallId, result) =>
          baseToolRegistry.complete(sessionId, toolCallId, result),
      }
    : baseToolRegistry;
  const toolManifest = compileToolManifest(manifestRegistry, surfacedCapabilities, opts.taskType);
  const tools = toolManifest.length > 0 ? JSON.stringify(toolManifest) : undefined;
  if (!worker && tools) harness.ENGRAM_TOOLS = tools;
  for (const [k, v] of Object.entries(profile.envVars)) harness[k] = v;
  // Native credential names are principal-authoritative, so erase anything
  // carried by user tokens, CLI dummy env, or profile env before descriptor
  // options run. A model may deliberately restore org_env as "" to disable the
  // native credential, but a descriptor may never supply it.
  if (userEnv) delete harness[userEnv];
  if (orgEnv) delete harness[orgEnv];
  // ADR 0063: the selected model/effort map to env vars via the harness
  // descriptor (an explicit picker wins over a stale ANTHROPIC_MODEL in
  // env_vars). Option env values are always plain literals; secret delivery is
  // carried separately in the integration policy.
  for (const [k, v] of Object.entries(modelOption?.env ?? {})) harness[k] = v;
  for (const [k, v] of Object.entries(effortOption?.env ?? {})) harness[k] = v;
  // Only a human owner can supply a worker child's git attribution.
  if (worker) {
    delete harness.ENGRAM_USER_NAME;
    delete harness.ENGRAM_USER_EMAIL;
  }
  if (opts.owner) {
    harness.ENGRAM_USER_NAME = opts.owner.name;
    harness.ENGRAM_USER_EMAIL = opts.owner.email;
  }
  for (const [k, v] of Object.entries(opts.extraHarnessEnv ?? {})) {
    if (k !== userEnv && k !== orgEnv) harness[k] = v;
  }
  harness.ENGRAM_APPEND_SYSTEM_PROMPT = [
    harness.ENGRAM_APPEND_SYSTEM_PROMPT,
    systemPromptForTaskType(opts.taskType, opts.specTemplate),
    droppedIntegrationsPrompt(droppedIntegrations),
  ]
    .filter(Boolean)
    .join("\n\n");
  const selectedSkills = [...new Set([...profile.skills, ...integrations.bundles])];
  if (selectedSkills.includes("browser")) harness.ENGRAM_BROWSER_VIEW_ENABLED = "1";
  else delete harness.ENGRAM_BROWSER_VIEW_ENABLED;

  // Only the principal can supply the native user credential.
  if (userEnv && humanUserToken !== undefined) harness[userEnv] = humanUserToken;
  // A saved environment cannot publish hidden tools or restore human interaction.
  if (worker) {
    if (tools) harness.ENGRAM_TOOLS = tools;
    else delete harness.ENGRAM_TOOLS;
  }
  delete harness.ENGRAM_MCP_SERVERS;
  if ("mcpServers" in integrations) {
    if (integrations.mcpServers.length)
      harness.ENGRAM_MCP_SERVERS = JSON.stringify(integrations.mcpServers);
  } else if (integrations.mcpServersJson) {
    harness.ENGRAM_MCP_SERVERS = integrations.mcpServersJson;
  }
  applySessionRoute(harness, router);
  const harnessEnv = Object.keys(harness).length > 0 ? harness : undefined;

  // A saved policy can include the parent's broker. Even an empty string is authoritative.
  let integrationPolicyJson = opts.snapshot?.integrationPolicyJson;
  if (integrationPolicyJson == null) {
    // Login and route egress apply only to the live policy.
    const policy = {
      ...integrations.policy,
      network: { ...integrations.policy.network },
      secrets: [...integrations.policy.secrets],
    };
    for (const secret of policy.secrets) checkCredentialDestination(secret.env_var);
    if (router) {
      policy.secrets.push(router.grant);
    } else if (orgLogin) {
      checkCredentialDestination(orgLogin);
      policy.secrets.push({
        secret_ref: orgLogin,
        env_var: orgLogin,
        mode: "literal",
        allow_hosts: [],
        allow_host_patterns: [],
      });
    }
    const routeEgress = router ? [router.host] : (descriptor.nativeEgress?.allowHosts ?? []);
    policy.network.allow_hosts = [...new Set([...policy.network.allow_hosts, ...routeEgress])];
    policy.network.allow_host_patterns = [
      ...new Set([
        ...policy.network.allow_host_patterns,
        ...(router ? [] : (descriptor.nativeEgress?.allowHostPatterns ?? [])),
      ]),
    ];
    integrationPolicyJson = policyHasContent(policy) ? JSON.stringify(policy) : undefined;
  }

  const input: SessionCreateInput = {
    imageUri,
    mode: "agent",
    harness: selectedHarness,
    ...(router ? { modelRouter: router.routerId } : {}),
    ...(modelId != null ? { model: modelId } : {}),
    ...(effortId != null ? { effort: effortId } : {}),
    ...(opts.prompt != null ? { prompt: opts.prompt } : {}),
    ...(opts.harnessMode != null ? { harnessMode: opts.harnessMode } : {}),
    ...(harnessEnv != null ? { harnessEnv } : {}),
    ...(oauthCredential != null ? { oauthCredential } : {}),
    ...(selectedSkills.length > 0 ? { selectedSkills } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
    ...(integrationPolicyJson != null ? { integrationPolicyJson } : {}),
    ...(surfacedCapabilities.length !== capabilities.length ? { surfacedCapabilities } : {}),
    integrationGrants: integrations.integrationGrants,
    integrationConnections: integrations.integrationConnections,
    ...(integrations.integrationGrants.length
      ? { integrationEnv: withoutRouterEnv(integrationEnv) }
      : {}),
  };
  return {
    input,
    route: binding,
    integrations,
    auth: descriptor.auth,
    activeLogin,
    imageUri,
    effort: effortId ?? null,
    effortOption,
    selectedSkills,
  };
}

// ---------------------------------------------------------------------------
// Create-a-task primitive
// ---------------------------------------------------------------------------

/** The upstream session ops the create-task primitive drives — a structural
 *  subset of the full SessionService client, so callers pass their richer
 *  client unchanged. */
export interface TaskSessionsClient {
  createSession(req: SessionCreateInput): Promise<{ sessionId: string }>;
  deleteSession(req: { sessionId: string }): Promise<unknown>;
}

export interface CreateTaskDeps {
  profiles: ProfileStore;
  images: ImagesClient;
  connectors: CustomConnectorSource;
  harnessCatalog: HarnessCatalogClient;
  sessions: TaskSessionsClient;
  /** Injected IDs keep create ordering deterministic in tests. */
  newTaskId?: () => string;
  newSessionId?: () => string;
  /** The owner's per-user harness token store: `get` resolves one env var (the
   *  selected harness's `user_env`); `getAll` resolves every saved token (the
   *  includeUserTokens carry). */
  secrets: {
    get(userId: string, envVar: string): Promise<string | null>;
    getAll(userId: string): Promise<Record<string, string>>;
  };
  oauth?: {
    listCredentials(req: { subject: { kind: OauthSubjectKind; id: string } }): Promise<{
      credentials: Array<{ provider: string; connected: boolean; status: string }>;
    }>;
  };
  db: Db;
  /** ADR 0118: session-app store, used to reserve `profile.apps` hostnames
   *  inside the pre-create transaction.
   *  Defaults to a Drizzle store over `db` when omitted. */
  sessionApps?: SessionAppStore;
  /** ADR 0118: override the preview base domain (default: config.previewBaseDomain). */
  previewBaseDomain?: string;
  /** ADR 0031 §7: owner identity lookup for git commit attribution.
   *  Defaults to a Drizzle store over `db` when omitted. */
  users?: UserIdentityStore;
  connections?: IntegrationConnectionStore;
  modelRouters?: ModelRouterStore;
  orgSecret?: SecretNameClient;
}

export interface CreateTaskParams {
  /** Task type: "chat" (UI) | "slack_thread" (ADR 0060 trigger) | … */
  type: string;
  /** The engrams user who owns the task (createdByUserId → the CASL subject). */
  ownerUserId: string;
  /** The owner is a service-account principal (API key) — forces the
   *  programmatic (org-credential) compile path; see SessionCompileOpts. */
  ownerIsServiceAccount?: boolean;
  execution?: ExecutionIdentity;
  /** Trusted role from the authenticated caller; permits an admin test launch. */
  ownerIsAdmin?: boolean;
  /** The profile to start from; must be active (else NotFound). */
  profileId: string;
  title?: string | null;
  prompt?: string;
  /** Create the session without its initial prompt. The browser uploads files
   *  and then sends the prompt through the normal prompt path (ADR 0113). */
  deferInitialPrompt?: boolean;
  /** ADR 0063 B2: per-session override of the profile's harness / model / effort. */
  harness?: string;
  model?: string;
  modelRouter?: string;
  effort?: string;
  /** ADR 0107: session mode for the initial prompt (e.g. "plan"). */
  harnessMode?: string;
  /** ADR 0114 D3: the template snapshot that the new spec owns for its complete
   *  lifetime. Shapes the spec-mode system prompt, and is used only when `type`
   *  is "spec". Pass the snapshot the spec owns, never the live template row. */
  specTemplate?: SpecPromptContext;
  /** Type-specific trigger ref recorded on the task row (operator-visible). */
  source?: Record<string, unknown>;
  /** Trigger settings for the session compiler. */
  extraHarnessEnv?: Record<string, string>;
}

export interface CreateSessionForExistingTaskParams {
  taskId: string;
  profileId: string;
  role: string;
  /** Persisted task type, supplied by the owning orchestrator workflow. */
  taskType?: string;
  ownerUserId?: string;
  /** Stable principal stamped into the immutable integration snapshot. */
  integrationPrincipalId?: string;
  prompt?: string;
  /** ADR 0107: session mode for the initial prompt (e.g. "plan"). */
  harnessMode?: string;
  /** An automation can supply its own session settings. */
  harness?: string;
  model?: string;
  modelRouter?: string;
  effort?: string;
  extraCapabilities?: readonly string[];
  capabilityOverride?: readonly string[];
  networkOverride?: ProfileNetwork;
  dropProfileSecretsAndEnv?: boolean;
  appendSystemPrompt?: string;
  /** Register the listener after the session starts. */
  registerListener?: boolean;
  /** Optional caller context; the existing task already owns its durable
   *  source metadata, so this path does not insert or update it. */
  source?: Record<string, unknown>;
}

export interface CreateSessionForExistingTaskDeps extends Omit<CreateTaskDeps, "profiles"> {
  profiles: Pick<ProfileStore, "getActive">;
}

export interface CreatedTask {
  taskId: string;
  sessionId: string;
}

/** Make an already-persisted session discoverable by the listener scanner.
 * Callers with consumer-specific bindings must persist those bindings first. */
export async function registerSessionListener(db: Db, sessionId: string): Promise<void> {
  await db.insert(sessionListenerTable).values({ sessionId });
}

function withoutRouterEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isRouterEnv(name)));
}

/** Child sessions use the frozen launch policy even after profile edits. */
export function buildLaunchPolicy(
  profile: Pick<
    ProfileRow,
    "id" | "harness" | "includeUserTokens" | "envVars" | "network" | "secrets" | "repos" | "apps"
  >,
  sessionInput: SessionCreateInput,
): schema.TaskLaunchPolicy {
  return {
    version: 1,
    profileId: profile.id,
    imageUri: sessionInput.imageUri,
    harness: sessionInput.harness ?? profile.harness,
    ...(sessionInput.modelRouter != null ? { modelRouter: sessionInput.modelRouter } : {}),
    ...(sessionInput.model != null ? { model: sessionInput.model } : {}),
    ...(sessionInput.effort != null ? { effort: sessionInput.effort } : {}),
    includeUserTokens: profile.includeUserTokens,
    envVars: withoutRouterEnv(profile.envVars),
    ...(sessionInput.surfacedCapabilities ? { surfacedCapabilities: sessionInput.surfacedCapabilities } : {}),
    ...(sessionInput.integrationEnv ? { integrationEnv: withoutRouterEnv(sessionInput.integrationEnv) } : {}),
    ...(sessionInput.harnessEnv?.ENGRAM_MCP_SERVERS ? { mcpServersJson: sessionInput.harnessEnv.ENGRAM_MCP_SERVERS } : {}),
    skills: [...(sessionInput.selectedSkills ?? [])],
    capabilities: [...(sessionInput.capabilities ?? [])],
    integrationPolicyJson: sessionInput.integrationPolicyJson ?? "",
    integrationGrants: [...(sessionInput.integrationGrants ?? [])],
    integrationConnections: [...(sessionInput.integrationConnections ?? [])],
    network: profile.network,
    secrets: [...profile.secrets],
    repos: [...profile.repos],
    apps: profile.apps.map((a) => ({ ...a })),
  };
}

/** Apply worker limits before compiling the session and building its launch policy. */
export function effectiveSessionProfile(
  profile: ProfileRow,
  limits: Pick<CreateSessionForExistingTaskParams, "networkOverride" | "dropProfileSecretsAndEnv">,
): ProfileRow {
  return {
    ...profile,
    network: limits.networkOverride ?? profile.network,
    ...(limits.dropProfileSecretsAndEnv ? { secrets: [], envVars: {} } : {}),
  };
}

/** This reader cannot save a fresh worker route, even when admission is open. */
async function checkFreshWorkerAdmission(db: Db) {
  const { minimumReader } = await readSessionRollout(db);
  if (minimumReader >= FRESH_WORKER_READER_LEVEL) {
    throw new ConnectError(
      "You cannot start a new session from a profile.",
      Code.FailedPrecondition,
    );
  }
}

/** Attach a worker session to an existing task. Listener registration is optional. */
export async function createSessionForExistingTask(
  deps: CreateSessionForExistingTaskDeps,
  params: CreateSessionForExistingTaskParams,
): Promise<{ sessionId: string }> {
  await checkFreshWorkerAdmission(deps.db);
  const activeProfile = await deps.profiles.getActive(params.profileId);
  if (!activeProfile) {
    throw new ConnectError("profile not found or archived", Code.NotFound);
  }
  const profile = effectiveSessionProfile(activeProfile, params);
  const integrationPrincipalId = params.ownerUserId ?? params.integrationPrincipalId;

  let owner: { name: string; email: string } | undefined;
  if (params.ownerUserId !== undefined) {
    try {
      const identity = await (deps.users ?? makeUserIdentityStore(deps.db)).getIdentity(
        params.ownerUserId,
      );
      if (identity && !isServiceAccountEmail(identity.email)) owner = identity;
    } catch (err) {
      log.warn(
        { userId: params.ownerUserId, err },
        "task-create: owner identity lookup failed — booting without git attribution",
      );
    }
  }

  const sessionInput = await compileSessionCreateInput(
    profile,
    {
      images: deps.images,
      connectors: deps.connectors,
      harnessCatalog: deps.harnessCatalog,
      resolveUserToken: (envVar) =>
        params.ownerUserId === undefined
          ? Promise.resolve(null)
          : deps.secrets.get(params.ownerUserId, envVar),
      resolveAllUserTokens: () =>
        params.ownerUserId === undefined
          ? Promise.resolve({})
          : deps.secrets.getAll(params.ownerUserId),
      ...(params.ownerUserId === undefined
        ? {}
        : {
            oauthSubject: { kind: OauthSubjectKind.USER, id: params.ownerUserId },
            hasOAuthCredential: async (provider: string) => {
              const response = await (deps.oauth ?? defaultOAuthCredential).listCredentials({
                subject: { kind: OauthSubjectKind.USER, id: params.ownerUserId! },
              });
              return response.credentials.some(
                (credential) => credential.provider === provider && credential.connected,
              );
            },
            listUserConnectorCredentials: async () => {
              const response = await (deps.oauth ?? defaultOAuthCredential).listCredentials({
                subject: { kind: OauthSubjectKind.USER_CONNECTOR, id: params.ownerUserId! },
              });
              return response.credentials.map((credential) => ({
                provider: credential.provider,
                status: credential.status,
              }));
            },
          }),
      connections: deps.connections ?? makeIntegrationConnectionStore(deps.db),
      modelRouters: deps.modelRouters,
      orgSecret: deps.orgSecret,
    },
    {
      // An automation-owned review task has no human token; use the harness's
      // programmatic credential while still creating the session promptless.
      ...(params.ownerUserId === undefined ? { programmatic: true } : {}),
      ...(params.taskType !== undefined ? { taskType: params.taskType } : {}),
      ...(params.prompt != null ? { prompt: params.prompt } : {}),
      ...(params.harnessMode != null ? { harnessMode: params.harnessMode } : {}),
      ...(params.harness != null ? { harness: params.harness } : {}),
      ...(params.model != null ? { model: params.model } : {}),
      ...(params.modelRouter != null ? { modelRouter: params.modelRouter } : {}),
      ...(params.effort != null ? { effort: params.effort } : {}),
      ...(params.extraCapabilities ? { extraCapabilities: params.extraCapabilities } : {}),
      ...(params.capabilityOverride !== undefined
        ? { capabilityOverride: params.capabilityOverride }
        : {}),
      ...(params.appendSystemPrompt
        ? { extraHarnessEnv: { ENGRAM_APPEND_SYSTEM_PROMPT: params.appendSystemPrompt } }
        : {}),
      ...(owner ? { owner } : {}),
    },
  );

  // ADR 0109: publish the immutable authorization snapshot before coordinator
  // boot. The host-side token broker can now authorize the first VM request.
  const sessionId = deps.newSessionId?.() ?? crypto.randomUUID();
  sessionInput.requestedSessionId = sessionId;
  await deps.db.transaction(async (tx) => {
    await checkFreshWorkerAdmission(tx);
    // The first worker sets the task's launch policy for child sessions.
    await tx
      .update(taskTable)
      .set({ launchPolicy: buildLaunchPolicy(profile, sessionInput) })
      .where(and(eq(taskTable.id, params.taskId), isNull(taskTable.launchPolicy)));
    await tx.insert(taskSessionTable).values({
      taskId: params.taskId,
      sessionId,
      role: params.role,
      profileId: profile.id,
      capabilities: sessionInput.capabilities ?? [],
      integrationGrants: sessionInput.integrationGrants ?? [],
      integrationConnections: sessionInput.integrationConnections ?? [],
      integrationSnapshotHash: integrationSnapshotHash({
        profileId: profile.id,
        integrationGrants: sessionInput.integrationGrants ?? [],
        integrationConnections: sessionInput.integrationConnections ?? [],
      }),
      ...(integrationPrincipalId ? { integrationPrincipalId } : {}),
    });
  });

  let createdSessionId: string | undefined;
  try {
    // When prompt is omitted (as it is for the finder), the session boots idle
    // so deterministic bootstrap can finish before SendPrompt wakes it.
    const created = await deps.sessions.createSession(sessionInput);
    createdSessionId = created.sessionId;
    if (created.sessionId !== sessionId) {
      throw new Error("coordinator returned a different reserved session ID");
    }
    if (params.registerListener === true) {
      await deps.db.transaction(async (tx) => {
        await tx.insert(sessionListenerTable).values({ sessionId });
      });
    }
  } catch (err) {
    // Compensation must never mask the original failure: guard every step and
    // log what it could not undo. On an ID mismatch, the session that leaks is
    // the one the coordinator ACTUALLY created, so delete that one.
    try {
      await deps.sessions.deleteSession({ sessionId: createdSessionId ?? sessionId });
    } catch (delErr) {
      log.error(
        { sessionId: createdSessionId ?? sessionId, err: delErr },
        "task-create: failed to delete session after create failure",
      );
    }
    try {
      await deps.db.transaction(async (tx) => {
        await tx
          .delete(taskSessionTable)
          .where(
            and(
              eq(taskSessionTable.taskId, params.taskId),
              eq(taskSessionTable.sessionId, sessionId),
            ),
          );
      });
    } catch (dbErr) {
      log.error(
        { taskId: params.taskId, sessionId, err: dbErr },
        "task-create: failed to remove task_session after create failure — manual cleanup needed",
      );
    }
    throw err;
  }

  evictOwnerCacheEntry(sessionId);
  return { sessionId };
}

/** Commit the task and its primary authorization snapshot together before boot. */
export async function createTaskWithSession(
  deps: CreateTaskDeps,
  params: CreateTaskParams,
): Promise<CreatedTask> {
  await checkFreshWorkerAdmission(deps.db);
  const profile = await deps.profiles.getActive(params.profileId);
  if (!profile) {
    throw new ConnectError("profile not found or archived", Code.NotFound);
  }
  if (profile.programmaticOnly && !params.ownerIsServiceAccount && !params.ownerIsAdmin) {
    throw new ConnectError(
      "This profile is only available to automations, API keys, and admins.",
      Code.PermissionDenied,
    );
  }
  // ADR 0031 §7: resolve the owner's identity for git commit attribution.
  // Service-account owners (API-key creates) are skipped — their synthetic
  // `apikey+…@service.local` email is not a valid commit author (GitHub
  // rejects it on squash-merge). Best-effort: a lookup failure boots the
  // session unattributed rather than failing the create.
  let owner: { name: string; email: string } | undefined;
  try {
    const identity = await (deps.users ?? makeUserIdentityStore(deps.db)).getIdentity(
      params.ownerUserId,
    );
    if (identity && !isServiceAccountEmail(identity.email)) owner = identity;
  } catch (err) {
    log.warn(
      { userId: params.ownerUserId, err },
      "task-create: owner identity lookup failed — booting without git attribution",
    );
  }

  const sessionInput = await compileSessionCreateInput(
    profile,
    {
      images: deps.images,
      connectors: deps.connectors,
      harnessCatalog: deps.harnessCatalog,
      resolveUserToken: (envVar) => deps.secrets.get(params.ownerUserId, envVar),
      resolveAllUserTokens: () => deps.secrets.getAll(params.ownerUserId),
      oauthSubject: { kind: OauthSubjectKind.USER, id: params.ownerUserId },
      hasOAuthCredential: async (provider: string) => {
        const response = await (deps.oauth ?? defaultOAuthCredential).listCredentials({
          subject: { kind: OauthSubjectKind.USER, id: params.ownerUserId },
        });
        return response.credentials.some(
          (credential) => credential.provider === provider && credential.connected,
        );
      },
      listUserConnectorCredentials: async () => {
        const response = await (deps.oauth ?? defaultOAuthCredential).listCredentials({
          subject: { kind: OauthSubjectKind.USER_CONNECTOR, id: params.ownerUserId },
        });
        return response.credentials.map((credential) => ({
          provider: credential.provider,
          status: credential.status,
        }));
      },
      connections: deps.connections ?? makeIntegrationConnectionStore(deps.db),
      modelRouters: deps.modelRouters,
      orgSecret: deps.orgSecret,
    },
    {
      taskType: params.type,
      execution: params.execution ?? { kind: "unattended" },
      ...(params.ownerIsServiceAccount ? { programmatic: true } : {}),
      ...(params.prompt != null ? { prompt: params.prompt } : {}),
      ...(params.harness != null ? { harness: params.harness } : {}),
      ...(params.model != null ? { model: params.model } : {}),
      ...(params.modelRouter != null ? { modelRouter: params.modelRouter } : {}),
      ...(params.effort != null ? { effort: params.effort } : {}),
      ...(params.harnessMode != null ? { harnessMode: params.harnessMode } : {}),
      ...(params.specTemplate ? { specTemplate: params.specTemplate } : {}),
      ...(params.extraHarnessEnv ? { extraHarnessEnv: params.extraHarnessEnv } : {}),
      ...(owner ? { owner } : {}),
    },
  );

  if (params.deferInitialPrompt) {
    delete sessionInput.prompt;
    delete sessionInput.harnessMode;
  }

  const taskId = deps.newTaskId?.() ?? crypto.randomUUID();
  const sessionId = deps.newSessionId?.() ?? crypto.randomUUID();
  sessionInput.requestedSessionId = sessionId;
  const launchPolicy = buildLaunchPolicy(profile, sessionInput);

  // ADR 0118: the apps this session hosts. A malformed declaration is DROPPED,
  // not fatal — one bad app must never stop a session booting — and logged so
  // the mistake is visible. Save-time validation (rpc/profiles.ts) is where a
  // user is told about it, and it rejects rather than drops.
  const { specs: appSpecs, rejected: rejectedApps } = normalizeApps(profile.apps);
  if (rejectedApps.length > 0) {
    log.warn({ sessionId, rejected: rejectedApps }, "task-create: dropped invalid profile apps");
  }
  let appRows: SessionAppRow[] = [];

  // ADR 0109: the broker must see this snapshot before the VM can make its
  // first credentialed request. Listener registration remains post-boot.
  await deps.db.transaction(async (tx) => {
    await checkFreshWorkerAdmission(tx);
    await tx.insert(taskTable).values({
      id: taskId,
      type: params.type,
      title: params.title ?? truncatePrompt(params.prompt),
      status: "open",
      createdByUserId: params.ownerUserId,
      source: params.source ?? {},
      // ADR 0063 B2 echo: persist the EFFECTIVE selection (already resolved by
      // compileSessionCreateInput) so reads can show what this task runs with.
      harness: sessionInput.harness ?? null,
      modelRouter: sessionInput.modelRouter ?? null,
      model: sessionInput.model ?? null,
      effort: sessionInput.effort ?? null,
      rootTaskId: taskId,
      launchPolicy,
    });
    await tx.insert(taskSessionTable).values({
      taskId,
      sessionId,
      role: "primary",
      profileId: profile.id,
      capabilities: sessionInput.capabilities ?? [],
      integrationGrants: sessionInput.integrationGrants ?? [],
      integrationConnections: sessionInput.integrationConnections ?? [],
      integrationSnapshotHash: integrationSnapshotHash({
        profileId: profile.id,
        integrationGrants: sessionInput.integrationGrants ?? [],
        integrationConnections: sessionInput.integrationConnections ?? [],
      }),
      integrationPrincipalId: params.ownerUserId,
    });
    // Reserve hostnames before the session starts so its environment can use them.
    if (appSpecs.length > 0) {
      const store = deps.sessionApps ?? makeSessionAppStore(deps.db);
      appRows = await store.createMany(sessionId, params.ownerUserId, appSpecs, tx);
    }
  });

  // Route fields and MCP descriptors are literal even when they contain app references.
  if (appRows.length > 0) {
    const ingress = buildIngressEnv(appRows, deps.previewBaseDomain ?? config.previewBaseDomain);
    const templateEnv: Record<string, string> = {};
    const literalEnv: Record<string, string> = {};
    for (const [name, value] of Object.entries(sessionInput.harnessEnv ?? {})) {
      const literal = name === "ENGRAM_MCP_SERVERS" || isRouterEnv(name);
      (literal ? literalEnv : templateEnv)[name] = value;
    }
    const { env: remapped, unresolved } = interpolateEnv(templateEnv, ingress);
    if (unresolved.length > 0) {
      log.warn(
        { sessionId, unresolved },
        "task-create: env references an app address that does not exist (left verbatim)",
      );
    }
    // Ingress vars first so a profile may deliberately override one by name.
    sessionInput.harnessEnv = { ...ingress, ...remapped, ...literalEnv };
    // The proxy uses these addresses to route calls between apps in the same guest.
    sessionInput.apps = appRows.map((r) => ({
      hostname: `${r.hostLabel}.${deps.previewBaseDomain ?? config.previewBaseDomain}`,
      port: r.port,
    }));
  }

  let createdSessionId: string | undefined;
  try {
    const created = await deps.sessions.createSession(sessionInput);
    createdSessionId = created.sessionId;
    if (created.sessionId !== sessionId) {
      throw new Error("coordinator returned a different reserved session ID");
    }
    await deps.db.transaction(async (tx) => {
      await tx.insert(sessionListenerTable).values({ sessionId });
    });
  } catch (err) {
    // Compensation must never mask the original failure: guard every step and
    // log what it could not undo. On an ID mismatch, the session that leaks is
    // the one the coordinator ACTUALLY created, so delete that one.
    try {
      await deps.sessions.deleteSession({ sessionId: createdSessionId ?? sessionId });
    } catch (delErr) {
      log.error(
        { sessionId: createdSessionId ?? sessionId, err: delErr },
        "task-create: failed to delete session after create failure",
      );
    }
    try {
      await deps.db.transaction(async (tx) => {
        // The task delete cascades task_session.
        await tx.delete(taskTable).where(eq(taskTable.id, taskId));
      });
    } catch (dbErr) {
      log.error(
        { taskId, sessionId, err: dbErr },
        "task-create: failed to remove task records after create failure — manual cleanup needed",
      );
    }
    throw err;
  }

  // A just-created session must not be served a stale null from the owner
  // negative-cache window (authz/resolve.ts).
  evictOwnerCacheEntry(sessionId);

  return { taskId, sessionId };
}
