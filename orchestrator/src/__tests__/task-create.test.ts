/** Task creation saves the authorization snapshot before it starts the session. */

import { expect, test, describe, mock, spyOn } from "bun:test";
import { Code, ConnectError } from "@connectrpc/connect";
import { getTableName } from "drizzle-orm";
import { z } from "zod";
import {
  compileSessionCreateInput,
  compileWorkerChild,
  buildLaunchPolicy,
  effectiveSessionProfile,
  droppedIntegrationsPrompt,
  createSessionForExistingTask,
  createTaskWithSession,
  truncatePrompt,
  type SessionCompileDeps,
  type SessionCreateInput,
  type CreateTaskDeps,
  type TaskSessionsClient,
  type HarnessCatalogClient,
  type Db,
} from "../rpc/task-create.ts";
import type { ProfileRow, ProfileStore } from "../db/profiles.ts";
import { sessionRouteRollout, type TaskLaunchPolicy } from "../db/schema.ts";
import type {
  SessionAppStore,
  SessionAppSpec,
  SessionAppRow,
} from "../db/session-apps.ts";
import type { ImagesClient } from "../rpc/profiles.ts";
import type { UserIdentity, UserIdentityStore } from "../db/users.ts";
import { createToolRegistry } from "../tools/registry.ts";
import { BASE_SYSTEM_PROMPT } from "../prompts/base.ts";
import { SPEC_MODE_SYSTEM_PROMPT, type SpecPromptContext } from "../prompts/spec-mode.ts";
import { OauthSubjectKind } from "../gen/engram/app/v1/oauth_pb.ts";
import type { IntegrationConnectionStore } from "../db/integration-connections.ts";
import {
  decodeWorkerLaunch,
  workerLaunchDigest,
  type WorkerAuthority,
  type WorkerLaunch,
} from "../integrations/worker-launch.ts";
import { capabilityGrant, integrationSnapshotHash } from "../integrations/grants.ts";
import entraGraph from "../connectors/examples/entra-graph.json" with { type: "json" };
import type { SessionRouteBinding } from "../db/session-routes.ts";
import { resolveSessionRoute } from "../model-routers/session.ts";
import * as registry from "../model-routers/registry.ts";
import type { ModelRouterStore, RouterModelRow } from "../db/model-routers.ts";

function defaultGrant(capability: string) {
  const provider = capability.slice(0, capability.indexOf(":"));
  return capabilityGrant(capability, `default-${provider}`);
}

// The claude harness declares this as its `auth.user_env` (see fakeHarnessCatalog);
// the compiler injects the user token under this name (ADR 0063 — descriptor-driven).
const USER_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
// The claude harness's declared `auth.org_env` (programmatic credential, B4).
const ORG_ENV = "ANTHROPIC_API_KEY";

const profile = (over: Partial<ProfileRow> = {}): ProfileRow => ({
  id: "p1",
  name: "P",
  description: "",
  icon: "Bot",
  imageId: "img-1",
  harness: "claude",
  model: null,
  effort: null,
  programmaticOnly: false,
  includeUserTokens: false,
  envVars: {},
  skills: [],
  integrationGrants: [],
  network: { default: "deny", allowHosts: [], allowHostPatterns: [] },
  secrets: [],
  repos: [],
  apps: [],
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletedAt: null,
  ...over,
});

// A catalog with one harness ("claude"): opus default + sonnet model, high effort.
// The compiler maps the resolved model/effort id → these env vars (ADR 0063 §1).
const fakeHarnessCatalog = (): HarnessCatalogClient => ({
  listHarnesses: async () => ({
    harnesses: [
      {
        name: "claude",
        descriptor: {
          auth: { userEnv: USER_ENV, orgEnv: ORG_ENV },
          models: [
            { id: "opus", default: true, env: { ANTHROPIC_MODEL: "claude-opus-4-8" } },
            { id: "sonnet", default: false, env: { ANTHROPIC_MODEL: "claude-sonnet-4-6" } },
          ],
          effort: [{ id: "high", default: true, env: { MAX_THINKING_TOKENS: "32000" } }],
        },
      },
    ],
  }),
});

const providerHarnessCatalog = (): HarnessCatalogClient => ({
  listHarnesses: async () => ({
    harnesses: [
      {
        name: "claude",
        descriptor: {
          auth: { userEnv: USER_ENV, orgEnv: ORG_ENV },
          routerProtocols: ["anthropic_messages"],
          nativeEgress: { allowHosts: ["api.anthropic.com"], allowHostPatterns: [] },
          models: [
            {
              id: "opus",
              default: true,
              env: { ANTHROPIC_MODEL: "claude-opus-4-8" },
            },
          ],
          effort: [{ id: "high", default: true, env: { MAX_THINKING_TOKENS: "32000" } }],
        },
      },
      {
        name: "codex",
        descriptor: {
          auth: { userOauth: { provider: "openai-codex", delivery: 1 }, orgEnv: "CODEX_API_KEY" },
          routerProtocols: ["openai_responses"],
          nativeEgress: { allowHosts: ["api.openai.com"], allowHostPatterns: ["*.openai.com"] },
          models: [],
          effort: [],
        },
      },
    ],
  }),
});

const routedModel = (over: Partial<RouterModelRow> = {}): RouterModelRow => ({
  routerId: "openrouter",
  modelId: "z-ai/glm-5.2",
  canonicalSlug: "z-ai/glm-5.2",
  name: "GLM 5.2",
  author: "z-ai",
  description: null,
  contextLength: 200_000,
  promptPrice: null,
  completionPrice: null,
  inputModalities: ["text"],
  outputModalities: ["text"],
  supportedParameters: ["tools", "reasoning"],
  huggingFaceId: null,
  upstream: {},
  available: true,
  enabled: true,
  userEnabled: true,
  updatedAt: new Date(0),
  ...over,
});

const fakeModelRouters = (row = routedModel()): ModelRouterStore => ({
  listModels: async () => [row],
  getModel: async (_routerId, modelId) => modelId === row.modelId ? row : null,
  replaceCatalog: async () => ({ markedUnavailable: 0 }),
  updatePolicy: async () => row,
  getSyncState: async () => null,
  recordFailure: async () => {},
});

const fakeConnections = (): IntegrationConnectionStore => {
  const store: IntegrationConnectionStore = {
    list: async () => [],
    get: async (id) => {
      const provider = id.startsWith("default-") ? id.slice("default-".length) : "gcp";
      return {
        id,
        alias: id,
        provider,
        displayName: provider,
        isDefault: id.startsWith("default-"),
        genericOidcIssuer: true,
        config: {},
        enabled: true,
        testedAt: new Date(0),
        createdAt: new Date(0),
        updatedAt: new Date(0),
      };
    },
    // Self-referencing so a test that overrides `store.get` also steers the
    // batched lookup path.
    getMany: async (ids) => {
      const rows = await Promise.all(ids.map((id) => store.get(id)));
      return rows.filter((row) => row != null);
    },
    getDefault: async (provider) => store.get(`default-${provider}`),
    create: async () => {
      throw new Error("unused");
    },
    update: async () => {
      throw new Error("unused");
    },
    delete: async () => {
      throw new Error("unused");
    },
    markTested: async () => {
      throw new Error("unused");
    },
    setEnabled: async () => {
      throw new Error("unused");
    },
    setConfig: async () => {
      throw new Error("unused");
    },
    ensureDefault: async (provider) => (await store.get(`default-${provider}`))!,
  };
  return store;
};

// Default the user token to present ("tok") — a human (chat) run now BLOCKS when
// the harness's declared user_env is unset, so tests exercising other
// seams must have a token unless they specifically test the block.
const deps = (
  token: string | null = "tok",
  images = [{ id: "img-1", imageUri: "uri-1" }],
  allTokens: Record<string, string> = {},
): SessionCompileDeps => ({
  images: { listEnabledImages: async () => ({ images }) } as unknown as ImagesClient,
  connectors: { list: async () => [] },
  connections: fakeConnections(),
  harnessCatalog: fakeHarnessCatalog(),
  resolveUserToken: async () => token,
  resolveAllUserTokens: async () => allTokens,
});

describe("truncatePrompt — default title from the prompt", () => {
  test("short prompt is used verbatim", () => {
    expect(truncatePrompt("Fix the bug")).toBe("Fix the bug");
  });

  test("collapses whitespace/newlines and trims", () => {
    expect(truncatePrompt("  Fix   the\n\tbug  ")).toBe("Fix the bug");
  });

  test("clips a long prompt to ~80 code points with an ellipsis", () => {
    const long = "a".repeat(200);
    const out = truncatePrompt(long)!;
    expect(out.endsWith("…")).toBe(true);
    expect([...out].length).toBe(81); // 80 chars + ellipsis
  });

  test("does not split a multi-byte glyph at the boundary", () => {
    // 81 emoji: clipping at 80 code points must not produce a lone surrogate.
    const emoji = "😀".repeat(81);
    const out = truncatePrompt(emoji)!;
    expect(out.endsWith("…")).toBe(true);
    // Every code point before the ellipsis is a whole emoji.
    expect([...out.slice(0, -1)].every((c) => c === "😀")).toBe(true);
  });

  test("empty / whitespace-only / null → null (no default)", () => {
    expect(truncatePrompt("")).toBe(null);
    expect(truncatePrompt("   \n  ")).toBe(null);
    expect(truncatePrompt(undefined)).toBe(null);
    expect(truncatePrompt(null)).toBe(null);
  });
});

// ADR 0115: user-scoped integration credentials — the launch gate and the
// oauth_user policy stamp, mirroring the harness-credential principal rule.
describe("compileSessionCreateInput — user-scoped integrations (ADR 0115)", () => {
  const acmeConnector = {
    provider: "acme",
    protocol: "http",
    credential: {
      source: "inject",
      injects: [{ header: "Authorization", secretRef: "acme.token", template: "Bearer {}" }],
    },
    hosts: ["api.acme.test"],
    operations: [{ grants: ["issues:write"], match: { method: "POST", path: "/issues*" } }],
    userCredential: { token: { hint: "Create a PAT." } },
  };
  const userScopedProfile = () =>
    profile({
      integrationGrants: [
        {
          connectionId: "default-acme",
          operation: "issues:write",
          resourceConstraints: [],
          credentialScope: "user" as const,
        },
      ],
    });
  const userDeps = (
    credentials: Array<{ provider: string; status: string }> | undefined,
  ): SessionCompileDeps => ({
    ...deps(),
    connectors: { list: async () => [{ provider: "acme", config: acmeConnector }] },
    oauthSubject: { kind: OauthSubjectKind.USER, id: "user-7" },
    ...(credentials
      ? { listUserConnectorCredentials: async () => credentials }
      : {}),
  });
  const policyOf = (inp: { integrationPolicyJson?: string }) =>
    JSON.parse(inp.integrationPolicyJson ?? "{}") as {
      injects?: Array<{
        secret_ref: string;
        mint_source: null | Record<string, Record<string, string>>;
      }>;
    };

  test("a personal native account requires an interactive member even on the default surface", async () => {
    const connector = {
      ...acmeConnector,
      mcp: {
        transport: "http", endpoint: "/mcp",
        authorization: {issuer:"https://auth.example.test", scopes:["read"]},
      },
      operations: [{ grants: ["issues:write"], match: { mcpTool: "create" } }],
    };
    const launch = {
      ...userDeps([]),
      connectors: { list: async () => [{ provider: "acme", config: connector }] },
    };
    for (const options of [
      { programmatic: true },
      { execution: { kind: "unattended" as const } },
    ]) {
      await expect(compileSessionCreateInput(userScopedProfile(), launch, options)).rejects.toThrow(
        "organization connection",
      );
    }
  });

  test("CLI powers enforce exact MCP tools without publishing a server",async()=>{
    const connector={...acmeConnector,cli:{bins:["acme"],doc:"Use acme"},mcp:{transport:"http",endpoint:"/mcp"},
      operations:[{grants:["issues:write"],surfaces:["cli","mcp"],match:{mcpTool:"create"}}]};
    const input = await compileSessionCreateInput(userScopedProfile(),{
      ...userDeps([{provider:"acme",status:"connected"}]),
      connectors:{list:async()=>[{provider:"acme",config:connector}]},
    });
    expect(input.harnessEnv?.ENGRAM_MCP_SERVERS).toBeUndefined();
    const policy = JSON.parse(input.integrationPolicyJson!);
    expect(policy.mcp_injects.map((rule: { mcp_tool: string }) => rule.mcp_tool)).toEqual(["create"]);
    expect(policy.injects).toEqual([]);
  });

  test("child sessions keep both discovery surfaces after a connector edit", async () => {
    const current = userScopedProfile();
    current.integrationGrants[0]!.surface = "both";
    const connector = {...acmeConnector,
      cli: { bins: ["acme"], doc: "CLI usage" },
      mcp: { transport:"http", endpoint:"/mcp", doc:"Remote usage" },
      operations:[...acmeConnector.operations,{grants:["issues:write"],match:{mcpTool:"create"}}],
    };
    const sources = userDeps([{provider:"acme",status:"connected"}]);
    const parent = await compileSessionCreateInput(current, {
      ...sources, connectors:{list:async()=>[{provider:"acme",config:connector}]},
    });
    const snapshot = buildLaunchPolicy(current,parent);
    const child = await compileSessionCreateInput(current, sources, {snapshot});
    expect(child.harnessEnv?.ENGRAM_MCP_SERVERS).toBe(parent.harnessEnv?.ENGRAM_MCP_SERVERS);
    expect(JSON.parse(child.harnessEnv!.ENGRAM_CLI_INTEGRATIONS)[0]).toMatchObject({
      mcpServer:"acme", mcpDoc:"Remote usage",
    });
  });

  test("freeze the generated MCP descriptor without guest credentials or trigger overrides", async () => {
    const current = userScopedProfile();
    current.envVars.ENGRAM_MCP_SERVERS = "profile override";
    const connector = {
      ...acmeConnector,
      mcp: { transport: "http", endpoint: "/mcp" },
      operations: [{ grants: ["issues:write"], match: { mcpTool: "create" } }],
    };
    const input = await compileSessionCreateInput(current, {
      ...userDeps([{ provider: "acme", status: "connected" }]),
      connectors: { list: async () => [{ provider: "acme", config: connector }] },
    }, { extraHarnessEnv: { ENGRAM_MCP_SERVERS: "trigger override" } });
    const expected = [{ name:"acme", transport:"http", url:"https://api.acme.test/mcp", allowedTools:["create"], writeTools:["create"] }];
    const snapshot = buildLaunchPolicy(current, input);
    expect(JSON.parse(snapshot.mcpServersJson!)).toEqual(expected);
    const child = await compileSessionCreateInput(
      current,
      {
        ...userDeps([{ provider: "acme", status: "connected" }]),
        connectors: {
          list: async () => {
            throw new Error("No live registry for a child");
          },
        },
      },
      { snapshot },
    );
    expect(child.harnessEnv?.ENGRAM_MCP_SERVERS).toEqual(snapshot.mcpServersJson);
    expect(child.integrationPolicyJson).toEqual(input.integrationPolicyJson);
    expect(snapshot.integrationConnections[0]?.mcpPowers).toEqual(["issues:write"]);
    expect(input.harnessEnv?.ENGRAM_MCP_SERVERS).toEqual(snapshot.mcpServersJson);
    expect(input.harnessEnv?.ENGRAM_CLI_INTEGRATIONS).toBeUndefined();
    expect(input.selectedSkills ?? []).not.toContain("integrations-cli");
    expect(JSON.parse(input.integrationPolicyJson!).mcp_injects[0].mint_source.oauth_user.user_id).toBe("user-7");
  });

  test("a human run with the credential connected stamps oauth_user", async () => {
const inp = await compileSessionCreateInput(
      userScopedProfile(),
      userDeps([{ provider: "acme", status: "connected" }]),
    );
    const policy = policyOf(inp);
    expect(policy.injects).toHaveLength(1);
    expect(policy.injects?.[0]?.secret_ref).toBe("");
    expect(policy.injects?.[0]?.mint_source).toEqual({
      oauth_user: { user_id: "user-7", connection_id: "default-acme", provider: "acme" },
    });
  });

  // ADR 0115 amendment: a missing personal credential no longer blocks the
  // launch — the integration is disabled for the session (no org fallback,
  // no capability, no policy entry, no snapshot grant).
  test("a human run without the credential launches with the integration disabled", async () => {
    const inp = await compileSessionCreateInput(userScopedProfile(), userDeps([]));
    expect(inp.capabilities).toBeUndefined();
    expect(inp.integrationPolicyJson).toBeUndefined();
    expect(inp.integrationGrants).toEqual([]);
    expect(inp.integrationConnections).toEqual([]);
  });

  // A launch with no start screen (Slack, automations, the CLI) must still
  // learn why the integration is off, so the agent can send the person to
  // their personal credential instead of the healthy org connection.
  test("a drop tells the session which integration is off and how to turn it on", async () => {
    const inp = await compileSessionCreateInput(userScopedProfile(), userDeps([]));
    expect(inp.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).toContain(
      droppedIntegrationsPrompt(["Acme"]),
    );
    expect(inp.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).toContain("Settings → Credentials");
  });

  test("a connected credential adds no drop note", async () => {
    const inp = await compileSessionCreateInput(
      userScopedProfile(),
      userDeps([{ provider: "acme", status: "connected" }]),
    );
    expect(inp.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT ?? "").not.toContain("turned off");
  });

  test("a broken credential disables too (presence is not enough)", async () => {
    const inp = await compileSessionCreateInput(
      userScopedProfile(),
      userDeps([{ provider: "acme", status: "broken" }]),
    );
    expect(inp.capabilities).toBeUndefined();
    expect(inp.integrationPolicyJson).toBeUndefined();
  });

  test("an unwired credential lister fails closed to disabled, never org", async () => {
    const inp = await compileSessionCreateInput(userScopedProfile(), userDeps(undefined));
    expect(inp.capabilities).toBeUndefined();
    expect(inp.integrationPolicyJson).toBeUndefined();
  });

  test("a drop only removes the unsatisfied integration, not its neighbors", async () => {
    const inp = await compileSessionCreateInput(
      profile({
        integrationGrants: [
          {
            connectionId: "default-acme",
            operation: "issues:write",
            resourceConstraints: [],
            credentialScope: "user" as const,
          },
          { connectionId: "default-github", operation: "issues:write", resourceConstraints: [] },
        ],
      }),
      userDeps([]),
    );
    expect(inp.capabilities).toEqual(["github:issues:write"]);
    expect(inp.integrationGrants).toEqual([
      { connectionId: "default-github", operation: "issues:write", resourceConstraints: [] },
    ]);
    expect(inp.integrationConnections?.map((c) => c.provider)).toEqual(["github"]);
    // No acme inject in the policy, and no org fallback for it.
    const policy = policyOf(inp);
    expect(
      (policy.injects ?? []).some((inject) => inject.secret_ref === "acme.token"),
    ).toBe(false);
  });

  test("a programmatic run compiles the org credential and never gates", async () => {
const inp = await compileSessionCreateInput(
      userScopedProfile(),
      {
        ...userDeps([]),
        listUserConnectorCredentials: async () => {
          throw new Error("the gate must not run for programmatic sessions");
        },
      },
      { programmatic: true },
    );
    const policy = policyOf(inp);
    expect(policy.injects?.[0]?.secret_ref).toBe("acme.token");
    expect(policy.injects?.[0]?.mint_source).toBeNull();
  });

  test("an unscoped grant compiles the org credential for a human run", async () => {
const inp = await compileSessionCreateInput(
      profile({
        integrationGrants: [
          { connectionId: "default-acme", operation: "issues:write", resourceConstraints: [] },
        ],
      }),
      userDeps([]),
    );
    const policy = policyOf(inp);
    expect(policy.injects?.[0]?.secret_ref).toBe("acme.token");
    expect(policy.injects?.[0]?.mint_source).toBeNull();
  });

  test("a capability override compiles org authority and never gates", async () => {
const inp = await compileSessionCreateInput(
      userScopedProfile(),
      {
        ...userDeps([]),
        listUserConnectorCredentials: async () => {
          throw new Error("the gate must not run under a capability override");
        },
      },
      { capabilityOverride: ["acme:issues:write"] },
    );
    const policy = policyOf(inp);
    expect(policy.injects?.[0]?.secret_ref).toBe("acme.token");
    expect(policy.injects?.[0]?.mint_source).toBeNull();
  });
});

