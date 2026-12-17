import { expect, mock, spyOn, test } from "bun:test";
import { Code } from "@connectrpc/connect";
import { eq } from "drizzle-orm";

import { interpolateEnv } from "../apps/env.ts";
import { getDb } from "../db/client.ts";
import type { ProfileRow } from "../db/profiles.ts";
import { profile, task, taskSession } from "../db/schema.ts";
import { readWorkerLaunch } from "../db/session-routes.ts";
import { OauthSubjectKind } from "../gen/engram/app/v1/oauth_pb.ts";
import { snapshotConnectionStore } from "../integrations/grants.ts";
import {
  buildLaunchPolicy,
  compileSessionCreateInput,
  effectiveSessionProfile,
  prepareProfileWorker,
  type HarnessDescriptorView,
  type SessionCompileDeps,
  type SessionCompileOpts,
} from "../rpc/task-create.ts";
import { prepareWorkerChild } from "../tools/child-launch.ts";
import { createToolRegistry } from "../tools/registry.ts";
import { policyFor } from "./projections.ts";

const interactive = { kind: "interactive", memberId: "member" } as const;
function ids(integrationPrincipalId: string | null = "member") {
  return {
    taskId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    role: "review",
    integrationPrincipalId,
  };
}

function fixture() {
  const current: ProfileRow = {
    id: crypto.randomUUID(),
    name: "Build",
    description: "",
    icon: "Bot",
    imageId: "image",
    harness: "agent",
    model: null,
    effort: null,
    programmaticOnly: false,
    includeUserTokens: true,
    envVars: { API: "${WEB_INGRESS_URL}" },
    skills: ["search"],
    integrationGrants: [
      {
        connectionId: "catalog",
        operation: "read",
        resourceConstraints: [],
        surface: "both",
      },
    ],
    network: { default: "deny", allowHosts: ["base.example.test"], allowHostPatterns: [] },
    secrets: [
      { ref: "shared", envVar: "SHARED", mode: "literal", allowHosts: [], allowHostPatterns: [] },
    ],
    repos: [],
    apps: [{ name: "web", port: 3000 }],
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletedAt: null,
  };
  const docs = {
    protocol: "http",
    provider: "docs",
    hosts: ["docs.example.test"],
    credential: { source: "none" },
    operations: [
      { grants: ["read"], match: { method: "GET", path: "/docs" } },
      { grants: ["read"], match: { mcpTool: "find", access: "read" } },
      { grants: ["write"], match: { mcpTool: "edit" } },
    ],
    cli: { bins: ["docs"], doc: "Find a document." },
    mcp: { transport: "http", endpoint: "/mcp" },
  };
  const connections = snapshotConnectionStore({
    integrationConnections: [
      { id: "catalog", alias: "catalog", provider: "docs", displayName: "Docs", config: {} },
      { id: "issues", alias: "issues", provider: "linear", displayName: "Issues", config: {} },
    ],
  });
  const descriptor: HarnessDescriptorView = {
    auth: {
      userEnv: "PERSONAL_TOKEN",
      orgEnv: "ORG_TOKEN",
      userOauth: { provider: "live-oauth", delivery: 1 },
    },
    models: [],
    effort: [],
    routerProtocols: ["anthropic_messages"],
    nativeEgress: {
      allowHosts: ["native.example.test"],
      allowHostPatterns: ["*.native.example.test"],
    },
  };
  const model = {
    routerId: "openrouter",
    modelId: "chosen",
    canonicalSlug: "chosen",
    name: "Chosen",
    author: null,
    description: null,
    contextLength: 1000,
    promptPrice: null,
    completionPrice: null,
    inputModalities: ["text"],
    outputModalities: ["text"],
    supportedParameters: ["reasoning"],
    huggingFaceId: null,
    upstream: {},
    available: true,
    enabled: true,
    userEnabled: true,
    updatedAt: new Date(0),
  };
  const deps = {
    toolRegistry: createToolRegistry(),
    images: {
      listEnabledImages: mock(async () => ({ images: [{ id: "image", imageUri: "image:1" }] })),
    },
    harnessCatalog: {
      listHarnesses: mock(async () => ({ harnesses: [{ name: "agent", descriptor }] })),
    },
    oauthSubject: { kind: OauthSubjectKind.USER, id: "member" },
    resolveUserToken: mock(async () => "live-token"),
    resolveAllUserTokens: mock(async () => ({ EXTRA: "live-extra" })),
    hasOAuthCredential: mock(async () => true),
    listUserConnectorCredentials: mock(async () => []),
    connectors: { list: mock(async () => [{ provider: docs.provider, config: docs }]) },
    connections,
    orgSecret: { listSecrets: mock(async () => ({ secrets: [{ name: "openrouter.api_key" }] })) },
    modelRouters: {
      getModel: mock(async () => model),
      listModels: async () => [],
      replaceCatalog: async () => ({ markedUnavailable: 0 }),
      updatePolicy: async () => null,
      getSyncState: async () => null,
      recordFailure: async () => {},
    },
  } satisfies SessionCompileDeps;
  return { current, deps, model, descriptor };
}

