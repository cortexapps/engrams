import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { getDb, getPool } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { integrationSnapshotHash } from "../integrations/grants.ts";
import type { MintIdentity } from "../integrations/oidc.ts";
import { workerLaunchDigest, type WorkerAuthority, type WorkerLaunch } from "../integrations/worker-launch.ts";
import {
  makeConnectionCredentialBrokerRoute,
  type CredentialBrokerSessionStore,
} from "../routes/connection-credential-broker.ts";
import { policyFor } from "./projections.ts";

const { DEFAULT_PROFILE_NETWORK, profile, task, taskSession } = schema;
const profileId = crypto.randomUUID();
const connectionId = "db";
const snapshot = {
  profileId,
  integrationGrants: [{ connectionId, operation: "read", resourceConstraints: [] }],
  integrationConnections: [{
    id: connectionId, alias: "db", provider: "test", displayName: "Test", config: {},
    federated: {
      exchange: "token_exchange", tokenUrl: "https://issuer.example/token",
      audience: "test", scopes: [], subjectScope: "session",
    },
  }],
} satisfies Pick<WorkerAuthority, "profileId" | "integrationGrants" | "integrationConnections">;

function worker(
  taskId: string,
  sessionId: string,
  integrationPrincipalId: string | null,
  audience: WorkerLaunch["audience"] = "programmatic",
  grant = snapshot,
) {
  const authority: WorkerAuthority = {
    taskId, sessionId, ...grant, integrationPrincipalId,
    integrationSnapshotHash: integrationSnapshotHash(grant),
    capabilities: ["test:read"],
    route: {
      version: 1, kind: "native", operation: "session", harness: "codex",
      policyRevision: "policy-a", modelId: null,
    },
  };
  const launch: WorkerLaunch = {
    version: 1, audience, execution: audience === "human" ? "interactive" : "unattended",
    imageUri: "image", effort: null, includeUserTokens: audience === "human",
    envVars: {}, skills: [], integrationEnv: {}, surfacedCapabilities: [],
    mcpServers: [], profileNetwork: DEFAULT_PROFILE_NETWORK, policy: policyFor([]),
  };
  const { route: sessionRoute, ...columns } = authority;
  return {
    ...columns, sessionRoute,
    workerLaunch: { ...launch, digest: workerLaunchDigest(authority, launch) },
  };
}

function broker(sessions?: CredentialBrokerSessionStore) {
  const calls: MintIdentity[] = [];
  let queries = 0;
  const db = sessions ? drizzle.mock({ schema }) : drizzle(getPool(), {
    schema, logger: { logQuery: () => { queries++; } },
  });
  const app = makeConnectionCredentialBrokerRoute({
    db, sessions, bearer: "test", sessionStatus: async () => "active",
    now: () => new Date(0),
    federated: {
      async mint(_connection, identity) {
        calls.push(identity);
        return { token: `fake-${calls.length}`, expiresAt: new Date(600_000) };
      },
    },
  });
  return {
    calls,
    get queries() { return queries; },
    mint(sessionId: unknown, id: unknown = connectionId, purpose?: unknown) {
      return app.request("/internal/v1/integrations/credentials/mint", {
        method: "POST",
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        body: JSON.stringify({ sessionId, connectionId: id, purpose }),
      });
    },
  };
}

test("the broker rejects non-string identifiers before lookup", async () => {
  let lookups = 0;
  const { mint } = broker({ async get() { lookups++; return null; } });
  expect((await mint({})).status).toBe(400);
  expect((await mint("s", {})).status).toBe(400);
  expect((await mint("s", "db", ["api"])).status).toBe(400);
  expect(lookups).toBe(0);
});

test("a failed broker lookup is retryable and hides the database error", async () => {
  const { calls, mint } = broker({ async get() { throw new Error("lookup failed"); } });
  const response = await mint("missing");
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "connection credential mint failed" });
  expect(calls).toHaveLength(0);
});