describe("compileSessionCreateInput: federated connectors", () => {
  const TENANT = "11111111-1111-4111-8111-111111111111";
  const CLIENT = "22222222-2222-4222-8222-222222222222";
  const federatedProfile = () =>
    profile({
      integrationGrants: [
        { connectionId: "default-entra_graph", operation: "users:read", resourceConstraints: [] },
      ],
    });
  const federatedDeps = (settings: Record<string, string>): SessionCompileDeps => {
    const connections = fakeConnections();
    const get = connections.get;
    connections.get = async (id) => ({ ...(await get(id))!, config: { settings } });
    return {
      ...deps(),
      connectors: { list: async () => [{ provider: "entra_graph", config: entraGraph }] },
      connections,
    };
  };

  test("the session snapshot holds the resolved exchange and the policy names the connection", async () => {
    const inp = await compileSessionCreateInput(
      federatedProfile(),
      federatedDeps({ tenant_id: TENANT, client_id: CLIENT }),
    );
    expect(inp.integrationConnections).toEqual([
      {
        id: "default-entra_graph",
        alias: "default-entra_graph",
        provider: "entra_graph",
        displayName: "entra_graph",
        config: { settings: { tenant_id: TENANT, client_id: CLIENT } },
        genericOidcIssuer: true,
        federated: {
          exchange: "client_assertion",
          tokenUrl: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
          audience: "api://AzureADTokenExchange",
          clientId: CLIENT,
          scopes: ["https://graph.microsoft.com/.default"],
          subjectScope: "connection",
        },
      },
    ]);
    const policy = JSON.parse(inp.integrationPolicyJson ?? "{}") as {
      injects?: Array<Record<string, unknown>>;
    };
    expect(policy.injects).toHaveLength(1);
    expect(policy.injects?.[0]).toMatchObject({
      hosts: ["graph.microsoft.com"],
      methods: ["GET"],
      path_globs: ["/v1.0/users*"],
      header_name: "Authorization",
      header_template: "Bearer {}",
      secret_ref: "",
      mint_source: { federated: { connection_id: "default-entra_graph", provider: "entra_graph" } },
    });
  });

  test("a connection with no settings gets no exchange and no credential", async () => {
    const inp = await compileSessionCreateInput(federatedProfile(), federatedDeps({}));
    expect(inp.integrationConnections?.[0]).not.toHaveProperty("federated");
    const policy = JSON.parse(inp.integrationPolicyJson ?? "{}") as { injects?: unknown[] };
    expect(policy.injects ?? []).toEqual([]);
  });
});

describe("session router authorization", () => {
  const router = registry.getModelRouterDefinition("openrouter")!;
  const routed = profile({ modelRouter: "openrouter", model: "z-ai/glm-5.2" });
  const inconsistent = {
    code: Code.FailedPrecondition,
    rawMessage: "model router returned an inconsistent session configuration",
  };

  function compile(modelRouters = fakeModelRouters()) {
    return compileSessionCreateInput(routed, {
      ...deps(null),
      harnessCatalog: providerHarnessCatalog(),
      orgSecret: { listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }) },
      modelRouters,
    });
  }

  test.each([
    { profileModel: null, override: undefined, expected: "deepseek/deepseek-v4-pro-0813" },
    { profileModel: "profile/model", override: undefined, expected: "profile/model" },
    { profileModel: "profile/model", override: "selected/model", expected: "selected/model" },
  ])("selects the request, profile or router model in order (%#)", async ({ profileModel, override, expected }) => {
    const input = await compileSessionCreateInput(
      profile({ modelRouter: "openrouter", model: profileModel }),
      {
        ...deps(null),
        harnessCatalog: providerHarnessCatalog(),
        orgSecret: { listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }) },
        modelRouters: fakeModelRouters(routedModel({ modelId: expected, supportedParameters: ["reasoning_effort"] })),
      },
      { model: override },
    );
    expect(input.model).toBe(expected);
    expect(input.harnessEnv?.ENGRAM_MODEL_ROUTER_MODEL).toBe(expected);
    expect(input.effort).toBe("high");
    expect(input.harnessEnv?.MAX_THINKING_TOKENS).toBe("32000");
  });

  test("a listed key cannot bypass the router readiness check", async () => {
    const check = router.checkReadiness.bind(router);
    const readiness = spyOn(router, "checkReadiness");
    const compiler = spyOn(router, "compileSession");
    try {
      readiness.mockImplementation(() => check({ listSecrets: async () => ({ secrets: [] }) }));
      await expect(compile()).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(readiness).toHaveBeenCalledTimes(1);
      expect(compiler).not.toHaveBeenCalled();
    } finally {
      compiler.mockRestore();
      readiness.mockRestore();
    }
  });

  test("a failed readiness lookup keeps the original RPC code", async () => {
    const readiness = spyOn(router, "checkReadiness");
    try {
      readiness.mockRejectedValue(new ConnectError("lookup failed", Code.Unavailable));
      await expect(compile()).rejects.toMatchObject({ code: Code.Unavailable });
    } finally {
      readiness.mockRestore();
    }
  });

  test.each([{ modelId: "other/model" }, { routerId: "other" }])(
    "rejects a catalog row for another target (%#)",
    async (over) => {
      const store = fakeModelRouters();
      store.getModel = async () => routedModel(over);
      await expect(compile(store)).rejects.toMatchObject(inconsistent);
    },
  );

  test.each([
    "router", "model", "host", "protocol", "URL", "environment model", "environment router", "environment protocol",
    "grant host", "grant pattern", "grant key", "grant mode", "grant variable",
  ])("rejects a session compiler that changes the %s", async (field) => {
    const original = router.compileSession!.bind(router);
    const compiler = spyOn(router, "compileSession");
    try {
      compiler.mockImplementation((input) => {
        // Change the input too. It must not be the source of the expected host.
        if (field === "host") input.host = "other.example";
        const result = original(input);
        switch (field) {
          case "router": result.routerId = "other"; break;
          case "model": result.modelId = "other/model"; break;
          case "protocol": result.protocol = "openai_responses"; break;
          case "URL": result.harnessEnv.ENGRAM_MODEL_ROUTER_BASE_URL = "https://other.example/api"; break;
          case "environment model": result.harnessEnv.ENGRAM_MODEL_ROUTER_MODEL = "other/model"; break;
          case "environment router": result.harnessEnv.ENGRAM_MODEL_ROUTER_ID = "other"; break;
          case "environment protocol": result.harnessEnv.ENGRAM_MODEL_ROUTER_PROTOCOL = "openai_responses"; break;
          case "grant host": result.grant.allow_hosts.push("other.example"); break;
          case "grant pattern": result.grant.allow_host_patterns.push("*.example"); break;
          case "grant key": result.grant.secret_ref = "other.key"; break;
          case "grant mode": result.grant.mode = "literal"; break;
          case "grant variable": result.grant.env_var = ORG_ENV; break;
        }
        return result;
      });
      await expect(compile()).rejects.toMatchObject(inconsistent);
    } finally {
      compiler.mockRestore();
    }
  });

  test("only session router fields reach the harness", async () => {
    const original = router.compileSession!.bind(router);
    const compiler = spyOn(router, "compileSession");
    try {
      compiler.mockImplementation((input) => {
        const result = original(input);
        Object.assign(result.harnessEnv, { [ORG_ENV]: "unexpected", ENGRAM_MODEL_ROUTER_API_KEY: "fixture" });
        return result;
      });
      const input = await compile();
      expect(compiler).toHaveBeenCalledTimes(1);
      expect(input.harnessEnv?.[ORG_ENV]).toBeUndefined();
      expect(input.harnessEnv?.ENGRAM_MODEL_ROUTER_API_KEY === undefined).toBe(true);
    } finally {
      compiler.mockRestore();
    }
  });

  test("rejects a definition for a different router before launch", async () => {
    const get = spyOn(registry, "getModelRouterDefinition");
    try {
      get.mockReturnValue({ ...router, id: "other" });
      await expect(compile()).rejects.toMatchObject(inconsistent);
    } finally {
      get.mockRestore();
    }
  });

  test("a session requires a compiler even with a matching protocol", async () => {
    const get = spyOn(registry, "getModelRouterDefinition");
    try {
      get.mockReturnValue({ ...router, compileSession: undefined });
      await expect(compile()).rejects.toMatchObject({ code: Code.FailedPrecondition });
    } finally {
      get.mockRestore();
    }
  });
});

