import { expect, test } from "bun:test";
import { and, eq, getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";

import * as schema from "../db/schema.ts";
import { integrationSnapshotHash } from "../integrations/grants.ts";
import type { WorkerAuthority, WorkerLaunch } from "../integrations/worker-launch.ts";

const { task, taskSession } = schema;
const { SESSION_ROUTE_PHASE: phase, SESSION_ROUTE_SCHEMA: namespace, ORCHESTRATOR_DATABASE_URL } = process.env;
const taskId = "t-1";
const primary = "s-1";
const worker = "s-2";
const third = "s-3";

function snapshot(sessionId: string) {
  const connectionId = `connection-${sessionId}`;
  const access = {
    profileId: `profile-${sessionId}`,
    integrationGrants: [{ connectionId, operation: "read", resourceConstraints: [sessionId] }],
    integrationConnections: [{
      id: connectionId, alias: connectionId, provider: "test", displayName: connectionId, config: {},
    }],
  };
  return {
    taskId, sessionId, ...access,
    capabilities: [`test:read@${sessionId}`],
    integrationPrincipalId: `principal-${sessionId}`,
    integrationSnapshotHash: integrationSnapshotHash(access),
  };
}

function session(sessionId: string, role: string) {
  return { ...snapshot(sessionId), role };
}

const native = {
  version: 1, kind: "native", operation: "session", harness: "codex",
  policyRevision: "policy-a", modelId: null,
} as const;
const routed = {
  version: 1, kind: "routed", operation: "session", harness: "codex",
  policyRevision: "policy-b", routerId: "openrouter", modelId: "a/Mixed:2",
  apiOperation: "responses", adapterVersion: "1",
  configurationRevision: "openrouter:v1:eu.openrouter.ai", protocol: "openai_responses",
} as const;

test.skipIf(phase === undefined && namespace === undefined)("session route rollback", async () => {
  if (!namespace || !/^session_route_test_[0-9a-f]{32}$/.test(namespace)) {
    throw new Error("invalid session route schema");
  }
  if (!phase || !["seed", "upgrade", "edit", "rollback", "recover"].includes(phase)) {
    throw new Error("invalid session route phase");
  }
  if (!ORCHESTRATOR_DATABASE_URL) throw new Error("missing ORCHESTRATOR_DATABASE_URL");

  const candidate = phase === "upgrade" || phase === "recover";
  const columns = Object.values(getTableColumns(taskSession));
  expect(columns.some((column) => column.name === "session_route")).toBe(candidate);
  expect(columns.some((column) => column.name === "worker_launch")).toBe(candidate);
  expect(await Bun.file(new URL("../db/session-routes.ts", import.meta.url)).exists()).toBe(candidate);

  const client = new Client({ connectionString: ORCHESTRATOR_DATABASE_URL });
  const db = drizzle(client, { schema });

  async function checkSessions(...roles: string[]) {
    const rows = await db.select().from(taskSession).orderBy(taskSession.sessionId);
    const ids = [primary, worker, third];
    expect(rows).toEqual(roles.map((role, i) => expect.objectContaining(session(ids[i], role))));
  }

  async function updateRole(sessionId: string, role: string) {
    await db.update(taskSession).set({ role }).where(
      and(eq(taskSession.taskId, taskId), eq(taskSession.sessionId, sessionId)),
    );
  }

  try {
    await client.connect();
    await client.query("SELECT pg_catalog.set_config('search_path', $1, false)", [namespace]);
    const path = await client.query("SELECT current_schema AS name, current_setting('search_path') AS path");
    expect(path.rows).toEqual([{ name: namespace, path: namespace }]);

    switch (phase) {
      case "seed": {
        const column = await client.query(`
          SELECT column_name FROM information_schema.columns
          WHERE table_schema = current_schema AND table_name = 'task_session' AND column_name IN ('session_route', 'worker_launch')
        `);
        expect(column.rows).toEqual([]);
        await db.insert(task).values({ id: taskId, type: "chat" });
        await db.insert(taskSession).values([session(primary, "primary"), session(worker, "worker")]);
        await checkSessions("primary", "worker");
        break;
      }
      case "edit":
        await checkSessions("primary", "worker");
        await db.insert(taskSession).values(session(third, "third"));
        await updateRole(primary, "edited");
        break;
      case "rollback":
        await checkSessions("edited", "worker", "third");
        await updateRole(worker, "rolled-back");
        break;
      case "upgrade":
      case "recover": {
        const { readSessionRoute, readWorkerLaunch } = await import("../db/session-routes.ts");
        const { workerLaunchDigest } = await import("../integrations/worker-launch.ts");
        const { policyFor } = await import("./projections.ts");
        if (phase === "upgrade") {
          const routes = Bun.file(new URL("../../drizzle/0109_task_session_route.sql", import.meta.url));
          await client.query(await routes.text());
          expect(await readSessionRoute(taskId, primary, db)).toBeNull();
          expect(await readSessionRoute(taskId, worker, db)).toBeNull();
          // PostgreSQL reports an undefined column until the second migration runs.
          await expect(readWorkerLaunch(taskId, worker, db)).rejects.toMatchObject({ cause: { code: "42703" } });
          const launches = Bun.file(new URL("../../drizzle/0110_task_session_worker_launch.sql", import.meta.url));
          await client.query(await launches.text());
        } else {
          await checkSessions("edited", "rolled-back", "third");
          expect(await readSessionRoute(taskId, third, db)).toBeNull();
          expect(await readWorkerLaunch(taskId, third, db)).toBeNull();
        }
        for (const [id, route] of [[primary, native], [worker, routed]] as const) {
          const authority: WorkerAuthority = { ...snapshot(id), route };
          const launch: WorkerLaunch = {
            version: 1, audience: "human", execution: "interactive",
            imageUri: `image:${id}`, effort: null, includeUserTokens: false,
            envVars: {}, skills: [id], integrationEnv: {}, surfacedCapabilities: [],
            mcpServers: [], profileNetwork: schema.DEFAULT_PROFILE_NETWORK, policy: policyFor([]),
          };
          if (phase === "upgrade") {
            expect(await readWorkerLaunch(taskId, id, db)).toBeNull();
            const saved = { ...launch, digest: workerLaunchDigest(authority, launch) };
            await client.query(
              "UPDATE task_session SET session_route = $1, worker_launch = $2 WHERE task_id = $3 AND session_id = $4",
              [route, saved, taskId, id],
            );
          }
          expect(await readSessionRoute(taskId, id, db)).toEqual(route);
          expect(await readWorkerLaunch(taskId, id, db)).toStrictEqual({ authority, launch });
        }
        break;
      }
    }
  } finally {
    await client.end();
  }
  console.log(`session-route ${phase} passed`);
});
