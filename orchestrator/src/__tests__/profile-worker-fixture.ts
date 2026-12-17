import { afterAll, beforeAll, expect } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";

import { makeModelRouterStore } from "../db/model-routers.ts";
import { makeProfileStore } from "../db/profiles.ts";
import * as schema from "../db/schema.ts";
import type { CreateTaskDeps } from "../rpc/task-create.ts";

export const database = process.env.ORCHESTRATOR_DATABASE_URL;
export const lockControl = "SELECT singleton FROM session_route_rollout FOR NO KEY UPDATE NOWAIT";
export const profileNetwork: schema.ProfileNetwork = {
  default: "allow",
  allowHosts: [],
  allowHostPatterns: [],
};
export const limitedNetwork: schema.ProfileNetwork = {
  default: "deny",
  allowHosts: ["worker.example.test"],
  allowHostPatterns: [],
};
export const secrets: schema.ProfileSecret[] = [
  { ref: "example", envVar: "EXAMPLE", mode: "literal", allowHosts: [], allowHostPatterns: [] },
];

/** The observer uses a separate connection to check committed state and locks. */
export function profileWorkerFixture() {
  const name = `fresh_worker_${crypto.randomUUID().replaceAll("-", "")}`;
  let pool: Pool;
  let observer: PoolClient;

  beforeAll(async () => {
    if (!database) throw new Error("missing ORCHESTRATOR_DATABASE_URL");
    const url = new URL(database);
    url.searchParams.set("options", `-c search_path=${name} -c statement_timeout=5000`);
    pool = new Pool({ connectionString: url.toString(), connectionTimeoutMillis: 2000 });
    observer = await pool.connect();
    await observer.query(`CREATE SCHEMA ${name}`);
    expect((await observer.query("SELECT current_schema()")).rows).toEqual([
      { current_schema: name },
    ]);
    for (const table of [
      "session_route_rollout",
      "profile",
      "task",
      "task_session",
      "session_listeners",
      "session_app",
      "router_model",
      "router_model_policy",
      "integration_connection",
    ]) {
      await observer.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    }
    // LIKE omits the foreign key that removes workers on primary boot failure.
    await observer.query(
      "ALTER TABLE task_session ADD FOREIGN KEY (task_id) REFERENCES task(id) ON DELETE CASCADE",
    );
    await observer.query("INSERT INTO session_route_rollout VALUES (true, false, false, 0)");
    await drizzle(pool, { schema })
      .insert(schema.profile)
      .values({
        id: "profile",
        name: "Profile",
        imageId: "image",
        harness: "agent",
        envVars: { PROFILE_ONLY: "yes" },
        network: profileNetwork,
        secrets,
        apps: [{ name: "api", port: 8080 }],
      });
  });

  afterAll(async () => {
    try {
      await observer?.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
    } finally {
      observer?.release();
      await pool?.end();
    }
  });

  async function setMinimum(level: number, open = false) {
    const result = await observer.query(
      "UPDATE session_route_rollout SET active = $1, admission_open = $2, minimum_reader = $3",
      [level > 0, open, level],
    );
    expect(result.rowCount).toBe(1);
  }

  return async function reset() {
    await observer.query("TRUNCATE task, task_session, session_listeners, session_app");
    const db = drizzle(pool, { schema });
    const profiles = makeProfileStore(db);
    const calls: string[] = [];
    function reply<T>(name: string, value: T) {
      return async () => {
        calls.push(name);
        return structuredClone(value);
      };
    }
    const descriptor = {
      auth: { userEnv: "TOKEN" },
      routerProtocols: ["anthropic_messages"],
      models: [{ id: "model", default: true, env: {} }],
      modes: [{ id: "plan", default: true }],
      effort: [],
    };
    const deps: CreateTaskDeps = {
      modelRouters: makeModelRouterStore(db),
      orgSecret: {
        listSecrets: reply("router-key", { secrets: [{ name: "openrouter.api_key" }] }),
      },
      db,
      newTaskId: () => "task",
      newSessionId: () => "session",
      profiles: {
        ...profiles,
        async getActive(id) {
          calls.push("profile");
          return profiles.getActive(id);
        },
      },
      users: {
        getIdentity: reply("owner", null),
        getIdentities: reply("identities", new Map()),
      },
      images: {
        listEnabledImages: reply("images", { images: [{ id: "image", imageUri: "image-uri" }] }),
      },
      connectors: { list: reply("connectors", []) },
      harnessCatalog: {
        listHarnesses: reply("catalog", { harnesses: [{ name: "agent", descriptor }] }),
      },
      secrets: { get: reply("secret", "live-token"), getAll: reply("secrets", {}) },
      sessions: {
        async createSession(input) {
          calls.push("boot");
          if (!input.requestedSessionId) throw new Error("Missing session ID");
          return { sessionId: input.requestedSessionId };
        },
        async deleteSession() {
          calls.push("delete");
        },
      },
    };

    return { pool, observer, deps, calls, setMinimum };
  };
}

/** While a worker insert waits, readers can share the control but a writer must wait. */
export async function expectAdmissionLock(
  pool: Pool,
  observer: PoolClient,
  launch: () => Promise<unknown>,
  blockInsert: (blocker: PoolClient) => Promise<unknown>,
) {
  const blocker = await pool.connect();
  let pending;
  try {
    await blocker.query("BEGIN");
    await blockInsert(blocker);
    const { rows } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    pending = Promise.allSettled([launch()]);
    const deadline = performance.now() + 3000;
    while (true) {
      const waiting = await observer.query(
        `SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND query LIKE 'insert into "task_session"%'
           AND $1 = ANY(pg_blocking_pids(pid))`,
        [rows[0].pid],
      );
      if (waiting.rowCount) break;
      if (performance.now() >= deadline) throw new Error("Worker insert did not wait");
    }
    expect(
      (await observer.query("SELECT singleton FROM session_route_rollout FOR SHARE NOWAIT"))
        .rowCount,
    ).toBe(1);
    await expect(observer.query(lockControl)).rejects.toMatchObject({ code: "55P03" });
  } finally {
    try {
      await blocker.query("ROLLBACK");
    } finally {
      blocker.release();
    }
    if (pending) {
      const [result] = await pending;
      if (result.status === "rejected") throw result.reason;
    }
  }
}