describe("compileSessionCreateInput", () => {
  test("resolves the profile image → imageUri, mode agent", async () => {
    const inp = await compileSessionCreateInput(profile(), deps());
    expect(inp.imageUri).toBe("uri-1");
    expect(inp.mode).toBe("agent");
  });

  test("sets the base system prompt with no extra harness env", async () => {
    const inp = await compileSessionCreateInput(profile(), deps());
    expect(inp.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).toBe(BASE_SYSTEM_PROMPT);
  });

  test("enables private browser image observations only with the browser skill", async () => {
    const withBrowser = await compileSessionCreateInput(profile({ skills: ["browser"] }), deps());
    expect(withBrowser.selectedSkills).toEqual(["browser"]);
    expect(withBrowser.harnessEnv?.ENGRAM_BROWSER_VIEW_ENABLED).toBe("1");

    const withoutBrowser = await compileSessionCreateInput(profile(), deps(), {
      extraHarnessEnv: { ENGRAM_BROWSER_VIEW_ENABLED: "1" },
    });
    expect(withoutBrowser.harnessEnv?.ENGRAM_BROWSER_VIEW_ENABLED).toBeUndefined();
  });

  test("appends the base prompt after extraHarnessEnv's system prompt", async () => {
    const inp = await compileSessionCreateInput(profile({ envVars: { FOO: "bar" } }), deps(), {
      extraHarnessEnv: { ENGRAM_APPEND_SYSTEM_PROMPT: "be concise" },
    });
    expect(inp.harnessEnv).toMatchObject({
      FOO: "bar",
      ENGRAM_APPEND_SYSTEM_PROMPT: `be concise\n\n${BASE_SYSTEM_PROMPT}`,
    });
  });

  // The harness's declared user credential is MANDATORY for a human
  // run — always injected, independent of includeUserTokens.
  test("always injects the harness user_env for a human run, regardless of includeUserTokens", async () => {
    const off = await compileSessionCreateInput(profile({ includeUserTokens: false }), deps("tok"));
    expect(off.harnessEnv?.[USER_ENV]).toBe("tok");
    const on = await compileSessionCreateInput(profile({ includeUserTokens: true }), deps("tok"));
    expect(on.harnessEnv?.[USER_ENV]).toBe("tok");
  });

  test("human auth is principal-authoritative over profile and trigger env values", async () => {
    const inp = await compileSessionCreateInput(
      profile({ envVars: { [USER_ENV]: "profile-token", [ORG_ENV]: "profile-org-token" } }),
      deps("user-token"),
      { extraHarnessEnv: { [USER_ENV]: "trigger-token", [ORG_ENV]: "trigger-org-token" } },
    );
    expect(inp.harnessEnv?.[USER_ENV]).toBe("user-token");
    expect(inp.harnessEnv?.[ORG_ENV]).toBeUndefined();
  });

  // Don't silently boot un-authed — block the create with the env-var
  // name in the message (the client renders the descriptor's setup hint).
  test("blocks a human run when the harness user credential is not set", async () => {
    await expect(compileSessionCreateInput(profile(), deps(null))).rejects.toThrow(
      /CLAUDE_CODE_OAUTH_TOKEN.*isn't set/s,
    );
  });

  // includeUserTokens now means "also carry my OTHER saved tokens".
  test("includeUserTokens additionally injects the user's OTHER saved tokens", async () => {
    const inp = await compileSessionCreateInput(
      profile({ includeUserTokens: true }),
      deps("tok", undefined, { GH_TOKEN: "ghp", [USER_ENV]: "tok" }),
    );
    expect(inp.harnessEnv?.GH_TOKEN).toBe("ghp");
    expect(inp.harnessEnv?.[USER_ENV]).toBe("tok");
  });

  test("without includeUserTokens, other saved tokens are NOT injected (only the harness user_env)", async () => {
    const inp = await compileSessionCreateInput(
      profile({ includeUserTokens: false }),
      deps("tok", undefined, { GH_TOKEN: "ghp" }),
    );
    expect(inp.harnessEnv?.GH_TOKEN).toBeUndefined();
    expect(inp.harnessEnv?.[USER_ENV]).toBe("tok");
  });

  test("injects the user token under the harness's declared user_env, not a hardcoded name", async () => {
    const customDeps: SessionCompileDeps = {
      images: {
        listEnabledImages: async () => ({ images: [{ id: "img-1", imageUri: "uri-1" }] }),
      } as unknown as ImagesClient,
      connectors: { list: async () => [] },
      harnessCatalog: {
        listHarnesses: async () => ({
          harnesses: [
            {
              name: "claude",
              descriptor: { auth: { userEnv: "OPENCODE_TOKEN" }, models: [], effort: [] },
            },
          ],
        }),
      },
      resolveUserToken: async (envVar) => (envVar === "OPENCODE_TOKEN" ? "tok-123" : null),
      resolveAllUserTokens: async () => ({}),
      connections: fakeConnections(),
    };
    const inp = await compileSessionCreateInput(profile({ includeUserTokens: true }), customDeps);
    expect(inp.harnessEnv?.OPENCODE_TOKEN).toBe("tok-123");
    expect(inp.harnessEnv?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  // ADR 0063 B4 (amended): strict-by-principal credentials.
  test("a human-owned task injects user_env and no org_env secret", async () => {
    // The PRINCIPAL decides the credential, never the task type/surface: a
    // Slack mention email-matched to a real engrams user rides that user's
    // token exactly like the chat UI. (A `type === "chat"` gate would boot Slack
    // sessions credential-less — "Not logged in".)
    const inp = await compileSessionCreateInput(
      profile({ includeUserTokens: true }),
      deps("tok"),
      {},
    );
    expect(inp.harnessEnv?.[USER_ENV]).toBe("tok");
    const policy = inp.integrationPolicyJson
      ? (JSON.parse(inp.integrationPolicyJson) as { secrets?: Array<{ env_var: string }> })
      : { secrets: [] };
    expect((policy.secrets ?? []).some((s) => s.env_var === ORG_ENV)).toBe(false);
  });

  test("a service account uses the native organization credential", async () => {
    const inp = await compileSessionCreateInput(
      profile({
        includeUserTokens: true,
        envVars: { [USER_ENV]: "profile-user-token", [ORG_ENV]: "profile-org-token" },
      }),
      deps("tok"),
      {
        programmatic: true,
        extraHarnessEnv: { [USER_ENV]: "trigger-user-token", [ORG_ENV]: "trigger-org-token" },
      },
    );
    expect(inp.harnessEnv?.[USER_ENV]).toBeUndefined();
    expect(inp.harnessEnv?.[ORG_ENV]).toBeUndefined();
    const policy = JSON.parse(inp.integrationPolicyJson!) as {
      secrets?: Array<{ secret_ref: string; env_var: string; mode: string }>;
    };
    expect((policy.secrets ?? []).find((s) => s.env_var === ORG_ENV)).toMatchObject({
      secret_ref: ORG_ENV,
      env_var: ORG_ENV,
      mode: "literal",
    });
  });

  test("binds a human Codex OAuth connection without putting OAuth bytes in harnessEnv", async () => {
    const codexDeps: SessionCompileDeps = {
      ...deps(null),
      harnessCatalog: providerHarnessCatalog(),
      hasOAuthCredential: async (provider) => provider === "openai-codex",
      oauthSubject: {
        kind: OauthSubjectKind.USER,
        id: "user-1",
      },
    };
    const input = await compileSessionCreateInput(profile({ harness: "codex" }), codexDeps);
    expect(input.oauthCredential).toEqual({
      subject: { kind: OauthSubjectKind.USER, id: "user-1" },
      provider: "openai-codex",
    });
    expect(input.harnessEnv?.OPENAI_API_KEY).toBeUndefined();
    expect(input.harnessEnv?.ENGRAM_MODEL_ROUTER_ID).toBeUndefined();
    expect(JSON.parse(input.integrationPolicyJson!).network.allow_hosts).toEqual(["api.openai.com"]);
    expect(JSON.stringify(input.harnessEnv)).not.toContain("openai-codex");
  });

  test("blocks disconnected human Codex but keeps the service-account API-key path", async () => {
    const codexDeps: SessionCompileDeps = {
      ...deps(null),
      harnessCatalog: providerHarnessCatalog(),
      hasOAuthCredential: async () => false,
      oauthSubject: {
        kind: OauthSubjectKind.USER,
        id: "user-1",
      },
    };
    await expect(
      compileSessionCreateInput(profile({ harness: "codex" }), codexDeps),
    ).rejects.toThrow(/Settings → Credentials/);

    const serviceInput = await compileSessionCreateInput(profile({ harness: "codex" }), codexDeps, {
      programmatic: true,
    });
    expect(serviceInput.oauthCredential).toBeUndefined();
    const policy = JSON.parse(serviceInput.integrationPolicyJson!) as {
      secrets?: Array<{ env_var: string }>;
    };
    expect(policy.secrets?.some((secret) => secret.env_var === "CODEX_API_KEY")).toBe(true);
  });

  test("passes the prompt through when set", async () => {
    const inp = await compileSessionCreateInput(profile(), deps(), { prompt: "do the thing" });
    expect(inp.prompt).toBe("do the thing");
  });

  test("throws if the profile image is no longer enabled", async () => {
    await expect(compileSessionCreateInput(profile(), deps(null, []))).rejects.toThrow(
      /no longer enabled/,
    );
  });

  // ADR 0063 B2: harness / model / effort resolution + env mapping.
  test("defaults to the deployment harness + descriptor default model/effort env", async () => {
    const inp = await compileSessionCreateInput(profile(), deps());
    expect(inp.harness).toBe("claude");
    expect(inp.harnessEnv).toMatchObject({
      ANTHROPIC_MODEL: "claude-opus-4-8",
      MAX_THINKING_TOKENS: "32000",
    });
  });

  test("profile default harness/model resolve when no override", async () => {
    const inp = await compileSessionCreateInput(
      profile({ harness: "claude", model: "sonnet" }),
      deps(),
    );
    expect(inp.harness).toBe("claude");
    expect(inp.harnessEnv?.ANTHROPIC_MODEL).toBe("claude-sonnet-4-6");
  });

  test("per-session model override beats the profile default", async () => {
    const inp = await compileSessionCreateInput(profile({ model: "opus" }), deps(), {
      model: "sonnet",
    });
    expect(inp.harnessEnv?.ANTHROPIC_MODEL).toBe("claude-sonnet-4-6");
  });

  test("an explicit model picker wins over a stale ANTHROPIC_MODEL in env_vars", async () => {
    const inp = await compileSessionCreateInput(
      profile({ envVars: { ANTHROPIC_MODEL: "stale" } }),
      deps(),
      { model: "sonnet" },
    );
    expect(inp.harnessEnv?.ANTHROPIC_MODEL).toBe("claude-sonnet-4-6");
  });

  test("a routed launch passes the model's catalog prices to the harness", async () => {
    const pricing = { prompt: "0.00000024", completion: "0.0000084", input_cache_read: "0.0000002" };
    const priced: SessionCompileDeps = {
      ...deps(),
      harnessCatalog: providerHarnessCatalog(),
      orgSecret: { listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }) },
      modelRouters: fakeModelRouters(routedModel({ upstream: { pricing } })),
    };
    const inp = await compileSessionCreateInput(
      profile({ modelRouter: "openrouter", model: "z-ai/glm-5.2" }),
      priced,
      { programmatic: true },
    );
    expect(JSON.parse(inp.harnessEnv!.ENGRAM_MODEL_ROUTER_PRICING!)).toEqual(pricing);

    const unpriced = await compileSessionCreateInput(
      profile({
        modelRouter: "openrouter",
        model: "z-ai/glm-5.2",
        envVars: { ENGRAM_MODEL_ROUTER_PRICING: '{"prompt":"0","completion":"0"}' },
      }),
      { ...priced, modelRouters: fakeModelRouters() },
      { programmatic: true },
    );
    expect(unpriced.harnessEnv?.ENGRAM_MODEL_ROUTER_PRICING).toBeUndefined();
  });

  test.each([
    { harness: "claude", protocol: "anthropic_messages", path: "/api" },
    { harness: "codex", protocol: "openai_responses", path: "/api/v1" },
  ])("routed launches replace native login and egress for both principals in every region (%#)", async ({
    harness, protocol, path,
  }) => {
    for (const host of ["openrouter.ai", "us.openrouter.ai", "eu.openrouter.ai"]) {
      const connections = fakeConnections();
      const row = (await connections.getDefault("openrouter"))!;
      connections.getDefault = async () => ({ ...row, config: { settings: { api_host: host } } });
      for (const programmatic of [false, true]) {
        const input = await compileSessionCreateInput(
          profile({ harness, modelRouter: "openrouter", model: "z-ai/glm-5.2" }),
          {
            ...deps(),
            connections,
            harnessCatalog: providerHarnessCatalog(),
            hasOAuthCredential: async () => true,
            oauthSubject: { kind: OauthSubjectKind.USER, id: "user-1" },
            orgSecret: { listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }) },
            modelRouters: fakeModelRouters(),
          },
          { programmatic },
        );
        expect(input.harness).toBe(harness);
        expect(input.modelRouter).toBe("openrouter");
        expect(input.harnessEnv).toMatchObject({
          ENGRAM_MODEL_ROUTER_ID: "openrouter",
          ENGRAM_MODEL_ROUTER_MODEL: "z-ai/glm-5.2",
          ENGRAM_MODEL_ROUTER_BASE_URL: `https://${host}${path}`,
          ENGRAM_MODEL_ROUTER_PROTOCOL: protocol,
        });
        expect(input.oauthCredential).toBeUndefined();
        expect(input.harnessEnv?.[USER_ENV]).toBeUndefined();
        expect(input.harnessEnv?.[ORG_ENV]).toBeUndefined();
        expect(input.harnessEnv?.CODEX_API_KEY).toBeUndefined();
        expect(input.harnessEnv?.ENGRAM_MODEL_ROUTER_API_KEY).toBeUndefined();
        const policy = JSON.parse(input.integrationPolicyJson!);
        expect(policy.network.allow_hosts).toEqual([host]);
        expect(policy.network.allow_host_patterns).toEqual([]);
        expect(policy.secrets).toEqual([{
          secret_ref: "openrouter.api_key",
          env_var: "ENGRAM_MODEL_ROUTER_API_KEY",
          mode: "broker",
          allow_hosts: [host],
          allow_host_patterns: [],
        }]);
      }
    }
  });

  test("fails before create when a routed model key is missing", async () => {
    const providerDeps: SessionCompileDeps = {
      ...deps(),
      harnessCatalog: providerHarnessCatalog(),
      orgSecret: { listSecrets: async () => ({ secrets: [] }) },
      modelRouters: fakeModelRouters(),
    };
    try {
      await compileSessionCreateInput(
        profile({ modelRouter: "openrouter", model: "z-ai/glm-5.2" }),
        providerDeps,
      );
      throw new Error("expected a missing-secret failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ConnectError);
      if (!(error instanceof ConnectError)) throw error;
      expect(error.code).toBe(Code.FailedPrecondition);
      expect(error.message).not.toContain("openrouter.api_key");
      expect(error.message).toContain("OpenRouter");
      expect(error.message).toContain("admin");
    }
  });

  test("fails before create for an unavailable model or protocol mismatch", async () => {
    const base: SessionCompileDeps = {
      ...deps(),
      harnessCatalog: providerHarnessCatalog(),
      orgSecret: {
        listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }),
      },
      modelRouters: fakeModelRouters(routedModel({ available: false })),
    };
    const routedProfile = profile({ modelRouter: "openrouter", model: "z-ai/glm-5.2" });
    await expect(compileSessionCreateInput(routedProfile, base)).rejects.toMatchObject({
      code: Code.FailedPrecondition,
    });

    await expect(
      compileSessionCreateInput(routedProfile, {
        ...base,
        modelRouters: fakeModelRouters(),
        harnessCatalog: {
          listHarnesses: async () => ({
            harnesses: [
              {
                name: "claude",
                descriptor: {
                  auth: { userEnv: USER_ENV, orgEnv: ORG_ENV },
                  routerProtocols: [],
                  models: [{ id: "opus", default: true, env: {} }],
                  effort: [],
                },
              },
            ],
          }),
        },
      }),
    ).rejects.toMatchObject({ code: Code.FailedPrecondition });
  });

  test("applies the human policy gate and omits effort for a non-reasoning routed model", async () => {
    const providerDeps: SessionCompileDeps = {
      ...deps(),
      harnessCatalog: providerHarnessCatalog(),
      orgSecret: { listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }) },
      modelRouters: fakeModelRouters(routedModel({ supportedParameters: ["tools"], userEnabled: false })),
    };
    const routedProfile = profile({ modelRouter: "openrouter", model: "z-ai/glm-5.2", effort: "high" });
    await expect(compileSessionCreateInput(routedProfile, providerDeps)).rejects.toMatchObject({ code: Code.PermissionDenied });
    const input = await compileSessionCreateInput(routedProfile, providerDeps, { programmatic: true });
    expect(input.effort).toBeUndefined();
    expect(input.harnessEnv?.MAX_THINKING_TOKENS).toBeUndefined();
  });

  test("models without secret refs preserve native principal credential rules", async () => {
    const human = await compileSessionCreateInput(profile(), deps("human-token"));
    expect(human.harnessEnv?.[USER_ENV]).toBe("human-token");
    expect(human.harnessEnv?.[ORG_ENV]).toBeUndefined();
    const humanPolicy = human.integrationPolicyJson
      ? (JSON.parse(human.integrationPolicyJson) as { secrets: Array<{ env_var: string }> })
      : { secrets: [] };
    expect(humanPolicy.secrets.some((secret) => secret.env_var === ORG_ENV)).toBe(false);

    const programmatic = await compileSessionCreateInput(profile(), deps(), { programmatic: true });
    expect(programmatic.harnessEnv?.[USER_ENV]).toBeUndefined();
    expect(programmatic.harnessEnv?.[ORG_ENV]).toBeUndefined();
    const programmaticPolicy = JSON.parse(programmatic.integrationPolicyJson!) as {
      secrets: Array<{ secret_ref: string; env_var: string; mode: string }>;
    };
    expect(programmaticPolicy.secrets).toEqual([
      expect.objectContaining({
        secret_ref: ORG_ENV,
        env_var: ORG_ENV,
        mode: "literal",
      }),
    ]);
  });

  // ADR 0031 §7: git commit attribution.
  test("owner identity stamps ENGRAM_USER_NAME/EMAIL for the guest gitconfig", async () => {
    const inp = await compileSessionCreateInput(profile(), deps(), {
      owner: { name: "Ada Lovelace", email: "ada@example.com" },
    });
    expect(inp.harnessEnv).toMatchObject({
      ENGRAM_USER_NAME: "Ada Lovelace",
      ENGRAM_USER_EMAIL: "ada@example.com",
    });
  });

  test("no owner → no attribution env", async () => {
    const inp = await compileSessionCreateInput(profile(), deps());
    expect(inp.harnessEnv?.ENGRAM_USER_EMAIL).toBeUndefined();
    expect(inp.harnessEnv?.ENGRAM_USER_NAME).toBeUndefined();
  });

  test("injects ENGRAM_TOOLS with capability-gated and ungated manifest tools", async () => {
    const toolRegistry = createToolRegistry();
    toolRegistry.register({
      name: "always_available",
      description: "Available to every profile.",
      input: z.object({ value: z.string() }),
      output: z.object({ ok: z.boolean() }),
      handling: "handled",
      execution: "sync",
      handler: async () => ({ ok: true }),
    });
    toolRegistry.register({
      name: "save_memory",
      description: "Save a note.",
      input: z.object({ text: z.string() }),
      output: z.object({ saved: z.boolean() }),
      handling: "handled",
      execution: "sync",
      capability: "memory:write",
      handler: async () => ({ saved: true }),
    });
    toolRegistry.register({
      name: "admin_only",
      description: "Requires another capability.",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handling: "handled",
      execution: "sync",
      capability: "admin:tools",
      handler: async () => ({ ok: true }),
    });

    const inp = await compileSessionCreateInput(
      profile({ integrationGrants: [defaultGrant("memory:write")] }),
      { ...deps(), toolRegistry },
    );
    const manifest = JSON.parse(inp.harnessEnv!.ENGRAM_TOOLS!) as Array<{ name: string }>;
    expect(manifest.map((tool) => tool.name)).toEqual(["always_available", "save_memory"]);
  });

  test("selects the spec prompt and tools only for spec tasks", async () => {
    const toolRegistry = createToolRegistry();
    toolRegistry.register({
      name: "always_available",
      description: "Available to every task.",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handling: "handled",
      execution: "sync",
      handler: async () => ({ ok: true }),
    });
    toolRegistry.register({
      name: "spec_read",
      description: "Read the current spec.",
      input: z.object({}),
      output: z.object({ markdown: z.string() }),
      handling: "handled",
      execution: "sync",
      taskTypes: ["spec"],
      handler: async () => ({ markdown: "# Spec" }),
    });

    const chat = await compileSessionCreateInput(
      profile(),
      { ...deps(), toolRegistry },
      { taskType: "chat" },
    );
    const spec = await compileSessionCreateInput(
      profile(),
      { ...deps(), toolRegistry },
      { taskType: "spec" },
    );

    expect(JSON.parse(chat.harnessEnv!.ENGRAM_TOOLS!).map((tool: { name: string }) => tool.name))
      .toEqual(["always_available"]);
    expect(chat.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).not.toContain(
      SPEC_MODE_SYSTEM_PROMPT,
    );
    expect(JSON.parse(spec.harnessEnv!.ENGRAM_TOOLS!).map((tool: { name: string }) => tool.name))
      .toEqual(["always_available", "spec_read"]);
    expect(spec.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).toContain(
      SPEC_MODE_SYSTEM_PROMPT,
    );
  });

  test("carries the spec template into the spec prompt", async () => {
    const specTemplate: SpecPromptContext = {
      layers: [{ key: "intent", title: "Intent" }],
      sections: [
        {
          key: "problem",
          title: "Problem",
          layerKey: "intent",
          guidance: "State the user problem and its cost.",
          doneCriteria: ["The affected user is clear."],
          required: true,
          allowNa: false,
        },
      ],
    };

    const spec = await compileSessionCreateInput(profile(), deps(), {
      taskType: "spec",
      specTemplate,
    });
    const chat = await compileSessionCreateInput(profile(), deps(), {
      taskType: "chat",
      specTemplate,
    });

    const prompt = spec.harnessEnv!.ENGRAM_APPEND_SYSTEM_PROMPT!;
    expect(prompt).toContain("State the user problem and its cost.");
    expect(prompt).toContain("Done when: The affected user is clear.");
    expect(prompt).not.toMatch(/\bstage\b/i);
    expect(chat.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).not.toContain("State the user problem");
  });

  test("child manifests omit human-interaction tools but retain coordination tools", async () => {
    const toolRegistry = createToolRegistry();
    for (const name of ["ask_user_question", "exit_plan_mode", "spawn_session"]) {
      toolRegistry.register({
        name,
        description: name,
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        handling: "handled",
        execution: "sync",
        handler: async () => ({ ok: true }),
      });
    }

    const inp = await compileSessionCreateInput(
      profile(),
      { ...deps(), toolRegistry },
      { excludeHumanInteractionTools: true },
    );
    const manifest = JSON.parse(inp.harnessEnv!.ENGRAM_TOOLS!) as Array<{ name: string }>;
    expect(manifest.map((tool) => tool.name)).toEqual(["spawn_session"]);
  });

  test("omits ENGRAM_TOOLS when no registered tool matches the profile", async () => {
    const toolRegistry = createToolRegistry();
    toolRegistry.register({
      name: "save_memory",
      description: "Save a note.",
      input: z.object({ text: z.string() }),
      output: z.object({ saved: z.boolean() }),
      handling: "handled",
      execution: "sync",
      capability: "memory:write",
      handler: async () => ({ saved: true }),
    });

    const inp = await compileSessionCreateInput(profile(), { ...deps(), toolRegistry });
    expect(inp.harnessEnv?.ENGRAM_TOOLS).toBeUndefined();
  });

  test("Google Cloud grants mount the brokered CLI bundle and metadata ADC", async () => {
    const connections = fakeConnections();
    connections.get = async (id) => ({
      id,
      alias: "dev-vm",
      provider: "gcp",
      displayName: "Dev VM",
      isDefault: false,
      genericOidcIssuer: true,
      config: {
        workloadIdentityProvider:
          "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/engrams-dev",
        serviceAccountEmail: "dev-vm@example-project.iam.gserviceaccount.com",
        endpoints: ["compute.googleapis.com", "tunnel.cloudproxy.app"],
      },
      enabled: true,
      testedAt: new Date(0),
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
    const input = await compileSessionCreateInput(
      profile({
        integrationGrants: [
          {
            connectionId: "connection-gcp",
            operation: "compute.instances.get",
            resourceConstraints: [],
          },
        ],
      }),
      { ...deps(), connections },
    );

    expect(input.selectedSkills).toContain("integrations-cli");
    expect(input.harnessEnv?.GCE_METADATA_HOST).toBe("169.254.169.254");
    expect(input.harnessEnv?.GCE_METADATA_IP).toBe("169.254.169.254");
    expect(input.harnessEnv?.GCE_METADATA_ROOT).toBe("169.254.169.254");
    expect(input.harnessEnv?.CLOUDSDK_CORE_CHECK_GCE_METADATA).toBe("true");
    expect(input.harnessEnv?.ENGRAM_CLI_INTEGRATIONS).toContain('"provider":"gcp"');
    expect(input.harnessEnv?.ENGRAM_CLI_INTEGRATIONS).toContain(
      '"bins":["gcloud","engram-tunnel"]',
    );
    expect(input.integrationConnections).toEqual([
      {
        id: "connection-gcp",
        alias: "dev-vm",
        provider: "gcp",
        displayName: "Dev VM",
        config: {
          workloadIdentityProvider:
            "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/engrams-dev",
          serviceAccountEmail: "dev-vm@example-project.iam.gserviceaccount.com",
          endpoints: ["compute.googleapis.com", "tunnel.cloudproxy.app"],
        },
        // The session keeps the issuer its connection had at launch. It holds
        // no exchange: the broker resolves that from this config.
        genericOidcIssuer: true,
      },
    ]);
    const policy = JSON.parse(input.integrationPolicyJson ?? "{}") as {
      injects?: Array<Record<string, unknown>>;
      guest_services?: string[];
      network?: { allow_hosts?: string[] };
    };
    expect(policy.injects).toEqual([
      expect.objectContaining({
        hosts: ["compute.googleapis.com"],
        header_name: "Authorization",
        header_template: "Bearer {}",
        mint_source: { federated: { connection_id: "connection-gcp", provider: "gcp" } },
        methods: ["GET"],
      }),
    ]);
    expect(policy.guest_services).toEqual(["gcp.gce_metadata"]);
    // The host is reachable through the inject entry only.
    expect(policy.network?.allow_hosts ?? []).not.toContain("compute.googleapis.com");
  });

  test("a disabled connection cannot be stamped into a new session", async () => {
    const connections = fakeConnections();
    const get = connections.get;
    connections.get = async (id) => ({ ...(await get(id))!, enabled: false });

    await expect(
      compileSessionCreateInput(
        profile({
          integrationGrants: [
            {
              connectionId: "connection-gcp",
              operation: "compute.instances.get",
              resourceConstraints: [],
            },
          ],
        }),
        { ...deps(), connections },
      ),
    ).rejects.toThrow('integration connection "connection-gcp" is disabled');
  });

  test("extra capabilities widen integration grants but never the tool manifest", async () => {
    const cloneCapability = "github:contents:read@openai/engrams";
    const toolRegistry = createToolRegistry();
    toolRegistry.register({
      name: "review_tool",
      description: "Profile-granted review tool.",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handling: "handled",
      execution: "sync",
      capability: "engram:pr_review",
      handler: async () => ({ ok: true }),
    });
    toolRegistry.register({
      name: "must_not_leak",
      description: "A tool gated only by the per-session integration grant.",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handling: "handled",
      execution: "sync",
      capability: cloneCapability,
      handler: async () => ({ ok: true }),
    });

    const inp = await compileSessionCreateInput(
      profile({ integrationGrants: [defaultGrant("engram:pr_review")] }),
      { ...deps(), toolRegistry },
      { extraCapabilities: [cloneCapability, cloneCapability] },
    );

    expect(inp.capabilities).toEqual(["engram:pr_review", cloneCapability]);
    const policy = JSON.parse(inp.integrationPolicyJson!) as {
      injects?: Array<{
        mint_source: { connection: { connection_id: string; provider: string } } | null;
      }>;
    };
    expect(
      policy.injects?.some(
        (entry) =>
          entry.mint_source?.connection.connection_id === "default-github" &&
          entry.mint_source.connection.provider === "github",
      ),
    ).toBe(true);
    const manifest = JSON.parse(inp.harnessEnv!.ENGRAM_TOOLS!) as Array<{ name: string }>;
    expect(manifest.map((tool) => tool.name)).toEqual(["review_tool"]);
  });

  // O10: grant resolution is batched (one getMany per distinct id set) and
  // memoized — a create never resolves the same connection id twice.
  test("resolves each connection id at most once per create", async () => {
    const store = fakeConnections();
    let singleGets = 0;
    const batchedIds: string[] = [];
    const baseGet = store.get;
    store.getMany = async (ids) => {
      batchedIds.push(...ids);
      const rows = await Promise.all(ids.map((id) => baseGet(id)));
      return rows.filter((row) => row != null);
    };
    store.get = async (id) => {
      singleGets += 1;
      return baseGet(id);
    };

    await compileSessionCreateInput(
      profile({
        integrationGrants: [defaultGrant("memory:write"), defaultGrant("engram:pr_review")],
      }),
      { ...deps(), connections: store },
    );

    // The profile-capability pass reuses the effective-grant rows; nothing is
    // fetched twice and nothing falls back to per-id gets.
    expect(new Set(batchedIds).size).toBe(batchedIds.length);
    expect(singleGets).toBe(0);
  });

  test("capabilityOverride skips profile-grant resolution entirely", async () => {
    const store = fakeConnections();
    const baseGet = store.get;
    store.get = async (id) => (id === "missing-connection" ? null : baseGet(id));

    const brokenProfile = profile({
      integrationGrants: [
        {
          connectionId: "missing-connection",
          operation: "pr_review",
          resourceConstraints: [],
        },
      ],
    });

    // Without an override the broken profile grant fails the create.
    await expect(
      compileSessionCreateInput(brokenProfile, { ...deps(), connections: store }),
    ).rejects.toThrow(/does not exist/);

    // An override replaces the session authority; the unused profile grants
    // are never resolved, so the create succeeds.
    const inp = await compileSessionCreateInput(
      brokenProfile,
      { ...deps(), connections: store },
      { capabilityOverride: ["engram:pr_review"] },
    );
    expect(inp.capabilities).toEqual(["engram:pr_review"]);
  });

  test("session clamps replace capabilities/network and drop profile secrets/env", async () => {
    const reviewCapability = "engram:pr_review";
    const cloneCapability = "github:contents:read@openai/engrams";
    const toolRegistry = createToolRegistry();
    toolRegistry.register({
      name: "review_tool",
      description: "Allowed by the review clamp.",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handling: "handled",
      execution: "sync",
      capability: reviewCapability,
      handler: async () => ({ ok: true }),
    });
    toolRegistry.register({
      name: "profile_write_tool",
      description: "Must not survive the review clamp.",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handling: "handled",
      execution: "sync",
      capability: "github:pulls:write",
      handler: async () => ({ ok: true }),
    });

    const current = profile({
      integrationGrants: [defaultGrant("github:pulls:write")],
      network: {
        default: "allow",
        allowHosts: ["profile.example.com"],
        allowHostPatterns: ["*.profile.example.com"],
      },
      secrets: [
        {
          ref: "PROFILE_PAT",
          envVar: "PROFILE_PAT",
          mode: "literal",
          allowHosts: ["github.com"],
          allowHostPatterns: [],
        },
      ],
      envVars: {
        PROFILE_ONLY: "must-drop",
        ANTHROPIC_MODEL: "stale-profile-model",
      },
    });
    const inp = await compileSessionCreateInput(
      effectiveSessionProfile(current, {
        networkOverride: {
          default: "deny",
          allowHosts: ["github.com", "codeload.github.com", "api.github.com"],
          allowHostPatterns: [],
        },
        dropProfileSecretsAndEnv: true,
      }),
      { ...deps(), toolRegistry },
      {
        capabilityOverride: [reviewCapability, cloneCapability],
        extraCapabilities: ["github:issues:write"],
        extraHarnessEnv: { TRIGGER_ONLY: "kept" },
      },
    );

    expect(inp.capabilities).toEqual([reviewCapability, cloneCapability]);
    const policy = JSON.parse(inp.integrationPolicyJson!) as {
      network: {
        default: string;
        allow_hosts: string[];
        allow_host_patterns: string[];
      };
      secrets: unknown[];
    };
    expect(policy.network).toEqual({
      default: "deny",
      allow_hosts: ["github.com", "codeload.github.com", "api.github.com"],
      allow_host_patterns: [],
    });
    expect(policy.secrets).toEqual([]);
    expect(inp.harnessEnv?.PROFILE_ONLY).toBeUndefined();
    expect(inp.harnessEnv).toMatchObject({
      ANTHROPIC_MODEL: "claude-opus-4-8",
      TRIGGER_ONLY: "kept",
    });
    const manifest = JSON.parse(inp.harnessEnv!.ENGRAM_TOOLS!) as Array<{ name: string }>;
    expect(manifest.map((tool) => tool.name)).toEqual(["review_tool"]);
  });
});

