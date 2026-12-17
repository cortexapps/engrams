import { beforeEach, describe, expect, test } from "bun:test";
import { Code } from "@connectrpc/connect";
import { drizzle } from "drizzle-orm/node-postgres";

import * as schema from "../db/schema.ts";
import { readWorkerLaunch } from "../db/session-routes.ts";
import {
  createSessionForExistingTask,
  createTaskWithSession,
  type CreateTaskDeps,
  type Db,
  type SessionCreateInput,
} from "../rpc/task-create.ts";
import {
  database,
  limitedNetwork,
  lockControl,
  profileWorkerFixture,
} from "./profile-worker-fixture.ts";

const primary = { ownerUserId: "owner", profileId: "profile", type: "chat" };
const target = { modelRouter: "openrouter", model: "a/Mixed:2" };
const model = { routerId: target.modelRouter, modelId: target.model };

describe.skipIf(!database)("saved profile worker routes", () => {
  const reset = profileWorkerFixture();
  let deps: CreateTaskDeps;
  let committed: Db;
  let calls: string[];
  let inputs: SessionCreateInput[];

  beforeEach(async () => {
    const fixture = await reset();
    ({ deps, calls } = fixture);
    const { observer, setMinimum } = fixture;
    await setMinimum(2, true);
    deps.previewBaseDomain = "preview.example.test";
    committed = drizzle(observer, { schema });
    await observer.query("TRUNCATE router_model, router_model_policy, integration_connection");
    await committed.insert(schema.routerModel).values({
      ...model,
      canonicalSlug: "mixed",
      name: "Mixed",
      supportedParameters: ["reasoning"],
    });
    await committed
      .insert(schema.routerModelPolicy)
      .values({ ...model, enabled: true, userEnabled: true });
    await committed.insert(schema.integrationConnection).values({
      id: "router",
      alias: "router",
      provider: "openrouter",
      displayName: "Router",
      isDefault: true,
      enabled: true,
      config: { settings: { api_host: "eu.openrouter.ai" } },
    });
    await committed.update(schema.profile).set({
      modelRouter: null,
      model: "model",
      skills: ["search"],
      integrationGrants: [],
      envVars: { API: "${API_INGRESS_URL}" },
    });
    const { listHarnesses } = deps.harnessCatalog;
    deps.harnessCatalog.listHarnesses = async (req) => {
      expect((await observer.query(lockControl)).rowCount).toBe(1);
      const { harnesses } = await listHarnesses(req);
      harnesses[0].descriptor!.effort = [{ id: "high", default: true, env: { EFFORT: "high" } }];
      harnesses.push({
        name: "respond",
        descriptor: { routerProtocols: ["openai_responses"], models: [], effort: [] },
      });
      return { harnesses };
    };
    inputs = [];
    const { createSession } = deps.sessions;
    deps.sessions.createSession = async (input) => {
      inputs.push(input);
      const created = await createSession(input);
      const saved = await readWorkerLaunch("task", created.sessionId, committed);
      expect(saved?.authority.route.modelId).toBe(input.model);
      return created;
    };
  });

  test("a limited ownerless worker keeps its own route and leaves the primary policy intact", async () => {
    await committed.update(schema.profile).set({
      integrationGrants: [
        { connectionId: "router", operation: "chat:write", resourceConstraints: [] },
      ],
    });
    await createTaskWithSession(deps, {
      ...primary,
      prompt: "private request",
      execution: { kind: "interactive", memberId: "owner" },
    });
    const [first] = await committed.select().from(schema.task);
    expect(first).toMatchObject({
      harness: "agent",
      model: "model",
      modelRouter: null,
      effort: "high",
    });
    expect(first.launchPolicy?.capabilities).toEqual(["openrouter:chat:write"]);
    const hostname = inputs[0].apps![0].hostname;
    expect(inputs[0].harnessEnv).toMatchObject({ TOKEN: "live-token", API: "https://" + hostname });
    deps.newSessionId = () => "later";
    await createSessionForExistingTask(deps, {
      taskId: "task",
      profileId: "profile",
      role: "review",
      harness: "respond",
      ...target,
      capabilityOverride: [],
      networkOverride: limitedNetwork,
      dropProfileSecretsAndEnv: true,
      appendSystemPrompt: "private instructions",
    });
    const [after] = await committed.select().from(schema.task);
    expect(after.launchPolicy).toEqual(first.launchPolicy);
    expect(after).toMatchObject({
      model: "model",
      modelRouter: null,
      harness: "agent",
      effort: "high",
    });
    expect(await committed.select().from(schema.sessionListener)).toMatchObject([
      { sessionId: "session" },
    ]);
    const initial = await readWorkerLaunch("task", "session", committed);
    const later = await readWorkerLaunch("task", "later", committed);
    expect(initial).toMatchObject({
      authority: {
        integrationPrincipalId: "owner",
        route: { kind: "native", modelId: "model" },
        capabilities: ["openrouter:chat:write"],
      },
      launch: {
        audience: "human",
        execution: "interactive",
        envVars: { API: "${API_INGRESS_URL}" },
      },
    });
    expect(later).toMatchObject({
      authority: {
        integrationPrincipalId: null,
        capabilities: [],
        integrationConnections: [],
        integrationGrants: [],
        route: {
          kind: "routed",
          ...model,
          harness: "respond",
          protocol: "openai_responses",
          apiOperation: "responses",
          configurationRevision: "openrouter:v1:eu.openrouter.ai",
        },
      },
      launch: {
        audience: "programmatic",
        execution: "unattended",
        skills: ["search"],
        profileNetwork: limitedNetwork,
        policy: { secrets: [], network: { allow_hosts: limitedNetwork.allowHosts } },
      },
    });
    expect(later?.launch.envVars).toEqual({});
    expect(inputs[1].harnessEnv?.ENGRAM_APPEND_SYSTEM_PROMPT).toContain("private instructions");
    expect(inputs[1].harnessEnv?.ENGRAM_MODEL_ROUTER_BASE_URL).toBe(
      "https://eu.openrouter.ai/api/v1",
    );
    expect(inputs[1].harnessEnv).not.toHaveProperty("TOKEN");
    for (const value of [
      "private instructions",
      "private request",
      "live-token",
      hostname,
      "ENGRAM_MODEL_ROUTER_",
    ]) {
      expect(JSON.stringify({ initial, later })).not.toContain(value);
    }
  });

  test("a service API key can select an organization model after key rotation on the same host", async () => {
    await committed.update(schema.routerModelPolicy).set({ userEnabled: false });
    await committed.update(schema.profile).set({ modelRouter: "openrouter", model: "old" });
    let checks = 0;
    deps.orgSecret = {
      async listSecrets() {
        return {
          secrets: [{ name: "openrouter.api_key", createdAt: "1", updatedAt: String(++checks) }],
        };
      },
    };
    await createTaskWithSession(deps, {
      ...primary,
      ownerIsServiceAccount: true,
      model: target.model,
    });
    expect(checks).toBe(2);
    expect(calls.filter((c) => c === "images")).toHaveLength(1);
    expect(calls).not.toContain("secret");
    expect((await committed.select().from(schema.task))[0]).toMatchObject({
      ...target,
      harness: "agent",
    });
    const saved = await readWorkerLaunch("task", "session", committed);
    expect(saved).toMatchObject({
      authority: {
        integrationPrincipalId: "owner",
        route: {
          ...model,
          kind: "routed",
          protocol: "anthropic_messages",
          apiOperation: "messages",
          policyRevision: "session:v1:programmatic",
        },
      },
      launch: { audience: "programmatic", execution: "unattended" },
    });
  });

  test("a router change cannot inherit a native model", async () => {
    await expect(
      createTaskWithSession(deps, { ...primary, modelRouter: "openrouter" }),
    ).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect(calls).not.toContain("router-key");
    await expectNoLaunch();
  });

  async function expectNoLaunch() {
    expect(calls).not.toContain("boot");
    expect(calls).not.toContain("delete");
    expect(await committed.select().from(schema.task)).toEqual([]);
    expect(await committed.select().from(schema.taskSession)).toEqual([]);
    expect(await committed.select().from(schema.sessionApp)).toEqual([]);
    expect(await committed.select().from(schema.sessionListener)).toEqual([]);
  }

  test.each([
    ["host change", Code.FailedPrecondition],
    ["key removal", Code.FailedPrecondition],
    ["protocol removal", Code.FailedPrecondition],
    ["harness effort removal", Code.FailedPrecondition],
    ["model effort removal", Code.FailedPrecondition],
    ["user permission removal", Code.PermissionDenied],
    ["model disabled", Code.PermissionDenied],
  ] as const)("rechecks the selected destination after %s", async (change, code) => {
    const store = deps.modelRouters!;
    const { getModel } = store;
    let reads = 0;
    store.getModel = async (routerId, modelId) => {
      const row = await getModel(routerId, modelId);
      if (++reads === 1) {
        switch (change) {
          case "host change":
            await committed
              .update(schema.integrationConnection)
              .set({ config: { settings: { api_host: "us.openrouter.ai" } } });
            break;
          case "key removal":
            deps.orgSecret!.listSecrets = async () => ({ secrets: [] });
            break;
          case "protocol removal":
          case "harness effort removal": {
            const { listHarnesses } = deps.harnessCatalog;
            deps.harnessCatalog.listHarnesses = async (req) => {
              const catalog = await listHarnesses(req);
              const descriptor = catalog.harnesses[0].descriptor!;
              if (change === "protocol removal") descriptor.routerProtocols = [];
              else descriptor.effort = [];
              return catalog;
            };
            break;
          }
          case "model effort removal":
            await committed.update(schema.routerModel).set({ supportedParameters: [] });
            break;
          case "user permission removal":
            await committed.update(schema.routerModelPolicy).set({ userEnabled: false });
            break;
          case "model disabled":
            await committed
              .update(schema.routerModelPolicy)
              .set({ enabled: false, userEnabled: false });
            break;
        }
      }
      return row;
    };
    await expect(createTaskWithSession(deps, { ...primary, ...target })).rejects.toMatchObject({
      code,
    });
    expect(reads).toBeGreaterThan(0);
    await expectNoLaunch();
  });
});