for (const allowed of [true, false]) {
  test(`only the live request adds router permissions (host already allowed: ${allowed})`, async () => {
    const { current, deps } = fixture();
    current.modelRouter = "openrouter";
    current.model = "original";
    if (allowed) current.network.allowHosts.push("openrouter.ai");
    const getMany = spyOn(deps.connections, "getMany");
    const reserved = ids("service");
    const opts = { model: "chosen", programmatic: true, execution: interactive };
    const legacy = await compileSessionCreateInput(current, fixture().deps, opts);
    const prepared = await prepareProfileWorker(current, deps, opts, reserved);
    const { input, session, launchPolicy } = prepared;
    expect(Object.keys(prepared).sort()).toEqual(["input", "launchPolicy", "session"]);
    expect(input).toStrictEqual({ ...legacy, requestedSessionId: reserved.sessionId });
    expect(launchPolicy).toStrictEqual(buildLaunchPolicy(current, legacy));
    expect(input).not.toHaveProperty("workerLaunch");
    expect(input).not.toHaveProperty("sessionRoute");
    expect(session).toMatchObject({
      ...reserved,
      sessionRoute: { kind: "routed", routerId: "openrouter", modelId: "chosen" },
    });
    const { policy, audience, execution } = session.workerLaunch;
    expect([audience, execution]).toEqual(["programmatic", "unattended"]);
    expect(policy.network.allow_hosts.includes("openrouter.ai")).toBe(allowed);
    expect(policy.secrets.map((s) => s.env_var)).toEqual(["SHARED"]);
    const live = JSON.parse(input.integrationPolicyJson!);
    expect(live.network.allow_hosts).toContain("openrouter.ai");
    expect(live.secrets[1].env_var).toBe("ENGRAM_MODEL_ROUTER_API_KEY");
    for (const lookup of [
      getMany,
      deps.images.listEnabledImages,
      deps.harnessCatalog.listHarnesses,
      deps.connectors.list,
      deps.modelRouters.getModel,
      deps.orgSecret.listSecrets,
    ]) {
      expect(lookup).toHaveBeenCalledTimes(1);
    }
    expect(deps.resolveUserToken).not.toHaveBeenCalled();
  });
}

for (const [source, opts] of [
  ["profile", {}],
  ["extra", { extraCapabilities: ["openrouter:chat:write"] }],
  ["override", { capabilityOverride: ["openrouter:chat:write"] }],
] as const) {
  test(`the route and ${source} grant share one connection per preparation`, async () => {
    const { current, deps } = fixture();
    current.modelRouter = "openrouter";
    current.model = "chosen";
    if (source === "profile") {
      current.integrationGrants.push({
        connectionId: "router",
        operation: "chat:write",
        resourceConstraints: [],
      });
    }
    const regions = ["eu.openrouter.ai", "us.openrouter.ai"];
    const router = snapshotConnectionStore({
      integrationConnections: [
        {
          id: "router",
          alias: "router",
          provider: "openrouter",
          displayName: "Router",
          config: {},
        },
      ],
    });
    let reads = 0;
    async function readRouter() {
      const row = await router.get("router");
      if (!row) throw new Error("Missing router");
      const host = regions[reads++ % regions.length];
      return { ...row, config: { settings: { api_host: host } } };
    }
    const { getMany, getDefault } = deps.connections;
    deps.connections.getDefault = (provider) =>
      provider === "openrouter" ? readRouter() : getDefault(provider);
    const batches: string[][] = [];
    deps.connections.getMany = async (ids) => {
      batches.push([...ids]);
      const rows = await getMany(ids);
      if (ids.includes("router")) rows.push(await readRouter());
      return rows;
    };
    for (const host of regions) {
      const { input, session } = await prepareProfileWorker(current, deps, opts, ids());
      expect(input.harnessEnv?.ENGRAM_MODEL_ROUTER_BASE_URL).toBe(`https://${host}/api`);
      expect(session.sessionRoute).toMatchObject({
        configurationRevision: `openrouter:v1:${host}`,
      });
      expect(session.integrationConnections.find((c) => c.id === "router")?.config).toEqual({
        settings: { api_host: host },
      });
      expect(session.workerLaunch.policy.network.allow_hosts).toContain(host);
    }
    expect(reads).toBe(2);
    expect(batches).toEqual(source === "override" ? [] : [["catalog"], ["catalog"]]);
  });
}