// ---------------------------------------------------------------------------
// createTaskWithSession — the shared create path
// ---------------------------------------------------------------------------

const fakeProfiles = (active = true, over: Partial<ProfileRow> = {}): ProfileStore =>
  ({
    getActive: async (id: string) => (active && id === "p1" ? profile(over) : null),
  }) as unknown as ProfileStore;

/** A SessionAppStore fake that records what was reserved, and when. `order`
 *  is shared with the sessions fake so a test can assert that reservation
 *  happens BEFORE createSession — the ordering the whole feature rests on. */
function fakeSessionApps(order: string[] = []): SessionAppStore & {
  calls: Array<{ sessionId: string; ownerUserId: string; apps: SessionAppSpec[] }>;
} {
  const calls: Array<{ sessionId: string; ownerUserId: string; apps: SessionAppSpec[] }> = [];
  return {
    calls,
    async createMany(sessionId, ownerUserId, apps): Promise<SessionAppRow[]> {
      calls.push({ sessionId, ownerUserId, apps: [...apps] });
      order.push("reserve");
      return apps.map((a) => ({
        hostLabel: `${a.name}-tidy-swift-otters`,
        sessionId,
        name: a.name,
        port: a.port,
        ownerUserId,
        visibility: a.visibility ?? "org",
        createdAt: new Date(0),
      }));
    },
    async createOne() {
      throw new Error("unused");
    },
    async listBySession() {
      return [];
    },
    async getByHostLabel() {
      return null;
    },
    async deleteByHostLabel() {
      return false;
    },
    async deleteBySession() {
      return 0;
    },
  };
}

function fakeSessions(
  order: string[] = [],
): TaskSessionsClient & { createReqs: SessionCreateInput[]; deletedIds: string[] } {
  const createReqs: SessionCreateInput[] = [];
  const deletedIds: string[] = [];
  return {
    createReqs,
    deletedIds,
    createSession: async (req) => {
      createReqs.push(req);
      order.push("createSession");
      return { sessionId: "sess-1" };
    },
    deleteSession: async (req) => {
      deletedIds.push(req.sessionId);
      return {};
    },
  };
}

type TaskUpdate = { launchPolicy?: TaskLaunchPolicy };

/** Record inserts, task updates and deletes. Inject failures to test compensation. */
function recordingDb(
  records: Record<string, unknown>[],
  throwOnTx = false,
  failInsertAt?: number,
  opts: { deletes?: string[]; failOnDelete?: boolean; updates?: TaskUpdate[] } = {},
): Db {
  let insertCount = 0;
  const select = () => ({
    from: (table: unknown) => {
      expect(table).toBe(sessionRouteRollout);
      return {
        for: async () => [
          { singleton: true, active: false, admissionOpen: false, minimumReader: 0 },
        ],
      };
    },
  });
  return {
    select,
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      if (throwOnTx) throw new Error("db boom");
      const tx = {
        select,
        insert: () => ({
          values: async (v: Record<string, unknown>) => {
            insertCount += 1;
            if (insertCount === failInsertAt) throw new Error("insert boom");
            records.push(v);
          },
        }),
        update: () => ({
          set: (v: TaskUpdate) => ({
            where: async () => {
              opts.updates?.push(v);
            },
          }),
        }),
        delete: (table: { _?: unknown }) => ({
          where: async () => {
            if (opts.failOnDelete) throw new Error("delete boom");
            opts.deletes?.push(getTableName(table as Parameters<typeof getTableName>[0]));
          },
        }),
      };
      return fn(tx);
    },
  } as unknown as Db;
}

function fakeUsers(
  getIdentity: UserIdentityStore["getIdentity"] = async () => null,
): UserIdentityStore {
  return {
    getIdentity,
    async getIdentities(userIds) {
      const entries = await Promise.all(
        userIds.map(async (id) => [id, await getIdentity(id)] as const),
      );
      return new Map(
        entries.filter((entry): entry is readonly [string, UserIdentity] => entry[1] != null),
      );
    },
  };
}

const createDeps = (
  sessions: TaskSessionsClient,
  db: Db,
  opts: {
    active?: boolean;
    profileOver?: Partial<ProfileRow>;
    sessionApps?: SessionAppStore;
    previewBaseDomain?: string;
    users?: CreateTaskDeps["users"];
  } = {},
): CreateTaskDeps => ({
  profiles: fakeProfiles(opts.active ?? true, opts.profileOver ?? {}),
  images: {
    listEnabledImages: async () => ({ images: [{ id: "img-1", imageUri: "uri-1" }] }),
  } as unknown as ImagesClient,
  connectors: { list: async () => [] },
  connections: fakeConnections(),
  harnessCatalog: fakeHarnessCatalog(),
  sessions,
  // Token present by default so human (chat) creates don't hit the block.
  secrets: { get: async () => "tok", getAll: async () => ({}) },
  db,
  // Default to "unknown user" so tests exercising other seams don't hit the
  // real Drizzle fallback against the fake Db.
  users: opts.users ?? fakeUsers(),
  newTaskId: () => "task-1",
  newSessionId: () => "sess-1",
  ...(opts.sessionApps ? { sessionApps: opts.sessionApps } : {}),
  ...(opts.previewBaseDomain ? { previewBaseDomain: opts.previewBaseDomain } : {}),
});