test("punctuation cannot move a token between sessions and connections", async () => {
  const session = {
    ...snapshot, userId: null, principalId: "service",
    integrationGrants: [...snapshot.integrationGrants, { ...snapshot.integrationGrants[0], connectionId: "part:db" }],
    integrationConnections: [...snapshot.integrationConnections, { ...snapshot.integrationConnections[0], id: "part:db" }],
  };
  const { calls, mint } = broker({ async get() { return session; } });
  expect((await mint("s", "part:db")).status).toBe(200);
  expect((await mint("s:part", "db")).status).toBe(200);
  expect(calls.map((call) => call.sessionId)).toEqual(["s", "s:part"]);
});

describe.skipIf(!process.env["ORCHESTRATOR_DATABASE_URL"])("worker credentials", () => {
  const tasks: string[] = [];

  async function newTask(createdByUserId: string | null) {
    const id = crypto.randomUUID();
    await getDb().insert(task).values({ id, type: "chat", createdByUserId });
    tasks.push(id);
    return id;
  }

  beforeAll(async () => {
    await getDb().insert(profile).values({ id: profileId, name: profileId, imageId: "image", harness: "codex" });
  });

  afterAll(async () => {
    if (tasks.length) await getDb().delete(task).where(inArray(task.id, tasks));
    await getDb().delete(profile).where(eq(profile.id, profileId));
  });

  test("the broker uses the worker's principal", async () => {
    const db = getDb();
    const taskId = await newTask("creator");
    const ownerless = await newTask(null);
    const id = (name: string) => `${taskId}:${name}`;
    await db.insert(taskSession).values([
      worker(taskId, id("human"), "operator", "human"),
      worker(taskId, id("named"), "service"),
      worker(taskId, id("unnamed"), null),
      { taskId, sessionId: id("legacy"), ...snapshot },
      {
        taskId, sessionId: id("saved"), ...snapshot,
        integrationPrincipalId: "saved", integrationSnapshotHash: "old-format",
      },
      { taskId: ownerless, sessionId: id("ownerless"), ...snapshot },
    ]);
    await db.update(task).set({ createdByUserId: "new-owner" }).where(eq(task.id, taskId));
    const route = broker();
    for (const [name, userId] of [
      ["human", "operator"], ["named", "service"], ["unnamed", "automation"],
      ["legacy", "new-owner"], ["saved", "saved"], ["ownerless", "automation"],
    ]) {
      const response = await route.mint(id(name));
      expect(response.status).toBe(200);
      expect(route.calls.at(-1)?.sessionId).toBe(id(name));
      expect(route.calls.at(-1)?.userId).toBe(userId);
      expect(route.calls.at(-1)?.profileSnapshotId).toBe(integrationSnapshotHash(snapshot));
    }
    expect(route.calls).toHaveLength(6);
    expect(route.queries).toBe(6);

    await db.update(task).set({ createdByUserId: "next-owner" }).where(eq(task.id, taskId));
    expect((await route.mint(id("legacy"))).status).toBe(200);
    expect(route.calls.at(-1)?.userId).toBe("next-owner");
    expect((await route.mint(id("unnamed"))).status).toBe(200);
    expect(route.calls).toHaveLength(7);
  });

  test("several legacy grants can share one connection without changing the public hash", async () => {
    const taskId = await newTask("owner");
    const sessionId = crypto.randomUUID();
    const [connection] = snapshot.integrationConnections;
    const legacy = {
      profileId,
      integrationGrants: [
        ...snapshot.integrationGrants,
        { connectionId, operation: "write", resourceConstraints: [], authority: "write" },
        { connectionId: "other", operation: "read", resourceConstraints: [] },
      ],
      integrationConnections: [
        {
          ...connection, genericOidcIssuer: true,
          federated: { ...connection.federated, exchange: "client_assertion" as const, clientId: "test" },
        },
        { id: "other", alias: "other", provider: "test", displayName: "Test", config: {} },
      ],
    };
    await getDb().insert(taskSession).values({ taskId, sessionId, ...legacy });

    const { calls, mint } = broker();
    expect((await mint(sessionId)).status).toBe(200);
    expect(calls[0]?.profileSnapshotId).toBe(integrationSnapshotHash(legacy));
  });

  for (const [name, change] of [
    ["null connection", sql`integration_connections = '[null]'::jsonb`],
    ["null grant", sql`integration_grants = '[null]'::jsonb`],
    ["partial connection", sql`integration_connections = integration_connections || '[{}]'::jsonb`],
    ["partial grant", sql`integration_grants = integration_grants || '[{}]'::jsonb`],
    ["duplicate connection ID", sql`integration_connections = integration_connections ||
      jsonb_set(integration_connections, '{0,federated,audience}', '"other"')`],
    ["string issuer flag", sql`integration_connections =
      jsonb_set(integration_connections, '{0,genericOidcIssuer}', '"false"')`],
    ["client ID on a token exchange", sql`integration_connections =
      jsonb_set(integration_connections, '{0,federated,clientId}', '{}')`],
    ["null exchange", sql`integration_connections =
      jsonb_set(integration_connections, '{0,federated}', 'null')`],
    ["malformed URL on another connection", sql`integration_connections = integration_connections ||
      jsonb_set(jsonb_set(integration_connections, '{0,id}', '"other"'), '{0,federated,tokenUrl}', '"invalid"')`],
  ] as const) {
    test(`the broker denies a legacy snapshot containing a ${name}`, async () => {
      const db = getDb();
      const taskId = await newTask("owner");
      const sessionId = crypto.randomUUID();
      await db.insert(taskSession).values({ taskId, sessionId, ...snapshot });
      await db.execute(sql`UPDATE task_session SET ${change} WHERE task_id = ${taskId}`);

      const { calls, mint } = broker();
      const response = await mint(sessionId);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "forbidden" });
      expect(calls).toHaveLength(0);
    });
  }

  test("the broker checks the row before a cached token", async () => {
    const db = getDb();
    const taskId = await newTask("owner");
    const sessionId = crypto.randomUUID();
    const row = worker(taskId, sessionId, "service");
    await db.insert(taskSession).values(row);
    const { calls, mint } = broker();
    for (let i = 0; i < 2; i++) {
      const response = await mint(sessionId);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ token: "fake-1" });
    }
    expect(calls).toHaveLength(1);

    for (const change of [
      sql`worker_launch = NULL`,
      sql`session_route = NULL`,
      sql`worker_launch = 'null'::jsonb, session_route = 'null'::jsonb`,
      sql`integration_grants = to_jsonb(integration_grants::text)`,
      sql`integration_grants = jsonb_set(integration_grants, '{0,operation}', '"write"')`,
      sql`integration_snapshot_hash = 'wrong'`,
      sql`worker_launch = worker_launch || '{"digest":"wrong"}'::jsonb`,
    ]) {
      await db.execute(sql`UPDATE task_session SET ${change} WHERE task_id = ${taskId}`);
      const response = await mint(sessionId);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "forbidden" });
      await db.update(taskSession).set(row).where(eq(taskSession.taskId, taskId));
    }
    const second = await newTask("other");
    await db.insert(taskSession).values(worker(second, sessionId, "service"));
    expect((await mint(sessionId)).status).toBe(403);
    expect(calls).toHaveLength(1);

    await db.delete(taskSession).where(eq(taskSession.taskId, taskId));
    expect((await mint(sessionId)).status).toBe(200);
    expect(calls).toHaveLength(2);
    await db.update(taskSession).set(worker(second, sessionId, "replacement"))
      .where(eq(taskSession.taskId, second));
    expect((await mint(sessionId)).status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(calls.at(-1)?.userId).toBe("replacement");

    const changed = structuredClone(snapshot);
    changed.integrationConnections[0].federated.audience = "other";
    await db.update(taskSession).set(worker(second, sessionId, "replacement", "programmatic", changed))
      .where(eq(taskSession.taskId, second));
    expect((await mint(sessionId)).status).toBe(200);
    expect(calls).toHaveLength(4);
    expect(calls.at(-1)?.profileSnapshotId).toBe(integrationSnapshotHash(changed));
  });
});