test("a fresh worker rejects an unknown effort override", async () => {
  const { current, deps, descriptor } = fixture();
  descriptor.effort.push({ id: "high", default: true, env: { EFFORT: "high" } });
  const opts = { effort: "unknown" };
  const live = await compileSessionCreateInput(current, deps, opts);
  expect(live.effort).toBe("unknown");
  expect(live.harnessEnv).not.toHaveProperty("EFFORT");
  await expect(prepareProfileWorker(current, deps, opts, ids())).rejects.toMatchObject({
    code: Code.InvalidArgument,
  });
});

test("a fresh worker rejects a profile effort absent from the selected harness", async () => {
  const { current, deps, descriptor } = fixture();
  current.effort = "high";
  deps.harnessCatalog.listHarnesses.mockResolvedValue({
    harnesses: [
      {
        name: "agent",
        descriptor: {
          ...descriptor,
          effort: [{ id: "high", default: true, env: { EFFORT: "high" } }],
        },
      },
      { name: "other", descriptor },
    ],
  });
  await expect(
    prepareProfileWorker(current, deps, { harness: "other" }, ids()),
  ).rejects.toMatchObject({
    code: Code.InvalidArgument,
  });
});

test("a route without effort support saves no effort", async () => {
  const { current, deps, model } = fixture();
  model.supportedParameters = [];
  current.effort = "high";
  const opts = { modelRouter: "openrouter", model: "chosen", effort: "unknown" };
  const { input, session } = await prepareProfileWorker(current, deps, opts, ids());
  expect(input).not.toHaveProperty("effort");
  expect(session.workerLaunch.effort).toBeNull();
});