describe("session route fields", () => {
  const reserved = {
    ENGRAM_MODEL_ROUTER_ID: "fixture",
    ENGRAM_MODEL_ROUTER_PROTOCOL: "fixture",
    ENGRAM_MODEL_ROUTER_MODEL: "fixture",
    ENGRAM_MODEL_ROUTER_BASE_URL: "fixture",
    ENGRAM_MODEL_ROUTER_PRICING: "fixture",
    ENGRAM_MODEL_ROUTER_API_KEY: "fixture",
  };
  const chat = { type: "chat", ownerUserId: "u", profileId: "p1" } as const;
  const conflict = {
    code: Code.FailedPrecondition,
    rawMessage: "A credential uses a reserved model router environment variable.",
  };

  function routerDeps(model = routedModel({ modelId: "a/model" })) {
    const connections = fakeConnections();
    const get = connections.get;
    connections.get = async (id) => id === "default-openrouter"
      ? { ...(await get(id))!, config: { settings: { api_host: "eu.openrouter.ai" } } }
      : get(id);
    return {
      connections,
      modelRouters: fakeModelRouters(model),
      harnessCatalog: providerHarnessCatalog(),
      orgSecret: { listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }) },
    };
  }

  const restrictedNetwork: ProfileRow["network"] = {
    default: "deny",
    allowHosts: ["worker.example.test"],
    allowHostPatterns: [],
  };
  test.each([
    { networkOverride: restrictedNetwork },
    { dropProfileSecretsAndEnv: true },
    { networkOverride: restrictedNetwork, dropProfileSecretsAndEnv: true },
    { dropProfileSecretsAndEnv: false },
    {},
  ])("worker limits are independent and do not change the shared profile (%#)", async (limits) => {
    const original = profile({
      envVars: { PROFILE_ONLY: "example" },
      network: { default: "allow", allowHosts: ["example.test"], allowHostPatterns: ["*.example.test"] },
      secrets: [{ ref: "other", envVar: "OTHER", mode: "literal", allowHosts: [], allowHostPatterns: [] }],
    });
    const before = structuredClone(original);
    const sessions = fakeSessions();
    const updates: TaskUpdate[] = [];
    const model = routedModel();
    const route = { modelRouter: model.routerId, model: model.modelId };
    await createSessionForExistingTask({
      ...createDeps(sessions, recordingDb([], false, undefined, { updates })),
      ...routerDeps(model),
      profiles: { getActive: async () => original },
    }, {
      taskId: "task-existing",
      profileId: original.id,
      role: "finder",
      appendSystemPrompt: "Worker instructions",
      ...route,
      ...limits,
    });

    expect(original).toEqual(before);
    const request = sessions.createReqs[0]!;
    const network = limits.networkOverride ?? before.network;
    const drop = limits.dropProfileSecretsAndEnv;
    expect(request).toMatchObject(route);
    expect(request.harnessEnv?.PROFILE_ONLY).toBe(drop ? undefined : "example");
    expect(request.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).toContain("Worker instructions");
    const policy = JSON.parse(request.integrationPolicyJson!);
    expect(policy.network).toEqual({
      default: network.default,
      allow_hosts: [...network.allowHosts, "eu.openrouter.ai"],
      allow_host_patterns: network.allowHostPatterns,
    });
    expect(policy.secrets).toEqual([
      ...(drop ? [] : [{ secret_ref: "other", env_var: "OTHER", mode: "literal", allow_hosts: [], allow_host_patterns: [] }]),
      { secret_ref: "openrouter.api_key", env_var: "ENGRAM_MODEL_ROUTER_API_KEY", mode: "broker", allow_hosts: ["eu.openrouter.ai"], allow_host_patterns: [] },
    ]);
    const saved = updates[0]?.launchPolicy;
    expect(saved).toMatchObject(route);
    expect(saved?.envVars).toEqual(drop ? {} : { PROFILE_ONLY: "example" });
    expect(saved?.network).toEqual(network);
    expect(saved?.secrets).toEqual(drop ? [] : before.secrets);
    expect(saved?.integrationPolicyJson).toBe(request.integrationPolicyJson ?? "");
  });

  test.each([
    ["openrouter", "a/first", undefined, "a/Mixed:2", "openrouter", "a/Mixed:2"],
    ["openrouter", "a/first", undefined, "opus", "openrouter", "opus"],
    ["openrouter", "a/first", "openrouter", undefined, "openrouter", "a/first"],
    [null, null, "openrouter", undefined, "openrouter", "deepseek/deepseek-v4-pro-0813"],
    [null, "opus", "openrouter", "opus", "openrouter", "opus"],
    ["openrouter", "a/first", "", undefined, undefined, "opus"],
    ["openrouter", "a/first", "", "opus", undefined, "opus"],
    [null, "opus", undefined, undefined, undefined, "opus"],
  ])("selects the model and login on the same route (%#)", async (
    profileRouter, profileModel, modelRouter, model, expectedRouter, expectedModel,
  ) => {
    for (const programmatic of [false, true]) {
      const input = await compileSessionCreateInput(
        profile({ modelRouter: profileRouter, model: profileModel }),
        { ...deps(), ...routerDeps(routedModel({ modelId: expectedModel })) },
        { modelRouter, model, programmatic },
      );
      expect(input.modelRouter).toBe(expectedRouter);
      expect(input.model).toBe(expectedModel);
      const policy = JSON.parse(input.integrationPolicyJson!);
      if (expectedRouter) {
        expect(input.harnessEnv).toMatchObject({
          ENGRAM_MODEL_ROUTER_ID: expectedRouter,
          ENGRAM_MODEL_ROUTER_MODEL: expectedModel,
          ENGRAM_MODEL_ROUTER_PROTOCOL: "anthropic_messages",
        });
        expect(input.harnessEnv?.ANTHROPIC_MODEL).toBeUndefined();
        expect(input.harnessEnv?.[USER_ENV]).toBeUndefined();
        expect(policy.secrets).toMatchObject([{ mode: "broker", env_var: "ENGRAM_MODEL_ROUTER_API_KEY" }]);
      } else {
        expect(input.harnessEnv?.ANTHROPIC_MODEL).toBe("claude-opus-4-8");
        for (const name of Object.keys(reserved)) expect(input.harnessEnv?.[name]).toBeUndefined();
        expect(input.harnessEnv?.[USER_ENV]).toBe(programmatic ? undefined : "tok");
        expect(policy.secrets).toMatchObject(programmatic ? [{ mode: "literal", env_var: ORG_ENV }] : []);
      }
    }
  });

  test("direct login can omit the model if the harness has no models", async () => {
    const input = await compileSessionCreateInput(
      profile({ harness: "codex", modelRouter: "openrouter", model: "a/first" }),
      { ...deps(), ...routerDeps() },
      { programmatic: true, modelRouter: "" },
    );
    expect(input.modelRouter).toBeUndefined();
    expect(input.model).toBeUndefined();
  });

  describe.each(["new", "existing"])("model selection for %s tasks", (task) => {
    function setup(profileOver: Partial<ProfileRow>, row = routedModel({ modelId: "opus" })) {
      const records: Record<string, unknown>[] = [];
      const sessions = fakeSessions();
      const db = recordingDb(records, false, undefined, { updates: records });
      const config = { ...createDeps(sessions, db, { profileOver }), ...routerDeps(row) };
      const getModel = mock(config.modelRouters.getModel);
      const listSecrets = mock(config.orgSecret.listSecrets);
      config.modelRouters.getModel = getModel;
      config.orgSecret.listSecrets = listSecrets;
      const create = (overrides: { modelRouter?: string; model?: string }) => task === "new"
        ? createTaskWithSession(config, { ...chat, ...overrides })
        : createSessionForExistingTask(config, { taskId: "t1", role: "primary", profileId: "p1", ...overrides });
      async function expectRejected(overrides: Parameters<typeof create>[0], error: { code: Code; rawMessage?: string }) {
        await expect(create(overrides)).rejects.toMatchObject(error);
        expect(records).toHaveLength(0);
        expect(sessions.createReqs).toHaveLength(0);
      }
      return { create, expectRejected, sessions, getModel, listSecrets };
    }

    test.each([null, "unregistered"])("requires a model when changing to a named router (%#)", async (modelRouter) => {
      const { expectRejected, getModel, listSecrets } = setup({ modelRouter, model: "opus" });
      await expectRejected({ modelRouter: "openrouter" }, {
        code: Code.InvalidArgument,
        rawMessage: "Select a model when you change the model router.",
      });
      expect(getModel).not.toHaveBeenCalled();
      expect(listSecrets).not.toHaveBeenCalled();
    });

    test("an explicit pair only authorizes the requested route", async () => {
      const { create, sessions, getModel } = setup({ modelRouter: "unregistered", model: "opus" });
      await create({ modelRouter: "openrouter", model: "opus" });
      expect(getModel.mock.calls).toEqual([["openrouter", "opus"]]);
      expect(sessions.createReqs[0]).toMatchObject({ modelRouter: "openrouter", model: "opus" });
    });

    test.each([
      { model: "" }, { model: " opus" }, { modelRouter: "openrouter", model: "" },
      { modelRouter: "openrouter", model: "opus " },
    ])("rejects empty or padded models before authorization (%#)", async (overrides) => {
      const { expectRejected, getModel } = setup({ model: "opus" });
      await expectRejected(overrides, { code: Code.InvalidArgument });
      expect(getModel).not.toHaveBeenCalled();
    });

    test("a router without a default requires a model", async () => {
      const router = registry.getModelRouterDefinition("openrouter")!;
      const get = spyOn(registry, "getModelRouterDefinition");
      try {
        get.mockReturnValue({ ...router, defaultModel: "" });
        const { expectRejected, getModel } = setup({ model: null });
        await expectRejected({ modelRouter: "openrouter" }, { code: Code.InvalidArgument });
        expect(getModel).not.toHaveBeenCalled();
      } finally {
        get.mockRestore();
      }
    });

    test.each([
      [{ enabled: false }, Code.PermissionDenied],
      [{ available: false }, Code.FailedPrecondition],
    ])("checks the replacement model before launch (%#)", async (over, code) => {
      const { expectRejected } = setup(
        { modelRouter: "openrouter", model: "a/first" },
        routedModel({ modelId: "opus", ...over }),
      );
      await expectRejected({ model: "opus" }, { code });
    });
  });

  test("a native launch clears profile and integration fields from the request and snapshot", async () => {
    const current = profile({
      envVars: { ...reserved, KEEP: "yes" },
      integrationGrants: [defaultGrant("acme:issues:read")],
    });
    const connector = {
      provider: "acme", protocol: "http", hosts: ["api.acme.test"],
      credential: { source: "none" },
      operations: [{ grants: ["issues:read"], match: { method: "GET", path: "/issues" } }],
      cli: { bins: ["acme"], doc: "CLI usage", dummyEnv: { ...reserved, CLI_KEEP: "yes" } },
    };
    const sessions = fakeSessions();
    const records: Record<string, unknown>[] = [];
    await createTaskWithSession({
      ...createDeps(sessions, recordingDb(records), { profileOver: current }),
      connectors: { list: async () => [{ provider: "acme", config: connector }] },
    }, chat);
    const native = sessions.createReqs[0]!;
    const snapshot = records[0]!.launchPolicy as ReturnType<typeof buildLaunchPolicy>;
    for (const name of Object.keys(reserved)) {
      expect(native.harnessEnv?.[name] === undefined).toBe(true);
      expect(native.integrationEnv?.[name] === undefined).toBe(true);
      expect(snapshot.integrationEnv?.[name] === undefined).toBe(true);
    }
    expect(native.harnessEnv?.CLI_KEEP).toBe("yes");
    expect(snapshot.integrationEnv?.CLI_KEEP).toBe("yes");
    expect(snapshot.integrationEnv).not.toBe(native.integrationEnv);
    const saved = { ...snapshot, integrationEnv: { ...reserved, CLI_KEEP: "yes" } };
    const child = await compileSessionCreateInput(current, deps(), { snapshot: saved });
    expect(child.harnessEnv?.ENGRAM_MODEL_ROUTER_PROTOCOL).toBeUndefined();
    expect(child.integrationPolicyJson).toBe(snapshot.integrationPolicyJson);
    expect(saved.integrationEnv).toEqual({ ...reserved, CLI_KEEP: "yes" });
    expect(snapshot.envVars).toEqual({ KEEP: "yes" });
    expect(current.envVars).toEqual({ ...reserved, KEEP: "yes" });
    expect(connector.cli.dummyEnv).toEqual({ ...reserved, CLI_KEEP: "yes" });
  });

  test("native login keeps ordinary tokens and removes fields from tokens, options and triggers", async () => {
    const catalog = await fakeHarnessCatalog().listHarnesses({});
    const descriptor = catalog.harnesses[0]!.descriptor!;
    descriptor.models[0]!.env.ENGRAM_MODEL_ROUTER_MODEL = "fixture";
    descriptor.effort[0]!.env.ENGRAM_MODEL_ROUTER_PROTOCOL = "fixture";
    const native = await compileSessionCreateInput(profile({ includeUserTokens: true }), {
      ...deps(undefined, undefined, { ENGRAM_MODEL_ROUTER_API_KEY: "fixture", OTHER: "kept" }),
      harnessCatalog: { listHarnesses: async () => catalog },
    }, { extraHarnessEnv: { ENGRAM_MODEL_ROUTER_ID: "fixture" } });
    expect(native.harnessEnv?.OTHER).toBe("kept");
    expect(native.harnessEnv?.MAX_THINKING_TOKENS).toBe("32000");
    for (const name of Object.keys(reserved)) expect(native.harnessEnv?.[name] === undefined).toBe(true);
  });

  test.each([true, false])("rejects only active native credential destinations (%#)", async (programmatic) => {
    const catalog = await fakeHarnessCatalog().listHarnesses({});
    const descriptor = catalog.harnesses[0]!.descriptor!;
    const sources = { ...deps(), harnessCatalog: { listHarnesses: async () => catalog } };
    const name = "ENGRAM_MODEL_ROUTER_MODEL";
    descriptor.auth = { userEnv: name, orgEnv: name };
    await expect(compileSessionCreateInput(profile(), sources, { programmatic })).rejects.toMatchObject(conflict);
    descriptor.auth = programmatic ? { userEnv: name, orgEnv: ORG_ENV } : { userEnv: USER_ENV, orgEnv: name };
    const native = await compileSessionCreateInput(profile(), sources, { programmatic });
    expect(native.harnessEnv?.[name]).toBeUndefined();
  });

  test("a restricted launch ignores a conflicting secret that a native profile would deliver", async () => {
    const current = profile({
      secrets: [{ ref: "other", envVar: "ENGRAM_MODEL_ROUTER_ID", mode: "literal", allowHosts: [], allowHostPatterns: [] }],
    });
    await expect(compileSessionCreateInput(current, deps())).rejects.toMatchObject(conflict);
    const restricted = await compileSessionCreateInput(
      effectiveSessionProfile(current, { dropProfileSecretsAndEnv: true }),
      deps(),
    );
    expect(restricted.integrationPolicyJson).toBeUndefined();
  });

  test("a routed launch ignores saved tokens and trigger fields and keeps independent grants", async () => {
    const sessions = fakeSessions();
    const current = profile({
      harness: "codex", modelRouter: "openrouter", model: "a/model", includeUserTokens: true,
      integrationGrants: [defaultGrant("openrouter:chat:write")],
      network: { default: "deny", allowHosts: ["example.test"], allowHostPatterns: ["*.example.test"] },
      secrets: [
        { ref: "other", envVar: "OTHER", mode: "literal", allowHosts: [], allowHostPatterns: [] },
        { ref: "openrouter.api_key", envVar: "CHAT", mode: "broker", allowHosts: ["eu.openrouter.ai"], allowHostPatterns: [] },
      ],
    });
    await createTaskWithSession({
      ...createDeps(sessions, recordingDb([]), { profileOver: current }),
      ...routerDeps(),
      secrets: { get: async () => null, getAll: async () => reserved },
    }, { ...chat, extraHarnessEnv: reserved });
    const sent = sessions.createReqs[0]!;
    expect(sent.harnessEnv?.ENGRAM_MODEL_ROUTER_BASE_URL).toBe("https://eu.openrouter.ai/api/v1");
    expect(sent.harnessEnv?.ENGRAM_MODEL_ROUTER_ID).toBe("openrouter");
    expect(sent.harnessEnv?.ENGRAM_MODEL_ROUTER_MODEL).toBe("a/model");
    expect(sent.harnessEnv?.ENGRAM_MODEL_ROUTER_PROTOCOL).toBe("openai_responses");
    expect(sent.harnessEnv?.ENGRAM_MODEL_ROUTER_PRICING).toBeUndefined();
    expect(sent.harnessEnv?.ENGRAM_MODEL_ROUTER_API_KEY === undefined).toBe(true);
    expect(sent.integrationGrants).toEqual(current.integrationGrants);
    const policy = JSON.parse(sent.integrationPolicyJson!);
    expect(policy.network.allow_hosts).toEqual(["example.test", "eu.openrouter.ai"]);
    expect(policy.network.allow_host_patterns).toEqual(["*.example.test"]);
    expect(policy.injects).toContainEqual(expect.objectContaining({ secret_ref: "openrouter.api_key" }));
    expect(policy.secrets).toEqual([
      { secret_ref: "other", env_var: "OTHER", mode: "literal", allow_hosts: [], allow_host_patterns: [] },
      { secret_ref: "openrouter.api_key", env_var: "CHAT", mode: "broker", allow_hosts: ["eu.openrouter.ai"], allow_host_patterns: [] },
      { secret_ref: "openrouter.api_key", env_var: "ENGRAM_MODEL_ROUTER_API_KEY", mode: "broker", allow_hosts: ["eu.openrouter.ai"], allow_host_patterns: [] },
    ]);
    const snapshot = buildLaunchPolicy(current, sent);
    snapshot.integrationPolicyJson = JSON.stringify(policy, null, 2);
    current.secrets.push({
      ref: "other", envVar: "ENGRAM_MODEL_ROUTER_API_KEY", mode: "literal", allowHosts: [], allowHostPatterns: [],
    });
    const child = await compileSessionCreateInput(current, { ...deps(), ...routerDeps() }, { snapshot });
    expect(child.integrationPolicyJson).toBe(snapshot.integrationPolicyJson);
  });

  test("a human child with no saved policy or native egress gets no organization access", async () => {
    const current = profile();
    const snapshot = buildLaunchPolicy(current, await compileSessionCreateInput(current, deps()));
    Reflect.deleteProperty(snapshot, "integrationPolicyJson");
    const child = await compileSessionCreateInput(current, deps(), { snapshot });
    expect(child.integrationPolicyJson).toBeUndefined();
    expect(child.harnessEnv?.[ORG_ENV] === undefined).toBe(true);
    expect(child.harnessEnv?.[USER_ENV] !== undefined).toBe(true);
  });

  test("a child rebuilds an absent policy but preserves an explicit empty policy", async () => {
    const current = profile();
    const options = { programmatic: true };
    const parent = await compileSessionCreateInput(current, deps(), options);
    const snapshot = buildLaunchPolicy(current, parent);
    snapshot.integrationPolicyJson = "";
    const empty = await compileSessionCreateInput(current, deps(), { ...options, snapshot });
    expect(empty.integrationPolicyJson).toBe("");
    Reflect.deleteProperty(snapshot, "integrationPolicyJson");
    const legacy = await compileSessionCreateInput(current, deps(), { ...options, snapshot });
    expect(legacy.integrationPolicyJson).toBe(JSON.stringify({
      network: { default: "deny", allow_hosts: [], allow_host_patterns: [] },
      injects: [],
      observes: [],
      secrets: [{ secret_ref: ORG_ENV, env_var: ORG_ENV, mode: "literal", allow_hosts: [], allow_host_patterns: [] }],
    }));
  });

  test("app addresses expand in ordinary settings and leave the route and MCP JSON intact", async () => {
    const sessions = fakeSessions();
    const modelId = "a/${WEB_INGRESS_HOST}";
    const pricing = { prompt: "0.01", completion: "${WEB_INGRESS_URL}" };
    const connector = {
      provider: "acme", protocol: "http", hosts: ["api.acme.test"],
      credential: { source: "none" },
      operations: [{ grants: ["issues:read"], match: { mcpTool: "read_${WEB_INGRESS_HOST}" } }],
      mcp: { transport: "http", endpoint: "/mcp" },
    };
    await createTaskWithSession({
      ...createDeps(sessions, recordingDb([]), {
        profileOver: {
          modelRouter: "openrouter", model: modelId,
          integrationGrants: [defaultGrant("acme:issues:read")],
          apps: [{ name: "web", port: 3000 }],
          envVars: { CORS_ALLOWED_ORIGINS: "${WEB_INGRESS_URL}", ENGRAM_MODEL_ROUTER_INGRESS_URL: "${WEB_INGRESS_URL}" },
        },
        sessionApps: fakeSessionApps(),
        previewBaseDomain: "preview.example.com",
      }),
      ...routerDeps(routedModel({ modelId, upstream: { pricing } })),
      connectors: { list: async () => [{ provider: "acme", config: connector }] },
    }, { ...chat, extraHarnessEnv: { ENGRAM_MODEL_ROUTER_PRICING: "override" } });
    const env = sessions.createReqs[0]!.harnessEnv!;
    expect(env.ENGRAM_MODEL_ROUTER_MODEL).toBe(modelId);
    expect(env.ENGRAM_MODEL_ROUTER_PROTOCOL).toBe("anthropic_messages");
    expect(env.ENGRAM_MODEL_ROUTER_PRICING).toBe(JSON.stringify(pricing));
    expect(env.ENGRAM_MCP_SERVERS).toContain("read_${WEB_INGRESS_HOST}");
    expect(env.WEB_INGRESS_URL).toBe("https://web-tidy-swift-otters.preview.example.com");
    expect(env.CORS_ALLOWED_ORIGINS).toBe(env.WEB_INGRESS_URL);
    expect(env.ENGRAM_MODEL_ROUTER_INGRESS_URL).toBe(env.WEB_INGRESS_URL);
  });

  test.each(["literal", "broker"] as const)("rejects %s secrets with a reserved destination before create", async (mode) => {
    for (const envVar of Object.keys(reserved)) {
      const sessions = fakeSessions();
      const launch = createTaskWithSession({
        ...createDeps(sessions, recordingDb([]), {
          profileOver: {
            modelRouter: "openrouter", model: "a/model",
            secrets: [{ ref: "openrouter.api_key", envVar, mode, allowHosts: ["eu.openrouter.ai"], allowHostPatterns: [] }],
          },
        }),
        ...routerDeps(),
      }, chat);
      await expect(launch).rejects.toMatchObject(conflict);
      expect(sessions.createReqs).toHaveLength(0);
    }
  });

  describe("session route bindings", () => {
    const router = registry.getModelRouterDefinition("openrouter")!;
    const native = {
      version: 1, operation: "session", kind: "native", harness: "claude",
      policyRevision: "session:v1:human", modelId: "opus",
    } satisfies SessionRouteBinding;
    const routed = {
      version: 1, operation: "session", kind: "routed", harness: "codex",
      policyRevision: "session:v1:programmatic", routerId: "openrouter", modelId: "a/Mixed:2",
      protocol: "openai_responses", apiOperation: "responses", adapterVersion: "1",
      configurationRevision: "openrouter:v1:eu.openrouter.ai",
    } satisfies SessionRouteBinding;
    const current = profile({ harness: "codex", modelRouter: "openrouter", model: "a/Mixed:2" });
    const mismatch = {
      code: Code.FailedPrecondition,
      rawMessage: "The saved session route is no longer available.",
    };

    function sources(over: Partial<RouterModelRow> = {}) {
      return { ...deps(), ...routerDeps(routedModel({ modelId: "a/Mixed:2", ...over })) };
    }

    describe("compileWorkerChild", () => {
      const subject = { kind: OauthSubjectKind.USER, id: "member" };
      const broker = {
        secret_ref: "openrouter.api_key",
        env_var: "ENGRAM_MODEL_ROUTER_API_KEY",
        mode: "broker",
        allow_hosts: ["eu.openrouter.ai"],
        allow_host_patterns: [],
      };

      async function worker(
        route: SessionRouteBinding,
        audience: WorkerLaunch["audience"],
        {
          principal = subject.id,
          effort = null,
          envVars = {},
          secrets = [],
        }: {
          principal?: string | null;
          effort?: string | null;
          envVars?: Record<string, string>;
          secrets?: WorkerLaunch["policy"]["secrets"];
        } = {},
      ) {
        const authority: WorkerAuthority = {
          taskId: "task",
          sessionId: "worker",
          profileId: "limited",
          route,
          integrationPrincipalId: principal,
          capabilities: ["catalog:read", "catalog:write"],
          integrationGrants: [defaultGrant("catalog:read"), defaultGrant("catalog:write")],
          integrationConnections: [
            {
              id: "default-catalog",
              provider: "catalog",
              alias: "catalog",
              displayName: "Catalog",
              config: { saved: true },
              mcpPowers: ["read"],
            },
          ],
          integrationSnapshotHash: "",
        };
        authority.integrationSnapshotHash = integrationSnapshotHash(authority);
        const launch: WorkerLaunch = {
          version: 1,
          audience,
          execution: "unattended",
          imageUri: "image:saved",
          effort,
          includeUserTokens: true,
          profileNetwork: restrictedNetwork,
          envVars,
          skills: ["browser"],
          integrationEnv: { CATALOG: "saved" },
          surfacedCapabilities: ["catalog:read"],
          mcpServers: [
            {
              name: "catalog",
              transport: "stdio",
              command: "catalog",
              args: [],
              env: {},
              allowedTools: ["read"],
              writeTools: [],
            },
          ],
          policy: {
            injects: [],
            observes: [],
            secrets,
            tunnels: [],
            guest_services: [],
            network: {
              default: "deny",
              allow_hosts: ["worker.example.test"],
              allow_host_patterns: [],
            },
          },
        };
        const decoded = await decodeWorkerLaunch(authority, {
          ...launch,
          digest: workerLaunchDigest(authority, launch),
        });
        function freeze(value: unknown) {
          if (value && typeof value === "object") {
            Object.freeze(value);
            Object.values(value).forEach(freeze);
          }
        }
        freeze(decoded);
        return decoded;
      }

      function childDeps(over: Partial<RouterModelRow> = {}) {
        const toolRegistry = createToolRegistry();
        for (const name of ["ask_user_question", "exit_plan_mode", "read", "write"]) {
          toolRegistry.register({
            name,
            description: name,
            input: z.object({}),
            output: z.object({}),
            handling: "handled",
            execution: "sync",
            handler: async () => ({}),
            capability: ["read", "write"].includes(name) ? `catalog:${name}` : undefined,
          });
        }
        return {
          ...sources(over),
          toolRegistry,
          oauthSubject: subject,
          resolveUserToken: mock(async () => "current"),
          resolveAllUserTokens: mock(async () => ({ EXTRA: "current" })),
          hasOAuthCredential: mock(async () => true),
          listUserConnectorCredentials: mock(async () => []),
        };
      }

      test("the caller's route, owner and effective permissions select a new child", async () => {
        const saved = await worker(native, "human");
        const config = childDeps();
        const images = spyOn(config.images, "listEnabledImages");
        const owner = { name: "Member", email: "member@example.test" };
        const { input, route, launch } = await compileWorkerChild(saved, config, { owner });
        expect(images).not.toHaveBeenCalled();
        expect(route).toEqual(native);
        expect(launch).toEqual(saved.launch);
        expect(input).toMatchObject({
          imageUri: "image:saved",
          harness: "claude",
          model: "opus",
          mode: "agent",
          selectedSkills: ["browser"],
          capabilities: ["catalog:read", "catalog:write"],
          surfacedCapabilities: ["catalog:read"],
          integrationEnv: { CATALOG: "saved" },
          integrationGrants: saved.authority.integrationGrants,
          integrationConnections: saved.authority.integrationConnections,
          harnessEnv: {
            ENGRAM_USER_EMAIL: owner.email,
            ENGRAM_USER_NAME: owner.name,
            CATALOG: "saved",
            ENGRAM_BROWSER_VIEW_ENABLED: "1",
            [USER_ENV]: "current",
            EXTRA: "current",
            ANTHROPIC_MODEL: "claude-opus-4-8",
          },
        });
        for (const key of [
          "route",
          "launch",
          "authority",
          "prompt",
          "requestedSessionId",
          "harnessMode",
          "effort",
        ])
          expect(input).not.toHaveProperty(key);
        expect(input.harnessEnv).not.toHaveProperty("MAX_THINKING_TOKENS");
        expect(JSON.parse(input.harnessEnv!.ENGRAM_TOOLS)).toEqual([
          expect.objectContaining({ name: "read" }),
        ]);
        expect(JSON.parse(input.harnessEnv!.ENGRAM_MCP_SERVERS)).toEqual(saved.launch.mcpServers);
        expect(JSON.parse(input.integrationPolicyJson!)).toMatchObject({
          secrets: [],
          network: { allow_hosts: ["worker.example.test", "api.anthropic.com"] },
        });
        const high = await compileWorkerChild(saved, config, { effort: "high" });
        expect(high.launch.effort).toBe("high");
        expect(high.input.harnessEnv?.MAX_THINKING_TOKENS).toBe("32000");
        expect(high.input.harnessEnv).not.toHaveProperty("ENGRAM_USER_EMAIL");
        expect(saved.launch.effort).toBeNull();
      });

      test("a saved environment cannot publish hidden tools", async () => {
        const saved = await worker(native, "human", {
          envVars: { MODE: "build", ENGRAM_TOOLS: '[{"name":"write"}]' },
        });
        const config = childDeps();
        const { input } = await compileWorkerChild(saved, config, {});
        expect(input.harnessEnv?.MODE).toBe("build");
        expect(JSON.parse(input.harnessEnv!.ENGRAM_TOOLS)).toEqual([
          expect.objectContaining({ name: "read" }),
        ]);
        config.toolRegistry = createToolRegistry();
        const empty = await compileWorkerChild(saved, config, {});
        expect(empty.input.harnessEnv).not.toHaveProperty("ENGRAM_TOOLS");
      });

      test.each(["member", null])(
        "a programmatic worker uses only organization login (%#)",
        async (principal) => {
          const route = { ...native, policyRevision: "session:v1:programmatic" };
          const owner = { name: "Member", email: "member@example.test" };
          const saved = await worker(route, "programmatic", {
            principal,
            envVars: { ENGRAM_USER_NAME: "Old", ENGRAM_USER_EMAIL: "old@example.test" },
          });
          const config = childDeps();
          const { input, launch } = await compileWorkerChild(saved, config, { owner });
          expect(input.harnessEnv).not.toHaveProperty("ENGRAM_USER_NAME");
          expect(input.harnessEnv).not.toHaveProperty("ENGRAM_USER_EMAIL");
          expect(launch.policy.secrets).toEqual([]);
          expect(JSON.parse(input.integrationPolicyJson!).secrets).toEqual([
            {
              secret_ref: ORG_ENV,
              env_var: ORG_ENV,
              mode: "literal",
              allow_hosts: [],
              allow_host_patterns: [],
            },
          ]);
          expect(input.harnessEnv).not.toHaveProperty(USER_ENV);
          expect(input.harnessEnv).not.toHaveProperty("EXTRA");
          expect(config.resolveUserToken).not.toHaveBeenCalled();
          expect(config.resolveAllUserTokens).not.toHaveBeenCalled();
          expect(config.listUserConnectorCredentials).not.toHaveBeenCalled();
        },
      );

      const workerFields = [
        "ENGRAM_USER_NAME",
        "ENGRAM_USER_EMAIL",
        "ENGRAM_TOOLS",
        "ENGRAM_MCP_SERVERS",
        "ENGRAM_APPEND_SYSTEM_PROMPT",
        "ENGRAM_BROWSER_VIEW_ENABLED",
      ];

      test("other saved tokens cannot enter the worker's configuration", async () => {
        const saved = await worker(native, "human");
        const config = childDeps();
        const tokens = Object.fromEntries(workerFields.map((name) => [name, "other-token"]));
        config.resolveAllUserTokens.mockResolvedValue({ ...tokens, EXTRA: "allowed" });
        const { input } = await compileWorkerChild(saved, config, {});
        expect(input.harnessEnv?.EXTRA).toBe("allowed");
        expect(input.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).toBe(BASE_SYSTEM_PROMPT);
        expect(JSON.stringify(input.harnessEnv)).not.toContain("other-token");
      });

      test("a saved secret cannot replace a login or a worker field", async () => {
        const config = childDeps();
        for (const env_var of [USER_ENV, ORG_ENV, ...workerFields]) {
          const saved = await worker(native, "human", {
            secrets: [
              {
                secret_ref: "other",
                env_var,
                mode: "literal",
                allow_hosts: [],
                allow_host_patterns: [],
              },
            ],
          });
          await expect(compileWorkerChild(saved, config, {})).rejects.toMatchObject(mismatch);
        }
        expect(config.resolveUserToken).not.toHaveBeenCalled();
      });

      async function childCatalog(config: SessionCompileDeps) {
        const catalog = await config.harnessCatalog.listHarnesses({});
        config.harnessCatalog.listHarnesses = async () => catalog;
        return catalog.harnesses;
      }

      test.each(["human", "programmatic"] as const)(
        "an active %s login cannot target a worker field",
        async (audience) => {
          const saved = await worker(
            { ...native, policyRevision: `session:v1:${audience}` },
            audience,
          );
          const config = childDeps();
          const [claude] = await childCatalog(config);
          const auth = claude!.descriptor!.auth!;
          for (const name of workerFields) {
            if (audience === "human") auth.userEnv = name;
            else auth.orgEnv = name;
            await expect(compileWorkerChild(saved, config, {})).rejects.toMatchObject(mismatch);
          }
          expect(config.resolveUserToken).not.toHaveBeenCalled();
          expect(config.resolveAllUserTokens).not.toHaveBeenCalled();
          expect(config.listUserConnectorCredentials).not.toHaveBeenCalled();
        },
      );

      test("a disabled or unused login does not block a worker", async () => {
        const config = childDeps();
        const [claude] = await childCatalog(config);
        const descriptor = claude!.descriptor!;
        descriptor.auth = { userEnv: "ENGRAM_USER_EMAIL", orgEnv: "ENGRAM_TOOLS" };
        descriptor.models[0]!.env.ENGRAM_TOOLS = "";
        const saved = await worker(
          { ...native, policyRevision: "session:v1:programmatic" },
          "programmatic",
        );
        const child = await compileWorkerChild(saved, config, {});
        expect(JSON.parse(child.input.integrationPolicyJson!).secrets).toEqual([]);
        expect(JSON.parse(child.input.harnessEnv!.ENGRAM_TOOLS)).toEqual([
          expect.objectContaining({ name: "read" }),
        ]);

        const remote = await worker({ ...routed, policyRevision: "session:v1:human" }, "human");
        const other = await compileWorkerChild(remote, config, { harness: "claude" });
        expect(JSON.parse(other.input.integrationPolicyJson!).secrets).toEqual([broker]);
        expect(config.resolveUserToken).not.toHaveBeenCalled();
        expect(config.resolveAllUserTokens).not.toHaveBeenCalled();

        descriptor.auth.userEnv = "ENGRAM_CUSTOM_TOKEN";
        const human = await compileWorkerChild(await worker(native, "human"), config, {});
        expect(human.input.harnessEnv?.ENGRAM_CUSTOM_TOKEN).toBe("current");
      });

      test("a second worker keeps the same routed model across compatible harnesses", async () => {
        const saved = await worker(routed, "programmatic", { principal: null });
        const config = childDeps({ userEnabled: false });
        const first = await compileWorkerChild(saved, config, {
          harness: "claude",
          effort: "high",
        });
        expect(first.route).toEqual({
          ...routed,
          harness: "claude",
          protocol: "anthropic_messages",
          apiOperation: "messages",
        });
        expect(first.input.harnessEnv).toMatchObject({
          ENGRAM_MODEL_ROUTER_PROTOCOL: "anthropic_messages",
          MAX_THINKING_TOKENS: "32000",
          ENGRAM_MODEL_ROUTER_BASE_URL: "https://eu.openrouter.ai/api",
        });
        expect(first.launch.policy.secrets).toEqual([]);
        first.launch.mcpServers.length = 0;
        first.launch.policy.network.allow_hosts.push("other.example.test");
        first.input.integrationConnections![0].config.saved = false;
        const second = await compileWorkerChild(saved, config, {});
        expect(second.route).toEqual(routed);
        expect(second.launch).toEqual(saved.launch);
        expect(second.input.integrationConnections![0].config.saved).toBe(true);
        expect(second.input.harnessEnv).toMatchObject({
          ENGRAM_MODEL_ROUTER_MODEL: "a/Mixed:2",
          ENGRAM_MODEL_ROUTER_PROTOCOL: "openai_responses",
          ENGRAM_MODEL_ROUTER_BASE_URL: "https://eu.openrouter.ai/api/v1",
        });
        expect(second.input).not.toHaveProperty("oauthCredential");
        expect(second.input).not.toHaveProperty("effort");
        for (const child of [first, second]) {
          expect(JSON.parse(child.input.integrationPolicyJson!)).toMatchObject({
            secrets: [broker],
            network: { allow_hosts: ["worker.example.test", "eu.openrouter.ai"] },
          });
        }
        expect(config.hasOAuthCredential).not.toHaveBeenCalled();
        expect(config.resolveAllUserTokens).not.toHaveBeenCalled();
      });

      test("a fresh override rechecks current policy", async () => {
        const saved = await worker({ ...routed, policyRevision: "session:v1:human" }, "human");
        const config = childDeps({ modelId: "opus" });
        const overrides = { model: "opus" };
        const child = await compileWorkerChild(saved, config, overrides);
        expect(child.route).toEqual({ ...saved.authority.route, modelId: "opus" });
        expect(child.input).toMatchObject({ modelRouter: "openrouter", model: "opus" });
        expect(child.input.harnessEnv?.ENGRAM_MODEL_ROUTER_MODEL).toBe("opus");
        expect(config.hasOAuthCredential).not.toHaveBeenCalled();
        config.modelRouters.getModel = async () =>
          routedModel({ modelId: "opus", userEnabled: false });
        await expect(compileWorkerChild(saved, config, overrides)).rejects.toMatchObject({
          code: Code.PermissionDenied,
        });
        config.modelRouters.getModel = async () => null;
        await expect(compileWorkerChild(saved, config, overrides)).rejects.toMatchObject({
          code: Code.FailedPrecondition,
        });
        expect(config.hasOAuthCredential).not.toHaveBeenCalled();
      });

      test("a saved selection checks the current key and refuses a changed host", async () => {
        const saved = await worker(routed, "programmatic");
        const config = childDeps();
        const initial = await compileWorkerChild(saved, config, {});
        config.orgSecret.listSecrets = async () => ({ secrets: [] });
        await expect(compileWorkerChild(saved, config, {})).rejects.toMatchObject({
          code: Code.FailedPrecondition,
        });
        config.orgSecret.listSecrets = async () => ({
          secrets: [{ name: "openrouter.api_key", updatedAt: "new" }],
        });
        expect(await compileWorkerChild(saved, config, {})).toEqual(initial);
        config.connections = fakeConnections();
        await expect(
          compileWorkerChild(saved, config, { model: routed.modelId }),
        ).rejects.toMatchObject(mismatch);
        const fresh = await compileWorkerChild(saved, config, { harness: "claude" });
        expect(fresh.route).toEqual({
          ...routed,
          harness: "claude",
          protocol: "anthropic_messages",
          apiOperation: "messages",
          configurationRevision: "openrouter:v1:openrouter.ai",
        });
        expect(JSON.parse(fresh.input.integrationPolicyJson!)).toMatchObject({
          secrets: [{ ...broker, allow_hosts: ["openrouter.ai"] }],
          network: { allow_hosts: ["worker.example.test", "openrouter.ai"] },
        });
        const other = await worker(
          {
            ...routed,
            harness: "claude",
            protocol: "anthropic_messages",
            apiOperation: "messages",
          },
          "programmatic",
        );
        await expect(compileWorkerChild(other, config, { effort: "high" })).rejects.toMatchObject(
          mismatch,
        );
      });

      test("an incompatible harness or effort cannot fall back to a default", async () => {
        const saved = await worker(routed, "programmatic");
        const config = childDeps({ supportedParameters: ["tools"] });
        await expect(
          compileWorkerChild(saved, config, { harness: "claude", effort: "high" }),
        ).rejects.toMatchObject({ code: Code.InvalidArgument });
        config.harnessCatalog = fakeHarnessCatalog();
        await expect(
          compileWorkerChild(saved, config, { harness: "claude" }),
        ).rejects.toMatchObject({ code: Code.FailedPrecondition });
        const removed = await worker(native, "human", { effort: "low" });
        await expect(compileWorkerChild(removed, config, {})).rejects.toMatchObject(mismatch);
        expect(config.resolveUserToken).not.toHaveBeenCalled();
      });

      test("a different native harness requires an explicit model even for a shared alias", async () => {
        const saved = await worker(native, "human");
        const config = childDeps();
        const [, codex] = await childCatalog(config);
        codex!.descriptor!.models.push({ id: "opus", default: true, env: {} });
        await expect(compileWorkerChild(saved, config, { harness: "codex" })).rejects.toMatchObject(
          mismatch,
        );
        expect(config.hasOAuthCredential).not.toHaveBeenCalled();
        expect(config.resolveAllUserTokens).not.toHaveBeenCalled();

        const child = await compileWorkerChild(saved, config, { harness: "codex", model: "opus" });
        expect(child.route).toEqual({ ...native, harness: "codex" });
        expect(child.input.oauthCredential).toEqual({ subject, provider: "openai-codex" });
        expect(JSON.parse(child.input.integrationPolicyJson!).network.allow_hosts).toEqual([
          "worker.example.test",
          "api.openai.com",
        ]);
        expect(config.resolveUserToken).not.toHaveBeenCalled();
      });

      test("a null native model stays null even on a harness change", async () => {
        const saved = await worker({ ...native, harness: "codex", modelId: null }, "human");
        const config = childDeps();
        const child = await compileWorkerChild(saved, config, {});
        expect(child.input).not.toHaveProperty("model");
        expect(child.input.oauthCredential).toEqual({ subject, provider: "openai-codex" });
        expect(child.input.oauthCredential!.subject).not.toBe(config.oauthSubject);
        await expect(
          compileWorkerChild(saved, config, { harness: "claude" }),
        ).rejects.toMatchObject(mismatch);
        const changed = await worker({ ...native, modelId: null }, "human");
        await expect(compileWorkerChild(changed, config, {})).rejects.toMatchObject(mismatch);
        expect(config.resolveUserToken).not.toHaveBeenCalled();
      });

      test("a different subject or a mixed launch fails before credential lookup", async () => {
        const saved = await worker(native, "human");
        const config = childDeps();
        const list = spyOn(config.orgSecret, "listSecrets");
        for (const oauthSubject of [
          undefined,
          { ...subject, id: "other" },
          { ...subject, kind: OauthSubjectKind.USER_CONNECTOR },
        ]) {
          await expect(compileWorkerChild(saved, { ...config, oauthSubject }, {})).rejects.toThrow(
            "Saved worker integrations are unavailable",
          );
        }
        const human = await worker({ ...routed, policyRevision: "session:v1:human" }, "human");
        await expect(
          compileWorkerChild(human, { ...config, oauthSubject: undefined }, {}),
        ).rejects.toThrow("Saved worker integrations are unavailable");
        const snapshot = buildLaunchPolicy(current, { imageUri: "image:legacy", mode: "agent" });
        for (const extra of [{ snapshot }, { modelRouter: "openrouter" }, { prompt: "start" }]) {
          await expect(
            compileWorkerChild(saved, config, { model: "opus", ...extra }),
          ).rejects.toMatchObject(mismatch);
        }
        config.connections.getMany = async () => [];
        await expect(compileWorkerChild(saved, config, {})).rejects.toThrow(
          "Saved worker integrations are unavailable",
        );
        expect(list).not.toHaveBeenCalled();
        expect(config.resolveUserToken).not.toHaveBeenCalled();
        expect(config.resolveAllUserTokens).not.toHaveBeenCalled();
      });

      test("legacy snapshots keep the complete broker grant or the explicit empty string", async () => {
        const config = sources();
        const snapshot = buildLaunchPolicy(current, { imageUri: "image:legacy", mode: "agent" });
        for (const policy of [
          "",
          JSON.stringify({
            network: {
              default: "deny",
              allow_hosts: ["eu.openrouter.ai"],
              allow_host_patterns: [],
            },
            secrets: [broker],
            injects: [],
            observes: [],
          }),
        ]) {
          snapshot.integrationPolicyJson = policy;
          const child = await compileSessionCreateInput(current, config, {
            programmatic: true,
            snapshot,
          });
          expect(child.integrationPolicyJson).toBe(policy);
        }
      });
    });

    test("native selection uses the named model, default, first model or no model", async () => {
      const models = [{ id: "sonnet", default: false }, { id: "opus", default: true }];
      const request = { harness: "claude", protocols: [], human: true, nativeModels: models };
      const first = { binding: { ...native, modelId: "sonnet" }, route: null };
      expect(await resolveSessionRoute(request, deps())).toStrictEqual({ binding: native, route: null });
      expect(await resolveSessionRoute({ ...request, modelId: "sonnet" }, deps())).toStrictEqual(first);
      expect(await resolveSessionRoute({ ...request, nativeModels: models.slice(0, 1) }, deps()))
        .toStrictEqual(first);
      expect(await resolveSessionRoute({ ...request, harness: "codex", nativeModels: [] }, deps()))
        .toStrictEqual({ binding: { ...native, harness: "codex", modelId: null }, route: null });
    });

    test("the binding identifies the authorized host and protocol for each harness", async () => {
      const request = {
        routerId: "openrouter", modelId: "a/Mixed:2", nativeModels: [], human: false,
      };
      const codex = await resolveSessionRoute({
        ...request, harness: "codex", protocols: ["openai_responses"],
      }, sources());
      expect(codex.binding).toStrictEqual(routed);
      const claude = await resolveSessionRoute({
        ...request, harness: "claude", protocols: ["openai_responses", "anthropic_messages"], human: true,
      }, sources());
      expect(claude.binding).toStrictEqual({
        ...routed, harness: "claude", protocol: "anthropic_messages", apiOperation: "messages",
        policyRevision: "session:v1:human",
      });
    });

    test("a rotated key keeps the route and each launch checks the current settings once", async () => {
      const config = sources({ userEnabled: false });
      const host = spyOn(config.connections, "getDefault");
      const model = spyOn(config.modelRouters, "getModel");
      const list = spyOn(config.orgSecret, "listSecrets");
      const token = spyOn(config, "resolveUserToken");
      const options = { programmatic: true };
      const fresh = await compileSessionCreateInput(current, config, options);
      const rotated = { name: "openrouter.api_key", updatedAt: "2026-02-01T00:00:00Z" };
      list.mockResolvedValue({ secrets: [rotated] });
      const rechecked = await compileSessionCreateInput(current, config, { ...options, expectedRoute: routed });
      expect(rechecked).toStrictEqual(fresh);
      expect(rechecked).not.toHaveProperty("expectedRoute");
      expect(rechecked).not.toHaveProperty("binding");
      expect(host.mock.calls).toEqual([["openrouter"], ["openrouter"]]);
      expect(model.mock.calls).toEqual([["openrouter", "a/Mixed:2"], ["openrouter", "a/Mixed:2"]]);
      expect(list).toHaveBeenCalledTimes(2);
      expect(token).not.toHaveBeenCalled();
    });

    test.each([
      { configurationRevision: "openrouter:v1:openrouter.ai" },
      { protocol: "anthropic_messages" },
      { apiOperation: "messages" },
      { adapterVersion: "2" },
      { policyRevision: "session:v2:programmatic" },
      { policyRevision: "session:v1:human" },
      { harness: "claude" },
      { routerId: "other" },
      { modelId: "a/mixed:2" },
    ] as const)("rejects a changed route before it runs the adapter (%#)", async (change) => {
      const compiler = spyOn(router, "compileSession");
      try {
        await expect(compileSessionCreateInput(current, sources(), {
          programmatic: true, expectedRoute: { ...routed, ...change },
        })).rejects.toMatchObject(mismatch);
        expect(compiler).not.toHaveBeenCalled();
      } finally {
        compiler.mockRestore();
      }
    });

    test("an added protocol cannot redirect a saved selection", async () => {
      const config = sources();
      const { harnesses } = await config.harnessCatalog.listHarnesses({});
      const descriptor = harnesses.find((h) => h.name === "codex")!.descriptor!;
      descriptor.routerProtocols = ["openai_responses", "anthropic_messages"];
      config.harnessCatalog.listHarnesses = async () => ({ harnesses });
      const options = { expectedRoute: routed, programmatic: true };
      await expect(compileSessionCreateInput(current, config, options)).rejects.toMatchObject(mismatch);
      descriptor.routerProtocols = [];
      await expect(compileSessionCreateInput(current, config, options)).rejects.toMatchObject({
        code: Code.FailedPrecondition, rawMessage: expect.stringContaining("no protocol adapter"),
      });
    });

    test("a binding requires valid catalog identifiers", async () => {
      const request = { harness: "codex", protocols: ["openai_responses"], human: true };
      await expect(resolveSessionRoute({
        ...request, nativeModels: [{ id: " padded", default: true }],
      }, deps())).rejects.toMatchObject({ code: Code.InvalidArgument });
      const revision = spyOn(router.catalog, "configurationRevision");
      try {
        revision.mockReturnValue("padded ");
        await expect(compileSessionCreateInput(current, sources())).rejects.toMatchObject({
          code: Code.FailedPrecondition,
        });
      } finally {
        revision.mockRestore();
      }
    });

    test("a saved native route with no model keeps the request model and router unset", async () => {
      const config = deps();
      const catalog = await config.harnessCatalog.listHarnesses({});
      catalog.harnesses[0]!.descriptor!.models = [];
      config.harnessCatalog.listHarnesses = async () => catalog;
      const result = await compileSessionCreateInput(profile(), config, {
        expectedRoute: { ...native, modelId: null },
      });
      expect(Object.hasOwn(result, "model")).toBe(false);
      expect(result.modelRouter).toBeUndefined();
    });

    test("a native default must still match before the compiler reads a token", async () => {
      const config = deps();
      const token = spyOn(config, "resolveUserToken");
      for (const modelId of [null, "sonnet"]) {
        await expect(compileSessionCreateInput(profile(), config, {
          expectedRoute: { ...native, modelId },
        })).rejects.toMatchObject(mismatch);
      }
      await expect(compileSessionCreateInput(profile(), config, {
        expectedRoute: native, model: "unknown",
      })).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect(token).not.toHaveBeenCalled();
      const result = await compileSessionCreateInput(profile(), config, { expectedRoute: native });
      expect(result.model).toBe("opus");
      expect(result.harnessEnv?.[USER_ENV]).toBe("tok");
      expect(token).toHaveBeenCalledTimes(1);
    });

    test("the same model name cannot switch providers", async () => {
      const config = sources({ modelId: "opus" });
      const alias = profile({ model: "opus", modelRouter: "openrouter" });
      const expectedRoute = {
        ...routed, harness: "claude", modelId: "opus", policyRevision: "session:v1:human",
        protocol: "anthropic_messages", apiOperation: "messages",
      } satisfies SessionRouteBinding;
      await expect(compileSessionCreateInput(alias, config, { expectedRoute: native }))
        .rejects.toMatchObject(mismatch);
      await expect(compileSessionCreateInput(profile(), config, { expectedRoute }))
        .rejects.toMatchObject(mismatch);
    });

    test("rejects a saved route with a legacy launch policy before any lookup", async () => {
      const config = sources();
      const input = await compileSessionCreateInput(current, config, { programmatic: true });
      const snapshot = buildLaunchPolicy(current, input);
      const images = spyOn(config.images, "listEnabledImages");
      const harnesses = spyOn(config.harnessCatalog, "listHarnesses");
      await expect(compileSessionCreateInput(current, config, {
        programmatic: true, expectedRoute: routed, snapshot,
      })).rejects.toMatchObject(mismatch);
      expect(images).not.toHaveBeenCalled();
      expect(harnesses).not.toHaveBeenCalled();
    });

    test("a saved route cannot bypass live authorization or hide a lookup error", async () => {
      const options = { expectedRoute: routed, programmatic: true };
      await expect(compileSessionCreateInput(current, sources({ enabled: false }), options))
        .rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(compileSessionCreateInput(current, sources({ userEnabled: false }), {
        expectedRoute: { ...routed, policyRevision: "session:v1:human" },
      })).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(compileSessionCreateInput(current, sources({ available: false }), options))
        .rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: expect.stringContaining("unavailable") });
      const config = sources();
      config.orgSecret.listSecrets = async () => ({ secrets: [] });
      await expect(compileSessionCreateInput(current, config, options))
        .rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: expect.stringContaining("not connected") });
      const failure = new ConnectError("lookup failed", Code.Unavailable);
      config.orgSecret.listSecrets = async () => { throw failure; };
      await expect(compileSessionCreateInput(current, config, options)).rejects.toBe(failure);
    });

    test("a newly registered router needs permission before host, model or key lookup", async () => {
      const config = sources({ routerId: "fixture" });
      const host = spyOn(config.connections, "getDefault");
      const model = spyOn(config.modelRouters, "getModel");
      const list = spyOn(config.orgSecret, "listSecrets");
      const fixture = { ...current, modelRouter: "fixture" };
      await expect(compileSessionCreateInput(fixture, config)).rejects.toMatchObject({
        code: Code.InvalidArgument, rawMessage: expect.stringContaining("not registered"),
      });
      const get = spyOn(registry, "getModelRouterDefinition");
      try {
        get.mockReturnValue({ ...router, id: "fixture" });
        for (const expectedRoute of [undefined, { ...routed, routerId: "fixture" }]) {
          await expect(compileSessionCreateInput(fixture, config, {
            programmatic: true, expectedRoute,
          })).rejects.toMatchObject({ code: Code.PermissionDenied });
        }
        expect(host).not.toHaveBeenCalled();
        expect(model).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
      } finally {
        get.mockRestore();
      }
    });
  });
});

