import { expect, mock, test } from "bun:test";
import { Code } from "@connectrpc/connect";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { policyFor } from "../../__tests__/projections.ts";
import { getDb } from "../../db/client.ts";
import { profile, task, taskSession } from "../../db/schema.ts";
import { readWorkerLaunch } from "../../db/session-routes.ts";
import { OauthSubjectKind } from "../../gen/engram/app/v1/oauth_pb.ts";
import { integrationSnapshotHash, snapshotConnectionStore } from "../../integrations/grants.ts";
import {
  decodeWorkerLaunch,
  workerLaunchDigest,
  type WorkerAuthority,
  type WorkerLaunch,
} from "../../integrations/worker-launch.ts";
import { resolveSessionRoute } from "../../model-routers/session.ts";
import type { SessionCompileDeps } from "../../rpc/task-create.ts";
import { prepareWorkerChild } from "../child-launch.ts";
import { createToolRegistry } from "../registry.ts";

const ids = () => ({ taskId: crypto.randomUUID(), sessionId: crypto.randomUUID() });
const owner = { name: "Member", email: "member@example.test" };

async function fixture(audience: WorkerLaunch["audience"]) {
  const human = audience === "human";
  const snapshot = {
    profileId: crypto.randomUUID(),
    integrationGrants: ["read", "write"].map((operation) => ({
      connectionId: "catalog",
      operation,
      resourceConstraints: [],
    })),
    integrationConnections: [
      {
        id: "catalog",
        alias: "catalog",
        provider: "catalog",
        displayName: "Catalog",
        config: { limited: true },
      },
    ],
  };
  const toolRegistry = createToolRegistry();
  for (const name of ["read", "write", "ask_user_question"]) {
    toolRegistry.register({
      name,
      description: name,
      input: z.object({}),
      output: z.object({}),
      handling: "handled",
      execution: "sync",
      handler: async () => ({}),
      capability: name === "ask_user_question" ? undefined : `catalog:${name}`,
    });
  }
  const descriptor = {
    auth: { userEnv: "PERSONAL_TOKEN", orgEnv: "ORG_KEY" },
    models: [{ id: "native", default: true, env: {} }],
    routerProtocols: ["anthropic_messages"],
    effort: [{ id: "high", default: false, env: { EFFORT: "high" } }],
  };
  const deps = {
    toolRegistry,
    images: { listEnabledImages: async () => ({ images: [] }) },
    harnessCatalog: {
      listHarnesses: mock(async () => ({ harnesses: [{ name: "agent", descriptor }] })),
    },
    oauthSubject: { kind: OauthSubjectKind.USER, id: "member" },
    resolveUserToken: mock(async () => "synthetic-personal"),
    resolveAllUserTokens: mock(async () => ({ EXTRA: "synthetic-extra" })),
    connectors: { list: async () => [] },
    connections: snapshotConnectionStore(snapshot),
    orgSecret: { listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }) },
    modelRouters: {
      getModel: async (routerId, modelId) => ({
        routerId,
        modelId,
        canonicalSlug: modelId,
        name: modelId,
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
        enabled: modelId !== "denied",
        userEnabled: false,
        updatedAt: new Date(0),
      }),
      listModels: async () => [],
      replaceCatalog: async () => ({ markedUnavailable: 0 }),
      updatePolicy: async () => null,
      getSyncState: async () => null,
      recordFailure: async () => {},
    },
  } satisfies SessionCompileDeps;
  const { binding } = await resolveSessionRoute(
    {
      harness: "agent",
      nativeModels: descriptor.models,
      protocols: descriptor.routerProtocols,
      human,
      ...(human ? {} : { routerId: "openrouter", modelId: "original" }),
    },
    deps,
  );
  const authority: WorkerAuthority = {
    ...ids(),
    ...snapshot,
    route: binding,
    integrationPrincipalId: human ? "member" : "automation",
    integrationSnapshotHash: integrationSnapshotHash(snapshot),
    capabilities: ["catalog:read", "catalog:write"],
  };
  const network = {
    default: "deny" as const,
    allowHosts: ["worker.example.test"],
    allowHostPatterns: [],
  };
  const launch: WorkerLaunch = {
    version: 1,
    audience,
    execution: human ? "interactive" : "unattended",
    profileNetwork: network,
    imageUri: "image:saved",
    effort: null,
    includeUserTokens: true,
    envVars: { MODE: "limited" },
    skills: ["search"],
    integrationEnv: { CATALOG: "limited" },
    surfacedCapabilities: ["catalog:read"],
    mcpServers: [],
    policy: policyFor([], undefined, {
      network,
      secrets: [{ ref: "shared", envVar: "SHARED", mode: "literal" }],
    }),
  };
  const worker = await decodeWorkerLaunch(authority, {
    ...launch,
    digest: workerLaunchDigest(authority, launch),
  });
  return { worker, deps };
}

