import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Code } from "@connectrpc/connect";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";

import { makeProfileStore } from "../db/profiles.ts";
import * as schema from "../db/schema.ts";
import {
  createSessionForExistingTask,
  createTaskWithSession,
  type CreateTaskDeps,
} from "../rpc/task-create.ts";

const database = process.env.ORCHESTRATOR_DATABASE_URL;
const denied = {
  code: Code.FailedPrecondition,
  rawMessage: "You cannot start a new session from a profile.",
};
const lockControl = "SELECT singleton FROM session_route_rollout FOR NO KEY UPDATE NOWAIT";
const profileNetwork: schema.ProfileNetwork = {
  default: "allow",
  allowHosts: [],
  allowHostPatterns: [],
};
const limitedNetwork: schema.ProfileNetwork = {
  default: "deny",
  allowHosts: ["worker.example.test"],
  allowHostPatterns: [],
};
const secrets: schema.ProfileSecret[] = [
  { ref: "example", envVar: "EXAMPLE", mode: "literal", allowHosts: [], allowHostPatterns: [] },
];

describe.skipIf(!database)("fresh profile workers", () => {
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
    ]) {
      await observer.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    }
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

  for (const role of ["primary", "review"]) {
    describe(role, () => {
      const primary = role === "primary";
      let calls: string[];
      let deps: CreateTaskDeps;
      beforeEach(async () => {
        await observer.query("TRUNCATE task, task_session, session_listeners, session_app");
        const db = drizzle(pool, { schema });
        if (!primary) await db.insert(schema.task).values({ id: "task", type: "review" });
        const profiles = makeProfileStore(db);
        calls = [];
        deps = {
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
            async getIdentity() {
              calls.push("owner");
              return null;
            },
            async getIdentities() {
              calls.push("identities");
              return new Map();
            },
          },
          images: {
            async listEnabledImages() {
              calls.push("images");
              return { images: [{ id: "image", imageUri: "image-uri" }] };
            },
          },
          connectors: {
            async list() {
              calls.push("connectors");
              return [];
            },
          },
          harnessCatalog: {
            async listHarnesses() {
              calls.push("catalog");
              return {
                harnesses: [
                  {
                    name: "agent",
                    descriptor: {
                      auth: { userEnv: "TOKEN" },
                      models: [{ id: "model", default: true, env: {} }],
                      modes: [{ id: "plan", default: true }],
                      effort: [],
                    },
                  },
                ],
              };
            },
          },
          secrets: {
            async get() {
              calls.push("secret");
              return "token";
            },
            async getAll() {
              calls.push("secrets");
              return {};
            },
          },
          sessions: {
            async createSession(input) {
              calls.push("boot");
              expect(input.requestedSessionId).toBe("session");
              expect(input.prompt).toBeUndefined();
              expect(input.harnessMode).toBeUndefined();
              expect(input.harnessEnv?.PROFILE_ONLY).toBe(primary ? "yes" : undefined);
              await expectCommittedWorker();
              return { sessionId: "session" };
            },
            async deleteSession() {
              calls.push("delete");
            },
          },
        };
      });

      async function expectCommittedWorker() {
        expect((await observer.query(lockControl)).rowCount).toBe(1);
        const committed = drizzle(observer, { schema });
        const tasks = await committed.select().from(schema.task);
        expect(tasks).toHaveLength(1);
        expect(tasks[0].id).toBe("task");
        expect(tasks[0].launchPolicy?.network).toEqual(primary ? profileNetwork : limitedNetwork);
        expect(tasks[0].launchPolicy?.secrets).toEqual(primary ? secrets : []);
        expect(tasks[0].launchPolicy?.envVars).toEqual(primary ? { PROFILE_ONLY: "yes" } : {});
        const workers = await observer.query(
          `SELECT task_id, session_id, profile_id, integration_principal_id, role
                   FROM task_session WHERE session_route IS NULL AND worker_launch IS NULL`,
        );
        expect(workers.rows).toEqual([
          {
            task_id: "task",
            session_id: "session",
            profile_id: "profile",
            integration_principal_id: "owner",
            role,
          },
        ]);
        expect((await observer.query("SELECT * FROM session_app")).rowCount).toBe(primary ? 1 : 0);
        expect((await observer.query("SELECT * FROM session_listeners")).rowCount).toBe(0);
      }

      function launch() {
        const params = { profileId: "profile", ownerUserId: "owner" };
        return primary
          ? createTaskWithSession(deps, {
              ...params,
              type: "chat",
              prompt: "start",
              harnessMode: "plan",
              deferInitialPrompt: true,
            })
          : createSessionForExistingTask(deps, {
              ...params,
              taskId: "task",
              role,
              networkOverride: limitedNetwork,
              dropProfileSecretsAndEnv: true,
              registerListener: true,
            });
      }

      async function expectNoWrites() {
        expect((await observer.query("SELECT id, launch_policy FROM task")).rows).toEqual(
          primary ? [] : [{ id: "task", launch_policy: null }],
        );
        for (const table of ["task_session", "session_listeners", "session_app"]) {
          expect((await observer.query(`SELECT * FROM ${table}`)).rowCount).toBe(0);
        }
        expect(calls).not.toContain("boot");
        expect(calls).not.toContain("delete");
      }

      test.each([false, true])(
        "level 2 stops before any lookup with admission_open = %p",
        async (open) => {
          await setMinimum(2, open);
          await expect(launch()).rejects.toMatchObject(denied);
          expect(calls).toEqual([]);
          await expectNoWrites();
        },
      );

      test("a higher minimum during compilation stops all writes", async () => {
        await setMinimum(1, true);
        const { listHarnesses } = deps.harnessCatalog;
        deps.harnessCatalog.listHarnesses = async (request) => {
          await setMinimum(2, true);
          return listHarnesses(request);
        };
        await expect(launch()).rejects.toMatchObject(denied);
        expect(calls).toContain("catalog");
        await expectNoWrites();
      });

      test.each([0, 1])(
        "level %i commits the worker before boot and the listener after boot",
        async (level) => {
          await setMinimum(level);
          await launch();
          expect(calls.filter((call) => call === "boot")).toHaveLength(1);
          expect((await observer.query("SELECT session_id FROM session_listeners")).rows).toEqual([
            { session_id: "session" },
          ]);
        },
      );

      if (!primary) {
        test("a later worker keeps the first launch policy", async () => {
          await setMinimum(1, true);
          await launch();
          const saved = await observer.query("SELECT launch_policy FROM task");
          deps.newSessionId = () => "later";
          deps.sessions.createSession = async () => ({ sessionId: "later" });
          await createSessionForExistingTask(deps, {
            taskId: "task",
            profileId: "profile",
            ownerUserId: "owner",
            role: "later",
          });
          expect((await observer.query("SELECT launch_policy FROM task")).rows).toEqual(saved.rows);
          expect((await observer.query("SELECT * FROM task_session")).rowCount).toBe(2);
        });
      }

      test("the control stays locked through the worker insert", async () => {
        await setMinimum(1, true);
        const blocker = await pool.connect();
        let pending;
        try {
          await blocker.query("BEGIN");
          await blocker.query("LOCK TABLE task_session IN SHARE MODE");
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
        expect(calls.filter((call) => call === "boot")).toHaveLength(1);
      }, 10_000);
    });
  }
});