describe("createTaskWithSession", () => {
  for (const type of ["chat", "spec", "automation_draft"]) {
    test(`rejects a human ${type} launch before any session or task write`, async () => {
      const sessions = fakeSessions();
      const records: Record<string, unknown>[] = [];
      await expect(createTaskWithSession(
        createDeps(sessions, recordingDb(records), { profileOver: { programmaticOnly: true } }),
        { type, ownerUserId: "u", profileId: "p1" },
      )).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(sessions.createReqs).toEqual([]);
      expect(records).toEqual([]);
    });
  }

  test("allows an API-key launch with a programmatic-only profile", async () => {
    const sessions = fakeSessions();
    await createTaskWithSession(
      createDeps(sessions, recordingDb([]), { profileOver: { programmaticOnly: true } }),
      { type: "chat", ownerUserId: "service", ownerIsServiceAccount: true, profileId: "p1" },
    );
    expect(sessions.createReqs).toHaveLength(1);
  });

  test("writes the listener row for the primary session", async () => {
    const records: Record<string, unknown>[] = [];
    await createTaskWithSession(createDeps(fakeSessions(), recordingDb(records)), {
      type: "chat",
      ownerUserId: "user-1",
      profileId: "p1",
    });

    expect(records[2]).toEqual({ sessionId: "sess-1" });
  });

  test("persists task + primary task_session and folds extraHarnessEnv into the session", async () => {
    const records: Record<string, unknown>[] = [];
    const sessions = fakeSessions();

    const out = await createTaskWithSession(createDeps(sessions, recordingDb(records)), {
      type: "slack_thread",
      ownerUserId: "user-1",
      profileId: "p1",
      source: { provider: "slack", team: "T1" },
      extraHarnessEnv: { ENGRAM_APPEND_SYSTEM_PROMPT: "be concise" },
    });

    expect(out.sessionId).toBe("sess-1");
    expect(typeof out.taskId).toBe("string");
    expect(sessions.createReqs[0]!.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).toBe(
      `be concise\n\n${BASE_SYSTEM_PROMPT}`,
    );
    // records[0] = task, records[1] = primary task_session.
    expect(records[0]).toMatchObject({
      type: "slack_thread",
      createdByUserId: "user-1",
      status: "open",
      source: { provider: "slack", team: "T1" },
      // ADR 0063 B2 echo: the RESOLVED selection rides the task row.
      harness: "claude",
      model: "opus",
      effort: "high",
    });
    expect(records[1]).toMatchObject({
      sessionId: "sess-1",
      role: "primary",
      profileId: "p1",
      integrationPrincipalId: "user-1",
    });
    expect(records[2]).toEqual({ sessionId: "sess-1" });
  });

  test("defaults source to {} and title to null", async () => {
    const records: Record<string, unknown>[] = [];
    await createTaskWithSession(createDeps(fakeSessions(), recordingDb(records)), {
      type: "chat",
      ownerUserId: "u",
      profileId: "p1",
    });
    expect(records[0]!.source).toEqual({});
    expect(records[0]!.title).toBeNull();
  });

  test("deferred initial prompt still titles the task but boots the session promptlessly", async () => {
    const records: Record<string, unknown>[] = [];
    const sessions = fakeSessions();
    await createTaskWithSession(createDeps(sessions, recordingDb(records)), {
      type: "chat",
      ownerUserId: "u",
      profileId: "p1",
      prompt: "Review the uploaded design",
      deferInitialPrompt: true,
    });
    expect(records[0]!.title).toBe("Review the uploaded design");
    const request = sessions.createReqs[0]!;
    expect(request.prompt).toBeUndefined();
    expect(request.harnessMode).toBeUndefined();
  });

  test("throws NotFound for a missing/archived profile and creates no session", async () => {
    const sessions = fakeSessions();
    await expect(
      createTaskWithSession(createDeps(sessions, recordingDb([]), { active: false }), {
        type: "chat",
        ownerUserId: "u",
        profileId: "p1",
      }),
    ).rejects.toThrow(/not found or archived/);
    expect(sessions.createReqs).toHaveLength(0);
  });

  // A human chat task with no user credential is blocked BEFORE any
  // session is created (the block is in the compile step).
  test("blocks a human chat task when the harness user credential is unset, creating no session", async () => {
    const sessions = fakeSessions();
    const deps: CreateTaskDeps = {
      ...createDeps(sessions, recordingDb([])),
      secrets: { get: async () => null, getAll: async () => ({}) },
    };
    await expect(
      createTaskWithSession(deps, { type: "chat", ownerUserId: "u", profileId: "p1" }),
    ).rejects.toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
    expect(sessions.createReqs).toHaveLength(0);
  });

  test("does not start a session when authorization snapshot persistence fails", async () => {
    const sessions = fakeSessions();
    await expect(
      createTaskWithSession(createDeps(sessions, recordingDb([], true)), {
        type: "chat",
        ownerUserId: "u",
        profileId: "p1",
      }),
    ).rejects.toThrow(/db boom/);
    expect(sessions.createReqs).toHaveLength(0);
    expect(sessions.deletedIds).toEqual([]);
  });

  test("compensates when listener registration fails after boot", async () => {
    const sessions = fakeSessions();
    await expect(
      createTaskWithSession(createDeps(sessions, recordingDb([], false, 3)), {
        type: "chat",
        ownerUserId: "u",
        profileId: "p1",
      }),
    ).rejects.toThrow(/insert boom/);
    expect(sessions.deletedIds).toEqual(["sess-1"]);
  });

  // O8: on an ID mismatch the leaked session is the one the coordinator
  // ACTUALLY created — compensation must delete that one, not the reserved id.
  test("on an ID mismatch, compensation deletes the session the coordinator created", async () => {
    const sessions = fakeSessions();
    sessions.createSession = async (req) => {
      sessions.createReqs.push(req);
      return { sessionId: "sess-OTHER" };
    };
    const deletes: string[] = [];
    await expect(
      createTaskWithSession(createDeps(sessions, recordingDb([], false, undefined, { deletes })), {
        type: "chat",
        ownerUserId: "u",
        profileId: "p1",
      }),
    ).rejects.toThrow(/different reserved session ID/);
    expect(sessions.deletedIds).toEqual(["sess-OTHER"]);
    expect(deletes).toEqual(["task"]);
  });

  // O7: the compensation removes the task row (task_session cascades).
  test("boot-failure compensation removes the task", async () => {
    const sessions = fakeSessions();
    sessions.createSession = async () => {
      throw new Error("boot boom");
    };
    const deletes: string[] = [];
    await expect(
      createTaskWithSession(createDeps(sessions, recordingDb([], false, undefined, { deletes })), {
        type: "slack_thread",
        ownerUserId: "u",
        profileId: "p1",
      }),
    ).rejects.toThrow(/boot boom/);
    expect(sessions.deletedIds).toEqual(["sess-1"]);
    expect(deletes).toEqual(["task"]);
  });

  // O7: a DB failure during compensation must not mask the original error.
  test("a compensation DB failure does not mask the boot error", async () => {
    const sessions = fakeSessions();
    sessions.createSession = async () => {
      throw new Error("boot boom");
    };
    await expect(
      createTaskWithSession(
        createDeps(sessions, recordingDb([], false, undefined, { failOnDelete: true })),
        { type: "chat", ownerUserId: "u", profileId: "p1" },
      ),
    ).rejects.toThrow(/boot boom/);
  });

  // ADR 0118: a profile's declared apps are reserved INSIDE the pre-create
  // transaction — before the session exists — and every app's address is then
  // injected as env. The ordering is the whole point: an address minted after
  // the guest boots can never become an environment variable.
  test("reserves every declared app BEFORE createSession", async () => {
    const order: string[] = [];
    const apps = fakeSessionApps(order);
    const sessions = fakeSessions(order);
    const out = await createTaskWithSession(
      createDeps(sessions, recordingDb([]), {
        profileOver: {
          apps: [
            { name: "web", port: 3000 },
            { name: "api", port: 8080 },
          ],
        },
        sessionApps: apps,
      }),
      { type: "chat", ownerUserId: "user-1", profileId: "p1" },
    );

    expect(order).toEqual(["reserve", "createSession"]);
    expect(apps.calls).toHaveLength(1); // ONE batched call, not one per port
    expect(apps.calls[0]).toEqual({
      sessionId: out.sessionId,
      ownerUserId: "user-1",
      apps: [
        { name: "web", port: 3000 },
        { name: "api", port: 8080 },
      ],
    });
  });

  test("injects both address forms for EVERY app into the session's env", async () => {
    const sessions = fakeSessions();
    await createTaskWithSession(
      createDeps(sessions, recordingDb([]), {
        profileOver: {
          apps: [
            { name: "web", port: 3000 },
            { name: "api", port: 8080 },
          ],
        },
        sessionApps: fakeSessionApps(),
        previewBaseDomain: "preview.example.com",
      }),
      { type: "chat", ownerUserId: "u", profileId: "p1" },
    );

    const env = sessions.createReqs[0]!.harnessEnv;
    expect(env).toMatchObject({
      WEB_INGRESS_HOST: "web-tidy-swift-otters.preview.example.com",
      WEB_INGRESS_URL: "https://web-tidy-swift-otters.preview.example.com",
      API_INGRESS_HOST: "api-tidy-swift-otters.preview.example.com",
      API_INGRESS_URL: "https://api-tidy-swift-otters.preview.example.com",
    });
  });

  test("interpolates a PEER's address into a profile env var", async () => {
    // The case a per-app "my own address" model cannot express: the CORS
    // allowlist lives on the API and wants the FRONTEND's origin.
    const sessions = fakeSessions();
    await createTaskWithSession(
      createDeps(sessions, recordingDb([]), {
        profileOver: {
          apps: [
            { name: "web", port: 3000 },
            { name: "api", port: 8080 },
          ],
          envVars: {
            CORS_ALLOWED_ORIGINS: "${WEB_INGRESS_URL}",
            API_BASE_URL: "${API_INGRESS_URL}",
            LEFT_ALONE: "${HOME}/bin",
          },
        },
        sessionApps: fakeSessionApps(),
        previewBaseDomain: "preview.example.com",
      }),
      { type: "chat", ownerUserId: "u", profileId: "p1" },
    );

    const env = sessions.createReqs[0]!.harnessEnv;
    expect(env?.CORS_ALLOWED_ORIGINS).toBe("https://web-tidy-swift-otters.preview.example.com");
    expect(env?.API_BASE_URL).toBe("https://api-tidy-swift-otters.preview.example.com");
    // An unknown reference is left verbatim, never blanked.
    expect(env?.LEFT_ALONE).toBe("${HOME}/bin");
  });

  test("drops an invalid app declaration and still reserves the rest", async () => {
    // One malformed app must never stop a session booting; profile save-time
    // validation is where a user is told about it.
    const apps = fakeSessionApps();
    await createTaskWithSession(
      createDeps(fakeSessions(), recordingDb([]), {
        profileOver: {
          apps: [
            { name: "bad name", port: 3000 },
            { name: "api", port: 8080 },
          ],
        },
        sessionApps: apps,
      }),
      { type: "chat", ownerUserId: "u", profileId: "p1" },
    );
    expect(apps.calls[0]?.apps).toEqual([{ name: "api", port: 8080 }]);
  });

  test("reserves nothing and injects nothing when the profile declares no apps", async () => {
    const apps = fakeSessionApps();
    const sessions = fakeSessions();
    await createTaskWithSession(
      createDeps(sessions, recordingDb([]), { sessionApps: apps }),
      { type: "chat", ownerUserId: "u", profileId: "p1" },
    );
    expect(apps.calls).toHaveLength(0);
    const env = sessions.createReqs[0]!.harnessEnv;
    expect(Object.keys(env ?? {}).some((k) => k.endsWith("_INGRESS_URL"))).toBe(false);
  });

  // ADR 0031 §7: the owner's identity threads into the session's harness env
  // for git commit attribution — except for service accounts, whose synthetic
  // email is not a valid commit author.
  test("threads the owner's identity into the session create for git attribution", async () => {
    const sessions = fakeSessions();
    await createTaskWithSession(
      createDeps(sessions, recordingDb([]), {
        users: fakeUsers(async (id) =>
          id === "user-1" ? { name: "Ada", email: "ada@example.com" } : null,
        ),
      }),
      { type: "chat", ownerUserId: "user-1", profileId: "p1" },
    );
    expect(sessions.createReqs[0]!.harnessEnv).toMatchObject({
      ENGRAM_USER_NAME: "Ada",
      ENGRAM_USER_EMAIL: "ada@example.com",
    });
  });

  test("a service-account owner (API-key create) gets no git attribution", async () => {
    const sessions = fakeSessions();
    await createTaskWithSession(
      createDeps(sessions, recordingDb([]), {
        users: fakeUsers(async () => ({ name: "svc", email: "apikey+abc@service.local" })),
      }),
      { type: "chat", ownerUserId: "svc-1", profileId: "p1" },
    );
    const env = sessions.createReqs[0]!.harnessEnv;
    expect(env?.ENGRAM_USER_EMAIL).toBeUndefined();
    expect(env?.ENGRAM_USER_NAME).toBeUndefined();
  });

  test("an identity-lookup failure is best-effort: the task still creates, unattributed", async () => {
    const sessions = fakeSessions();
    const out = await createTaskWithSession(
      createDeps(sessions, recordingDb([]), {
        users: fakeUsers(async () => {
          throw new Error("identity boom");
        }),
      }),
      { type: "chat", ownerUserId: "user-1", profileId: "p1" },
    );
    expect(out.sessionId).toBe("sess-1");
    const env = sessions.createReqs[0]!.harnessEnv;
    expect(env?.ENGRAM_USER_EMAIL).toBeUndefined();
  });

});