test.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)(
  "a later caller remains the authority for a grandchild",
  async () => {
    const { worker, deps } = await fixture("programmatic");
    const original = structuredClone(worker);
    const { profileId } = worker.authority;
    const childIds = ids();
    const grandchildIds = ids();
    const overrides = { model: "selected", effort: "high", owner };
    const child = await prepareWorkerChild(worker, deps, overrides, childIds);
    const db = getDb();
    await db.transaction(async (tx) => {
      await tx
        .insert(profile)
        .values({ id: profileId, name: profileId, imageId: "other", harness: "agent" });
      await tx.insert(task).values(
        [childIds, grandchildIds].map(({ taskId: id }) => ({
          id,
          type: "subsession",
          createdByUserId: "member",
        })),
      );
      await tx.insert(taskSession).values(child.session);
      const saved = await readWorkerLaunch(childIds.taskId, childIds.sessionId, tx);
      if (!saved) throw new Error("Missing child launch");
      const grandchild = await prepareWorkerChild(saved, deps, {}, grandchildIds);
      await tx.insert(taskSession).values(grandchild.session);
      const next = await readWorkerLaunch(grandchildIds.taskId, grandchildIds.sessionId, tx);
      for (const [prepared, decoded, reserved] of [
        [child, saved, childIds],
        [grandchild, next, grandchildIds],
      ] as const) {
        const { input, session, launchPolicy } = prepared;
        expect(input.requestedSessionId).toBe(reserved.sessionId);
        expect(input.prompt).toBeUndefined();
        expect(input).not.toHaveProperty("workerLaunch");
        expect(session.role).toBe("primary");
        expect(session.integrationPrincipalId).toBe(worker.authority.integrationPrincipalId);
        expect(session.integrationSnapshotHash).toBe(worker.authority.integrationSnapshotHash);
        expect(decoded).toEqual({
          authority: {
            ...worker.authority,
            ...reserved,
            route: { ...worker.authority.route, modelId: "selected" },
          },
          launch: { ...worker.launch, effort: "high" },
        });
        expect(input.harnessEnv).not.toHaveProperty("ENGRAM_USER_NAME");
        expect(input.harnessEnv).not.toHaveProperty("ENGRAM_USER_EMAIL");
        expect(input.harnessEnv).toMatchObject({
          ENGRAM_MODEL_ROUTER_MODEL: "selected",
          EFFORT: "high",
        });
        expect(JSON.parse(input.harnessEnv!.ENGRAM_TOOLS)).toEqual([
          expect.objectContaining({ name: "read" }),
        ]);
        if (!input.integrationPolicyJson) throw new Error("Missing login policy");
        const policy = JSON.parse(input.integrationPolicyJson);
        expect(policy.secrets).toEqual([
          ...worker.launch.policy.secrets,
          expect.objectContaining({ env_var: "ENGRAM_MODEL_ROUTER_API_KEY", mode: "broker" }),
        ]);
        expect(policy.network.allow_hosts).toEqual(["worker.example.test", "openrouter.ai"]);
        expect(launchPolicy).toEqual({
          version: 1,
          profileId,
          imageUri: "image:saved",
          harness: "agent",
          modelRouter: "openrouter",
          model: "selected",
          effort: "high",
          includeUserTokens: true,
          envVars: worker.launch.envVars,
          integrationEnv: worker.launch.integrationEnv,
          skills: worker.launch.skills,
          capabilities: worker.authority.capabilities,
          surfacedCapabilities: ["catalog:read"],
          integrationGrants: worker.authority.integrationGrants,
          integrationConnections: worker.authority.integrationConnections,
          network: worker.launch.profileNetwork,
          integrationPolicyJson: input.integrationPolicyJson,
          secrets: [],
          repos: [],
          apps: [],
        });
      }
      await tx.delete(task).where(inArray(task.id, [childIds.taskId, grandchildIds.taskId]));
      await tx.delete(profile).where(eq(profile.id, profileId));
    });
    expect(deps.harnessCatalog.listHarnesses).toHaveBeenCalledTimes(2);
    expect(deps.resolveUserToken).not.toHaveBeenCalled();
    expect(deps.resolveAllUserTokens).not.toHaveBeenCalled();
    child.session.integrationConnections[0].config.limited = false;
    child.session.integrationGrants[0].resourceConstraints.push("changed");
    child.session.capabilities.length = 0;
    child.session.workerLaunch.skills.push("changed");
    child.launchPolicy.network.allowHosts.push("other.example.test");
    expect(worker).toEqual(original);
  },
);

