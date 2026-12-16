import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { getDb, getPool } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { readWorkerLaunch, type SessionRouteBinding } from "../db/session-routes.ts";
import { integrationSnapshotHash } from "../integrations/grants.ts";
import { workerLaunchDigest, type WorkerAuthority, type WorkerLaunch } from "../integrations/worker-launch.ts";
import { policyFor } from "./projections.ts";

const { DEFAULT_PROFILE_NETWORK, profile, task, taskSession } = schema;
const native = {
  version: 1, kind: "native", operation: "session", harness: "codex",
  policyRevision: "policy-a", modelId: null,
} satisfies SessionRouteBinding;
const routed = {
  version: 1, kind: "routed", operation: "session", harness: "codex",
  policyRevision: "policy-b", routerId: "openrouter", modelId: "a/Mixed:2",
  apiOperation: "responses", adapterVersion: "1",
  configurationRevision: "openrouter:v1:eu.openrouter.ai", protocol: "openai_responses",
} satisfies SessionRouteBinding;

const tasks: string[] = [];
const profiles: string[] = [];

async function newTask() {
  const id = crypto.randomUUID();
  await getDb().insert(task).values({ id, type: "chat", createdByUserId: "human" });
  tasks.push(id);
  return id;
}

afterAll(async () => {
  if (tasks.length) await getDb().delete(task).where(inArray(task.id, tasks));
  if (profiles.length) await getDb().delete(profile).where(inArray(profile.id, profiles));
});

async function record(taskId: string, sessionId: string, route: SessionRouteBinding) {
  const profileId = crypto.randomUUID();
  await getDb().insert(profile).values({ id: profileId, name: profileId, imageId: "image", harness: route.harness });
  profiles.push(profileId);
  const human = route.kind === "native";
  const connectionId = `connection-${sessionId}`;
  const snapshot = {
    profileId,
    integrationGrants: [{ connectionId, operation: "read", resourceConstraints: [sessionId] }],
    integrationConnections: [{
      id: connectionId, alias: connectionId, provider: "test", displayName: "Test", config: {},
    }],
  };
  const authority: WorkerAuthority = {
    taskId, sessionId, route, ...snapshot,
    integrationPrincipalId: human ? "human" : "automation",
    integrationSnapshotHash: integrationSnapshotHash(snapshot),
    capabilities: [`test:read@${sessionId}`],
  };
  const launch: WorkerLaunch = {
    version: 1, audience: human ? "human" : "programmatic",
    execution: human ? "interactive" : "unattended",
    imageUri: `image:${sessionId}`, effort: null, includeUserTokens: human,
    envVars: {}, skills: [sessionId], integrationEnv: {}, surfacedCapabilities: [],
    mcpServers: [], profileNetwork: DEFAULT_PROFILE_NETWORK, policy: policyFor([]),
  };
  const { route: sessionRoute, ...columns } = authority;
  const workerLaunch = { ...launch, digest: workerLaunchDigest(authority, launch) };
  return { row: { ...columns, role: "worker", sessionRoute, workerLaunch }, expected: { authority, launch } };
}

describe.skipIf(!process.env["ORCHESTRATOR_DATABASE_URL"])("saved worker launches", () => {
  test("reads both policies by the calling session after a role edit", async () => {
    const db = getDb();
    const first = await newTask();
    const second = await newTask();
    const a = await record(first, "a", native);
    const b = await record(first, "b", routed);
    const other = await record(second, "b", native);
    await db.insert(taskSession).values([a.row, b.row, other.row]);
    await db.update(taskSession).set({ role: "edited" }).where(
      and(eq(taskSession.taskId, first), eq(taskSession.sessionId, "b")),
    );

    const queries: string[] = [];
    const observed = drizzle(getPool(), { schema, logger: { logQuery: (query) => queries.push(query) } });
    expect(await readWorkerLaunch(first, "a", observed)).toStrictEqual(a.expected);
    expect(queries).toHaveLength(1);
    expect(await readWorkerLaunch(first, "b")).toStrictEqual(b.expected);
    expect(await readWorkerLaunch(second, "b")).toStrictEqual(other.expected);
    await expect(readWorkerLaunch(second, "a")).rejects.toThrow("Task session was not found");

    await db.update(taskSession).set({ sessionRoute: a.row.sessionRoute }).where(
      and(eq(taskSession.taskId, first), eq(taskSession.sessionId, "b")),
    );
    await expect(readWorkerLaunch(first, "b")).rejects.toThrow("Saved worker launch is invalid");
    await db.update(taskSession).set({ workerLaunch: b.row.workerLaunch }).where(
      and(eq(taskSession.taskId, first), eq(taskSession.sessionId, "a")),
    );
    await expect(readWorkerLaunch(first, "a")).rejects.toThrow("Saved worker launch is invalid");
  });

  test("two SQL nulls permit an old row without authority", async () => {
    const taskId = await newTask();
    await getDb().insert(taskSession).values({ taskId, sessionId: "old" });
    expect(await readWorkerLaunch(taskId, "old")).toBeNull();
  });

  const invalid = [
    ["missing launch", sql`worker_launch = NULL`],
    ["missing route", sql`session_route = NULL`],
    ["two JSON nulls", sql`session_route = 'null'::jsonb, worker_launch = 'null'::jsonb`],
    ["JSON null launch", sql`worker_launch = 'null'::jsonb`],
    ["JSON null and SQL null", sql`worker_launch = 'null'::jsonb, session_route = NULL`],
    ["string launch", sql`worker_launch = to_jsonb(worker_launch::text)`],
    ["string policy", sql`worker_launch = jsonb_set(worker_launch, '{policy}', to_jsonb((worker_launch->'policy')::text))`],
    ["string grants", sql`integration_grants = to_jsonb(integration_grants::text)`],
    ["string capabilities", sql`capabilities = to_jsonb(capabilities::text)`],
    ["string connections", sql`integration_connections = to_jsonb(integration_connections::text)`],
    ["future launch", sql`worker_launch = worker_launch || '{"version":2}'::jsonb`],
    ["rounded launch", sql`worker_launch = worker_launch || '{"version":1.00000000000000001}'::jsonb`],
    ["wrong snapshot hash", sql`integration_snapshot_hash = 'wrong'`],
    ["wrong digest", sql`worker_launch = worker_launch || '{"digest":"wrong"}'::jsonb`],
  ] as const;
  const invalidRoutes = [
    ["JSON null route", sql`session_route = 'null'::jsonb`],
    ["string route", sql`session_route = to_jsonb(session_route::text)`],
    ["future route", sql`session_route = session_route || '{"version":2}'::jsonb`],
    ["rounded route", sql`session_route = session_route || '{"version":1.00000000000000001}'::jsonb`],
  ] as const;

  for (const [cases, message] of [
    [invalid, "Saved worker launch is invalid"],
    [invalidRoutes, "Saved session route is invalid"],
  ] as const) {
    for (const [name, change] of cases) {
      test(`rejects ${name}`, async () => {
        const taskId = await newTask();
        const { row } = await record(taskId, "a", native);
        await getDb().insert(taskSession).values(row);
        await getDb().execute(sql`UPDATE task_session SET ${change} WHERE task_id = ${taskId}`);
        await expect(readWorkerLaunch(taskId, "a")).rejects.toThrow(new Error(message));
      });
    }
  }
});