test("the interactive owner saves the effective grants and no live secrets", async () => {
  const { current, deps } = fixture();
  current.integrationGrants.push({
    connectionId: "issues",
    operation: "org:read",
    resourceConstraints: [],
    surface: "cli",
    credentialScope: "user",
  });
  Object.assign(current.envVars, {
    ENGRAM_MCP_SERVERS: "profile override",
    ENGRAM_MODEL_ROUTER_ID: "wrong",
    PERSONAL_TOKEN: "ignored",
    ORG_TOKEN: "ignored",
  });
  const opts = {
    execution: interactive,
    prompt: "live-prompt",
    extraCapabilities: ["docs:write"],
    extraHarnessEnv: { TRIGGER: "live-setting", ENGRAM_APPEND_SYSTEM_PROMPT: "live-instructions" },
  };
  const reserved = ids();
  const legacy = await compileSessionCreateInput(current, fixture().deps, opts);
  const { input, session, launchPolicy } = await prepareProfileWorker(
    current,
    deps,
    opts,
    reserved,
  );
  expect(input).toStrictEqual({ ...legacy, requestedSessionId: reserved.sessionId });
  expect(launchPolicy).toStrictEqual(buildLaunchPolicy(current, legacy));
  expect(input.harnessEnv).toMatchObject({
    PERSONAL_TOKEN: "live-token",
    EXTRA: "live-extra",
    TRIGGER: "live-setting",
  });
  expect(input.harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).toContain("turned off");
  expect(input.oauthCredential?.provider).toBe("live-oauth");
  expect(deps.listUserConnectorCredentials).toHaveBeenCalledTimes(1);
  expect(session.sessionRoute).toMatchObject({ kind: "native", modelId: null });
  expect(session.capabilities).toEqual(["docs:read", "docs:write"]);
  expect(session.integrationConnections.map((c) => c.id)).toEqual(["catalog"]);
  const launch = session.workerLaunch;
  expect(launch).toMatchObject({
    audience: "human",
    execution: "interactive",
    effort: null,
    includeUserTokens: true,
    imageUri: "image:1",
    skills: ["search", "integrations-cli"],
    surfacedCapabilities: ["docs:read"],
    mcpServers: [{ name: "docs", allowedTools: ["find"], writeTools: [] }],
  });
  expect(launch.envVars).toEqual({ API: "${WEB_INGRESS_URL}" });
  expect(launch.integrationEnv).toEqual(input.integrationEnv!);
  expect(launchPolicy.mcpServersJson).toBe(JSON.stringify(launch.mcpServers));
  expect(launchPolicy.apps).toEqual(current.apps);
  expect(launch.policy.network.allow_hosts).not.toContain("native.example.test");
  expect(launch.policy.network.allow_host_patterns).toEqual([]);
  const saved = structuredClone({ session, launchPolicy });
  const hostname = "live-web.example.test";
  input.apps = [{ hostname, port: 3000 }];
  input.harnessEnv = interpolateEnv(input.harnessEnv!, {
    WEB_INGRESS_URL: "https://" + hostname,
  }).env;
  expect(input.harnessEnv.API).toContain(hostname);
  expect(JSON.stringify({ session, launchPolicy })).not.toContain("live-");
  current.network.allowHosts.push("new.example.test");
  current.envVars.API = "changed";
  input.integrationConnections![0].config.changed = true;
  input.integrationGrants![0].resourceConstraints.push("changed");
  input.selectedSkills!.pop();
  input.integrationEnv!.OTHER = "changed";
  input.capabilities!.pop();
  input.surfacedCapabilities!.pop();
  expect({ session, launchPolicy }).toStrictEqual(saved);
});

test("ownerless native login adds the organization secret only to the live policy", async () => {
  const { current, deps, descriptor } = fixture();
  descriptor.effort.push({ id: "high", default: true, env: { EFFORT: "high" } });
  const { input, session } = await prepareProfileWorker(
    current,
    deps,
    {
      programmatic: true,
      execution: interactive,
    },
    ids(null),
  );
  expect(deps.resolveUserToken).not.toHaveBeenCalled();
  expect(deps.resolveAllUserTokens).not.toHaveBeenCalled();
  expect(deps.hasOAuthCredential).not.toHaveBeenCalled();
  expect(session.workerLaunch).toMatchObject({
    audience: "programmatic",
    execution: "unattended",
    effort: "high",
  });
  expect(input.harnessEnv?.EFFORT).toBe("high");
  expect(JSON.parse(input.integrationPolicyJson!).secrets[1].env_var).toBe("ORG_TOKEN");
  expect(session.workerLaunch.policy.secrets.map((s) => s.env_var)).toEqual(["SHARED"]);
});

test("a human API key or another member cannot confer interactive consent", async () => {
  for (const execution of [
    { kind: "unattended" },
    { kind: "interactive", memberId: "other" },
  ] as const) {
    const { current, deps } = fixture();
    const { input, session } = await prepareProfileWorker(current, deps, { execution }, ids());
    expect(input.harnessEnv?.PERSONAL_TOKEN).toBe("live-token");
    expect(session.workerLaunch).toMatchObject({ audience: "human", execution: "unattended" });
  }
});

test("reject mismatched principals and inherited selections before login", async () => {
  const { current, deps } = fixture();
  for (const principal of [null, "other"]) {
    await expect(prepareProfileWorker(current, deps, {}, ids(principal))).rejects.toThrow();
  }
  const legacy = await compileSessionCreateInput(current, fixture().deps);
  const opts: SessionCompileOpts = { snapshot: buildLaunchPolicy(current, legacy) };
  await expect(prepareProfileWorker(current, deps, opts, ids())).rejects.toThrow();
  const inherited: SessionCompileOpts = {
    expectedRoute: {
      version: 1,
      kind: "native",
      operation: "session",
      harness: "agent",
      modelId: null,
      policyRevision: "session:v1:human",
    },
  };
  await expect(prepareProfileWorker(current, deps, inherited, ids())).rejects.toThrow();
  expect(deps.resolveUserToken).not.toHaveBeenCalled();
});

