import { beforeEach, describe, expect, test } from "bun:test";
import { Code } from "@connectrpc/connect";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool, PoolClient } from "pg";

import { readWorkerLaunch } from "../db/session-routes.ts";
import {
  database,
  expectAdmissionLock,
  limitedNetwork,
  lockControl,
  profileNetwork,
  profileWorkerFixture,
  secrets,
} from "./profile-worker-fixture.ts";
import * as schema from "../db/schema.ts";
import {
  createSessionForExistingTask,
  createTaskWithSession,
  type CreateTaskDeps,
} from "../rpc/task-create.ts";

const denied = {
  code: Code.FailedPrecondition,
  rawMessage: "You cannot start a new session from a profile.",
};

describe.skipIf(!database)("fresh profile workers", () => {
  const reset = profileWorkerFixture();
  let pool: Pool;
  let observer: PoolClient;
  let setMinimum: Awaited<ReturnType<typeof reset>>["setMinimum"];

  for (const role of ["primary", "review"]) {
    describe(role, () => {
      const primary = role === "primary";
      let calls: string[];
      let deps: CreateTaskDeps;

      beforeEach(async () => {
        ({ pool, observer, setMinimum, deps, calls } = await reset());
        if (!primary) await deps.db.insert(schema.task).values({ id: "task", type: "review" });
        const { createSession } = deps.sessions;
        deps.sessions.createSession = async (input) => {
          expect(input.requestedSessionId).toBe("session");
          expect(input.prompt).toBeUndefined();
          expect(input.harnessMode).toBeUndefined();
          expect(input.harnessEnv?.PROFILE_ONLY).toBe(primary ? "yes" : undefined);
          await expectCommittedWorker();
          return createSession(input);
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
        expect(await readWorkerLaunch("task", "session", committed)).toBeNull();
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

      function launch(effort?: string) {
        const params = { effort, profileId: "profile", ownerUserId: "owner" };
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

      test("an unsupported minimum stops before any lookup", async () => {
        await setMinimum(3, true);
        await expect(launch()).rejects.toThrow("require a newer orchestrator");
        expect(calls).toEqual([]);
        await expectNoWrites();
      });

      test.each([
        [1, 2, true],
        [1, 2, false],
      ] as const)(
        "a change from level %i to %i (open = %p) during compilation stops all writes",
        async (from, to, open) => {
          await setMinimum(from, true);
          const { listHarnesses } = deps.harnessCatalog;
          deps.harnessCatalog.listHarnesses = async (request) => {
            await setMinimum(to, open);
            return listHarnesses(request);
          };
          await expect(launch()).rejects.toMatchObject(denied);
          expect(calls).toContain("catalog");
          await expectNoWrites();
        },
      );

      test("a failed worker insert rolls back task changes before boot", async () => {
        await setMinimum(1, true);
        await observer.query("ALTER TABLE task_session ADD CONSTRAINT reject_worker CHECK (false)");
        try {
          await expect(launch()).rejects.toMatchObject({ cause: { code: "23514" } });
          await expectNoWrites();
        } finally {
          await observer.query("ALTER TABLE task_session DROP CONSTRAINT reject_worker");
        }
      });

      test("a boot failure removes the committed worker and preserves the error", async () => {
        await setMinimum(1, true);
        const failure = new Error("Boot failed");
        const { createSession } = deps.sessions;
        deps.sessions.createSession = async (input) => {
          await createSession(input);
          throw failure;
        };
        await expect(launch()).rejects.toBe(failure);
        expect(calls.slice(-2)).toEqual(["boot", "delete"]);
        expect((await observer.query("SELECT * FROM task_session")).rowCount).toBe(0);
        expect((await observer.query("SELECT * FROM session_listeners")).rowCount).toBe(0);
        expect((await observer.query("SELECT * FROM task")).rowCount).toBe(primary ? 0 : 1);
      });

      test.each([0, 1])(
        "level %i commits the worker before boot and the listener after boot",
        async (level) => {
          await setMinimum(level);
          await launch("unknown");
          expect(calls.filter((call) => call === "secret")).toHaveLength(1);
          expect(calls.filter((call) => call === "boot")).toHaveLength(1);
          expect((await observer.query("SELECT session_id FROM session_listeners")).rows).toEqual([
            { session_id: "session" },
          ]);
        },
      );

      test("closing admission after commit keeps the worker and its listener", async () => {
        await setMinimum(1, true);
        const { createSession } = deps.sessions;
        deps.sessions.createSession = async (input) => {
          await setMinimum(2, false);
          return createSession(input);
        };
        await launch();
        expect((await observer.query("SELECT session_id FROM session_listeners")).rows).toEqual([
          { session_id: "session" },
        ]);
      });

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

      test.each([0, 1])(
        "the level %i control stays locked through the worker insert",
        async (level) => {
          await setMinimum(level, level === 1);
          await expectAdmissionLock(pool, observer, launch, (blocker) =>
            blocker.query("LOCK TABLE task_session IN SHARE MODE"),
          );
          expect(calls.filter((call) => call === "boot")).toHaveLength(1);
        },
        10_000,
      );
    });
  }
});