describe("createSessionForExistingTask", () => {
  test("allows automation launches with a programmatic-only profile", async () => {
    for (const ownerUserId of [undefined, "u"]) {
      const sessions = fakeSessions();
      await createSessionForExistingTask(
        createDeps(sessions, recordingDb([]), { profileOver: { programmaticOnly: true } }),
        { taskId: "task-1", taskType: "automation", profileId: "p1", role: "primary", ownerUserId },
      );
      expect(sessions.createReqs).toHaveLength(1);
    }
  });

  test("stamps a launch-policy snapshot on the pre-existing task (spawn precondition)", async () => {
    const sessions = fakeSessions();
    const records: Record<string, unknown>[] = [];
    const updates: TaskUpdate[] = [];
    await createSessionForExistingTask(
      createDeps(sessions, recordingDb(records, false, undefined, { updates })),
      {
        taskId: "task-existing",
        profileId: "p1",
        role: "primary",
        integrationPrincipalId: "automation:nightly",
      },
    );
    const policy = updates[0]?.launchPolicy;
    expect(policy).toBeDefined();
    expect(policy).toMatchObject({ version: 1, profileId: "p1" });
  });

  test("stamps an explicit automation principal into the integration snapshot", async () => {
    const sessions = fakeSessions();
    const records: Record<string, unknown>[] = [];
    await createSessionForExistingTask(createDeps(sessions, recordingDb(records)), {
      taskId: "task-existing",
      profileId: "p1",
      role: "primary",
      integrationPrincipalId: "automation:nightly",
    });
    expect(sessions.createReqs).toHaveLength(1);
    expect(records[0]?.integrationPrincipalId).toBe("automation:nightly");
  });

  test("creates promptlessly and leaves listener registration off by default", async () => {
    const records: Record<string, unknown>[] = [];
    const sessions = fakeSessions();

    const out = await createSessionForExistingTask(createDeps(sessions, recordingDb(records)), {
      taskId: "task-existing",
      profileId: "p1",
      role: "finder",
      extraCapabilities: ["github:contents:read@openai/engrams"],
      appendSystemPrompt: "finder system prompt",
    });

    expect(out).toEqual({ sessionId: "sess-1" });
    // The effective granted set (profile caps + extras) is persisted on the
    // task_session so the tool-exec gate honors it — the profile itself has no
    // capabilities here, yet the session carries the extra grant.
    expect(records).toEqual([
      {
        taskId: "task-existing",
        sessionId: "sess-1",
        role: "finder",
        profileId: "p1",
        capabilities: ["github:contents:read@openai/engrams"],
        integrationGrants: [
          {
            connectionId: "default-github",
            operation: "contents:read",
            resourceConstraints: ["openai/engrams"],
          },
        ],
        integrationConnections: [
          {
            id: "default-github",
            alias: "default-github",
            provider: "github",
            displayName: "github",
            genericOidcIssuer: true,
            config: {},
          },
        ],
        integrationSnapshotHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      },
    ]);
    const request = sessions.createReqs[0]!;
    expect(request.prompt).toBeUndefined();
    expect(request.capabilities).toEqual(["github:contents:read@openai/engrams"]);
    expect(request.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).toBe(
      `finder system prompt\n\n${BASE_SYSTEM_PROMPT}`,
    );
  });

  test("registers the listener when requested", async () => {
    const records: Record<string, unknown>[] = [];

    await createSessionForExistingTask(createDeps(fakeSessions(), recordingDb(records)), {
      taskId: "task-existing",
      profileId: "p1",
      role: "verifier",
      registerListener: true,
    });

    expect(records).toEqual([
      {
        taskId: "task-existing",
        sessionId: "sess-1",
        role: "verifier",
        profileId: "p1",
        capabilities: [],
        integrationGrants: [],
        integrationConnections: [],
        integrationSnapshotHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      },
      { sessionId: "sess-1" },
    ]);
  });

  test("threads policy clamps into the existing-task session compiler", async () => {
    const sessions = fakeSessions();
    const records: Record<string, unknown>[] = [];
    const updates: TaskUpdate[] = [];
    await createSessionForExistingTask(
      createDeps(sessions, recordingDb(records, false, undefined, { updates }), {
        profileOver: {
          integrationGrants: [defaultGrant("github:pulls:write")],
          envVars: { PROFILE_PAT: "must-drop" },
          network: {
            default: "allow",
            allowHosts: ["profile.example.com"],
            allowHostPatterns: [],
          },
          secrets: [
            {
              ref: "PROFILE_PAT",
              envVar: "PROFILE_PAT",
              mode: "literal",
              allowHosts: ["github.com"],
              allowHostPatterns: [],
            },
          ],
        },
      }),
      {
        taskId: "task-existing",
        profileId: "p1",
        role: "finder",
        capabilityOverride: ["engram:pr_review", "github:contents:read@openai/engrams"],
        networkOverride: {
          default: "deny",
          allowHosts: ["github.com", "codeload.github.com", "api.github.com"],
          allowHostPatterns: [],
        },
        dropProfileSecretsAndEnv: true,
      },
    );

    const request = sessions.createReqs[0]!;
    expect(request.capabilities).toEqual([
      "engram:pr_review",
      "github:contents:read@openai/engrams",
    ]);
    expect(request.harnessEnv?.PROFILE_PAT).toBeUndefined();
    const policy = JSON.parse(request.integrationPolicyJson!) as {
      network: { allow_hosts: string[] };
      secrets: Array<{ secret_ref: string }>;
    };
    expect(policy.network.allow_hosts).toEqual([
      "github.com",
      "codeload.github.com",
      "api.github.com",
    ]);
    expect(policy.secrets.some((secret) => secret.secret_ref === "PROFILE_PAT")).toBe(false);
    expect(records[0]?.integrationGrants).toEqual([
      { connectionId: "default-engram", operation: "pr_review", resourceConstraints: [] },
      {
        connectionId: "default-github",
        operation: "contents:read",
        resourceConstraints: ["openai/engrams"],
      },
    ]);
    const saved = updates[0]?.launchPolicy;
    expect(saved?.envVars).toEqual({});
    expect(saved?.integrationEnv).toEqual(request.integrationEnv);
    expect(saved?.secrets).toEqual([]);
    expect(saved?.network).toEqual({
      default: "deny",
      allowHosts: ["github.com", "codeload.github.com", "api.github.com"],
      allowHostPatterns: [],
    });
    expect(saved).toMatchObject({
      version: 1,
      capabilities: request.capabilities,
      integrationGrants: request.integrationGrants,
      integrationConnections: request.integrationConnections,
      integrationPolicyJson: request.integrationPolicyJson,
    });
  });

  test("an automation's harness/model/effort override beats the profile default", async () => {
    const sessions = fakeSessions();
    await createSessionForExistingTask(
      createDeps(sessions, recordingDb([]), { profileOver: { model: "opus" } }),
      {
        taskId: "task-existing",
        profileId: "p1",
        role: "primary",
        harness: "claude",
        model: "sonnet",
        effort: "high",
      },
    );

    const request = sessions.createReqs[0]!;
    expect(request.harness).toBe("claude");
    expect(request.harnessEnv?.ANTHROPIC_MODEL).toBe("claude-sonnet-4-6");
    expect(request.harnessEnv?.MAX_THINKING_TOKENS).toBe("32000");
  });

  test("compensates when requested listener registration fails", async () => {
    const sessions = fakeSessions();
    await expect(
      createSessionForExistingTask(createDeps(sessions, recordingDb([], false, 2)), {
        taskId: "task-existing",
        profileId: "p1",
        role: "verifier",
        registerListener: true,
      }),
    ).rejects.toThrow(/insert boom/);
    expect(sessions.deletedIds).toEqual(["sess-1"]);
  });

  test("on an ID mismatch, compensation deletes the created session and the snapshot row", async () => {
    const sessions = fakeSessions();
    sessions.createSession = async (req) => {
      sessions.createReqs.push(req);
      return { sessionId: "sess-OTHER" };
    };
    const deletes: string[] = [];
    await expect(
      createSessionForExistingTask(
        createDeps(sessions, recordingDb([], false, undefined, { deletes })),
        { taskId: "task-existing", profileId: "p1", role: "finder" },
      ),
    ).rejects.toThrow(/different reserved session ID/);
    expect(sessions.deletedIds).toEqual(["sess-OTHER"]);
    expect(deletes).toEqual(["task_session"]);
  });

  test("a compensation DB failure does not mask the boot error", async () => {
    const sessions = fakeSessions();
    sessions.createSession = async () => {
      throw new Error("boot boom");
    };
    await expect(
      createSessionForExistingTask(
        createDeps(sessions, recordingDb([], false, undefined, { failOnDelete: true })),
        { taskId: "task-existing", profileId: "p1", role: "finder" },
      ),
    ).rejects.toThrow(/boot boom/);
  });

  test("does not start a session when task_session persistence fails", async () => {
    const sessions = fakeSessions();
    await expect(
      createSessionForExistingTask(createDeps(sessions, recordingDb([], true)), {
        taskId: "task-existing",
        profileId: "p1",
        role: "finder",
      }),
    ).rejects.toThrow(/db boom/);
    expect(sessions.createReqs).toHaveLength(0);
    expect(sessions.deletedIds).toEqual([]);
  });
});