test("changes to the live child input leave both saved records intact", async () => {
  const { worker, deps } = await fixture("human");
  const { input, session, launchPolicy } = await prepareWorkerChild(worker, deps, {}, ids());
  const saved = structuredClone({ session, launchPolicy });
  input.integrationGrants![0].resourceConstraints.push("changed");
  input.integrationConnections![0].config.limited = false;
  input.surfacedCapabilities!.pop();
  expect({ session, launchPolicy }).toStrictEqual(saved);
});

test("only the live native input contains personal credentials", async () => {
  const { worker, deps } = await fixture("human");
  const { input, session, launchPolicy } = await prepareWorkerChild(worker, deps, { owner }, ids());
  expect(input.harnessEnv).toMatchObject({
    PERSONAL_TOKEN: "synthetic-personal",
    EXTRA: "synthetic-extra",
    ENGRAM_USER_NAME: owner.name,
  });
  expect(JSON.stringify({ session, launchPolicy })).not.toContain("synthetic-");
  expect(session.workerLaunch.effort).toBeNull();
  expect(launchPolicy).not.toHaveProperty("effort");
});

test("a row with a different reserved session ID cannot reuse the old digest", async () => {
  const { worker, deps } = await fixture("programmatic");
  const { session } = await prepareWorkerChild(worker, deps, {}, ids());
  const { role, sessionRoute: route, workerLaunch, ...columns } = session;
  const authority = { ...columns, route };
  await decodeWorkerLaunch(authority, workerLaunch);
  for (const change of [{ sessionId: "other" }, { integrationPrincipalId: "other" }]) {
    await expect(decodeWorkerLaunch({ ...authority, ...change }, workerLaunch)).rejects.toThrow(
      "Saved worker launch is invalid",
    );
  }
});

test("the child model override needs current permission", async () => {
  const { worker, deps } = await fixture("programmatic");
  await expect(prepareWorkerChild(worker, deps, { model: "denied" }, ids())).rejects.toMatchObject({
    code: Code.PermissionDenied,
  });
});

test("the task keeps the saved integration environment even without grants", async () => {
  const { worker, deps } = await fixture("programmatic");
  const authority = {
    ...worker.authority,
    integrationGrants: [],
    integrationConnections: [],
    capabilities: [],
  };
  authority.integrationSnapshotHash = integrationSnapshotHash(authority);
  const launch = { ...worker.launch, surfacedCapabilities: [] };
  const caller = await decodeWorkerLaunch(authority, {
    ...launch,
    digest: workerLaunchDigest(authority, launch),
  });
  const { input, launchPolicy } = await prepareWorkerChild(caller, deps, {}, ids());
  expect(input.harnessEnv).toMatchObject(launch.integrationEnv);
  expect(launchPolicy.integrationEnv).toEqual(launch.integrationEnv);
});