test("reject secret destinations that replace a login or a worker field", async () => {
  const { current, deps } = fixture();
  for (const name of [
    "PERSONAL_TOKEN",
    "ORG_TOKEN",
    "ENGRAM_TOOLS",
    "ENGRAM_MCP_SERVERS",
    "ENGRAM_MODEL_ROUTER_MODEL",
  ]) {
    current.secrets[0].envVar = name;
    await expect(prepareProfileWorker(current, deps, {}, ids())).rejects.toThrow();
  }
  current.secrets = [];
  current.id = " invalid";
  await expect(prepareProfileWorker(current, deps, {}, ids())).rejects.toThrow(
    "Saved worker launch is invalid",
  );
});

test.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)(
  "a child uses the later worker's route and limits",
  async () => {
    const { current, deps, model } = fixture();
    const first = await prepareProfileWorker(current, deps, {}, ids());
    const { taskId } = first.session;
    const network = {
      default: "deny" as const,
      allowHosts: ["limited.example.test"],
      allowHostPatterns: [],
    };
    const limited = effectiveSessionProfile(current, {
      networkOverride: network,
      dropProfileSecretsAndEnv: true,
    });
    const later = await prepareProfileWorker(
      limited,
      deps,
      {
        programmatic: true,
        execution: interactive,
        capabilityOverride: [],
        modelRouter: "openrouter",
        model: "chosen",
      },
      { ...ids(null), taskId },
    );
    expect(later.session).toMatchObject({
      integrationPrincipalId: null,
      capabilities: [],
      integrationConnections: [],
      integrationGrants: [],
      workerLaunch: {
        audience: "programmatic",
        execution: "unattended",
        surfacedCapabilities: [],
        envVars: {},
        integrationEnv: {},
        profileNetwork: network,
        policy: policyFor([], undefined, { network }),
        mcpServers: [],
      },
    });
    expect(deps.resolveUserToken).toHaveBeenCalledTimes(1);
    await getDb().transaction(async (tx) => {
      expect(
        await tx.select().from(taskSession).where(eq(taskSession.taskId, taskId)),
      ).toHaveLength(0);
      await tx.insert(profile).values({
        id: current.id,
        name: current.id,
        imageId: current.imageId,
        harness: current.harness,
      });
      await tx.insert(task).values({
        id: taskId,
        type: "chat",
        createdByUserId: "member",
        launchPolicy: first.launchPolicy,
      });
      await tx.insert(taskSession).values([first.session, later.session]);
      for (const { session } of [first, later]) {
        const {
          role,
          sessionRoute: route,
          workerLaunch: { digest, ...launch },
          ...columns
        } = session;
        const saved = await readWorkerLaunch(taskId, session.sessionId, tx);
        expect(saved).toStrictEqual({ authority: { ...columns, route }, launch });
      }
      await tx
        .update(profile)
        .set({ imageId: "changed", envVars: { OTHER: "changed" } })
        .where(eq(profile.id, current.id));
      const worker = await readWorkerLaunch(taskId, later.session.sessionId, tx);
      if (!worker) throw new Error("Missing worker");
      const child = await prepareWorkerChild(worker, deps, {}, ids());
      expect(child.session.sessionRoute).toEqual(later.session.sessionRoute);
      expect(child.session.workerLaunch).toEqual({
        ...later.session.workerLaunch,
        digest: expect.any(String),
      });
      expect(child.session.capabilities).toEqual([]);
      expect(child.input.harnessEnv).not.toHaveProperty("PERSONAL_TOKEN");
      model.modelId = "override";
      const override = { model: model.modelId };
      const next = await prepareWorkerChild(worker, deps, override, ids());
      expect(next.session.sessionRoute.modelId).toBe("override");
      model.enabled = false;
      await expect(prepareWorkerChild(worker, deps, override, ids())).rejects.toMatchObject({
        code: Code.PermissionDenied,
      });
      await tx.delete(task).where(eq(task.id, taskId));
      await tx.delete(profile).where(eq(profile.id, current.id));
    });
  },
);