describe("connector settings (the administrator-chosen API host)", () => {
  test("a stored host reaches the CLI env and the egress policy; the default never does", async () => {
    const connections = fakeConnections();
    const base = connections.get;
    connections.get = async (id) =>
      id === "default-cortex"
        ? { ...(await base(id))!, config: { settings: { api_host: "api.eu.cortex.io" } } }
        : base(id);
    const input = await compileSessionCreateInput(
      profile({ integrationGrants: [defaultGrant("cortex:catalog:read")] }),
      { ...deps(), connections },
    );
    expect(input.selectedSkills).toContain("integrations-cli");
    expect(input.harnessEnv?.CORTEX_API_HOST).toBe("api.eu.cortex.io");
    expect(input.harnessEnv?.CORTEX_API_TOKEN).toBe("x-engrams-managed");
    expect(input.harnessEnv?.ENGRAM_CLI_INTEGRATIONS).toContain('"provider":"cortex"');
    const everything = JSON.stringify(input);
    expect(everything).toContain("api.eu.cortex.io");
    expect(everything).not.toContain("api.getcortexapp.com");
  });

  test("with nothing stored, the connector's default host applies", async () => {
    const input = await compileSessionCreateInput(
      profile({ integrationGrants: [defaultGrant("cortex:catalog:read")] }),
      deps(),
    );
    expect(input.harnessEnv?.CORTEX_API_HOST).toBe("api.getcortexapp.com");
    expect(JSON.stringify(input)).toContain("api.getcortexapp.com");
  });
});
