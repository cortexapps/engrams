import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";

import { expectAdmissionLock } from "../../__tests__/profile-worker-fixture.ts";
import { config } from "../../config.ts";
import {
  harnessCatalog,
  oauthCredential,
  orgSecret,
  sessions,
} from "../../control-plane/client.ts";
import * as dbClient from "../../db/client.ts";
import * as schema from "../../db/schema.ts";
import {
  automation,
  automationRun,
  automationSession,
  coordinationOperation,
  integrationConnection,
  profile,
  routerModel,
  routerModelPolicy,
  sessionListener,
  task,
  taskSession,
  user,
} from "../../db/schema.ts";
import { spawnParent } from "../../db/spawn-session.ts";
import { readWorkerLaunch } from "../../db/session-routes.ts";
import { ListHarnessesResponseSchema } from "../../gen/engram/app/v1/harness_pb.ts";
import { ListCredentialsResponseSchema } from "../../gen/engram/app/v1/oauth_pb.ts";
import { ListSecretsResponseSchema } from "../../gen/engram/app/v1/org_secret_pb.ts";
import {
  CopyFilesResponseSchema,
  CreateSessionResponseSchema,
  GetSessionResponseSchema,
  SendPromptResponseSchema,
} from "../../gen/engram/app/v1/session_pb.ts";
import { encodeWorkerSession } from "../../integrations/worker-launch.ts";
import { registerCoordinationTools } from "../coordination.ts";
import { createToolRegistry } from "../registry.ts";
import { catalogWorker, network } from "./catalog-worker.ts";

const registry = createToolRegistry();
registerCoordinationTools(registry);
const root = crypto.randomUUID();
const first = crypto.randomUUID();
const unknown = crypto.randomUUID();
const caller = crypto.randomUUID();
const creator = crypto.randomUUID();
const member = crypto.randomUUID();
const profileId = crypto.randomUUID();
const original = crypto.randomUUID();
const selected = crypto.randomUUID();
const connection = {
  id: crypto.randomUUID(),
  alias: crypto.randomUUID(),
  provider: "catalog",
  displayName: "Catalog",
  config: {},
};
const args = {
  task_name: "child",
  message: "work",
  idempotency_key: "key",
  file_paths: ["/tmp/input"],
};
const parent = { taskId: root, sessionId: caller };
const pair = eq(taskSession.sessionId, caller);
const legacy = { sessionRoute: null, workerLaunch: null };
const key = eq(coordinationOperation.callerSessionId, caller);

type Caller = { taskId?: string; sessionId: string };
type SpawnOptions = Partial<typeof args> & {
  model_override?: string;
  harness_override?: string;
  effort_override?: string;
};

async function call(name: string, request: unknown, ids: Caller = parent) {
  const tool = registry.get(name);
  if (tool?.handling !== "handled") throw new Error(`Missing handler for ${name}`);
  return tool.handler(
    {
      ...ids,
      userId: creator,
      capabilities: [],
      toolName: tool.name,
      toolCallId: crypto.randomUUID(),
    },
    tool.input.parse(request),
  );
}

function spawn(request: SpawnOptions = {}, ids?: Caller) {
  return call("spawn_session", { ...args, ...request }, ids);
}

function worker(sessionId: string, integrationPrincipalId: string | null) {
  const { authority, launch } = catalogWorker(
    { taskId: root, sessionId, profileId, integrationPrincipalId },
    connection,
    integrationPrincipalId ? null : original,
    integrationPrincipalId ? ["read", "write"] : ["read"],
  );
  return encodeWorkerSession(authority, launch, "worker");
}

const catalog = create(ListHarnessesResponseSchema, {
  harnesses: ["agent", "other"].map((name) => ({
    name,
    descriptor: {
      auth: { userOauth: { provider: "account" } },
      models: [{ id: "native", default: true }],
      routerProtocols: ["anthropic_messages"],
      effort: [{ id: "high", env: { EFFORT: "high" } }],
    },
  })),
});
const live = (id: string, status = "active") =>
  create(GetSessionResponseSchema, { session: { id, status } });
const absent = new ConnectError("missing", Code.NotFound);
const failure = new Error("synthetic private payload");

function clients() {
  const events: string[] = [];
  return {
    events,
    harness: spyOn(harnessCatalog, "listHarnesses").mockResolvedValue(catalog),
    secrets: spyOn(orgSecret, "listSecrets").mockResolvedValue(
      create(ListSecretsResponseSchema, { secrets: [{ name: "openrouter.api_key" }] }),
    ),
    credentials: spyOn(oauthCredential, "listCredentials").mockResolvedValue(
      create(ListCredentialsResponseSchema, {
        credentials: [{ provider: "account", connected: true }],
      }),
    ),
    create: spyOn(sessions, "createSession").mockImplementation(async ({ requestedSessionId }) =>
      create(CreateSessionResponseSchema, { sessionId: requestedSessionId }),
    ),
    get: spyOn(sessions, "getSession").mockRejectedValue(absent),
    copy: spyOn(sessions, "copyFiles").mockImplementation(async () => {
      events.push("copy");
      return create(CopyFilesResponseSchema);
    }),
    prompt: spyOn(sessions, "sendPrompt").mockImplementation(async () => {
      events.push("prompt");
      return create(SendPromptResponseSchema);
    }),
  };
}

const database = process.env.ORCHESTRATOR_DATABASE_URL;

describe.skipIf(!database)("spawn from a saved worker", () => {
  const name = `spawn_worker_${crypto.randomUUID().replaceAll("-", "")}`;
  let db: ReturnType<typeof dbClient.getDb>;
  let pool: Pool;
  let writer: PoolClient;
  let restoreDb: () => void;
  let api: ReturnType<typeof clients>;

  beforeAll(async () => {
    if (!database) throw new Error("missing ORCHESTRATOR_DATABASE_URL");
    const url = new URL(database);
    url.searchParams.set("options", `-c search_path=${name},public`);
    pool = new Pool({ connectionString: url.toString() });
    // Keep the writer separate from the transactions that inspect the reservation.
    writer = await pool.connect();
    await writer.query("SET lock_timeout = '1s'");
    await writer.query(`CREATE SCHEMA ${name}`);
    expect((await writer.query("SELECT current_schema()")).rows).toEqual([
      { current_schema: name },
    ]);
    await writer.query(
      `CREATE TABLE ${name}.session_route_rollout (LIKE public.session_route_rollout INCLUDING ALL)`,
    );
    await writer.query(
      `INSERT INTO ${name}.session_route_rollout (singleton, active, admission_open, minimum_reader)
       VALUES (true, true, true, 1)`,
    );
    db = drizzle(pool, { schema });
    expect((await db.execute(sql`SELECT current_schema()`)).rows).toEqual([
      { current_schema: name },
    ]);
    const factory = spyOn(dbClient, "getDb").mockReturnValue(db);
    restoreDb = () => factory.mockRestore();
  });

  afterAll(async () => {
    restoreDb?.();
    try {
      await writer?.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
    } finally {
      writer?.release();
      await pool?.end();
    }
  });

  async function reservation(sessionId: string = caller) {
    const [row] = await db
      .select()
      .from(coordinationOperation)
      .where(eq(coordinationOperation.callerSessionId, sessionId));
    if (!row?.reservedSessionId || !row.reservedTaskId || !row.promptId)
      throw new Error("Expected a reservation");
    return {
      taskId: row.reservedTaskId,
      sessionId: row.reservedSessionId,
      promptId: row.promptId,
      row,
    };
  }

  function enable(modelId: string, enabled: boolean) {
    return db
      .update(routerModelPolicy)
      .set({ enabled })
      .where(eq(routerModelPolicy.modelId, modelId));
  }

  function enableConnection(enabled: boolean) {
    return db
      .update(integrationConnection)
      .set({ enabled })
      .where(eq(integrationConnection.id, connection.id));
  }

  async function setAdmission(open: boolean) {
    const result = await writer.query(
      `UPDATE ${name}.session_route_rollout SET admission_open = $1`,
      [open],
    );
    expect(result.rowCount).toBe(1);
  }

  beforeEach(async () => {
    await setAdmission(true);
    api = clients();
    await db
      .insert(profile)
      .values({ id: profileId, name: profileId, imageId: "image", harness: "agent" });
    await db.insert(user).values(
      [creator, member].map((id) => ({
        id,
        name: id,
        email: id + "@example.test",
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    );
    await db.insert(integrationConnection).values({ ...connection, enabled: true });
    const models = [original, selected].map((modelId) => ({ routerId: "openrouter", modelId }));
    await db.insert(routerModel).values(
      models.map((model) => ({
        ...model,
        canonicalSlug: model.modelId,
        name: model.modelId,
        supportedParameters: ["reasoning"],
      })),
    );
    await db.insert(routerModelPolicy).values(models.map((model) => ({ ...model, enabled: true })));
    const native = worker(first, creator);
    await db.insert(task).values({
      id: root,
      type: "chat",
      createdByUserId: creator,
      rootTaskId: root,
      launchPolicy: {
        version: 1,
        profileId,
        harness: "agent",
        imageUri: "image:owner",
        model: "native",
        includeUserTokens: false,
        envVars: {},
        skills: [],
        integrationEnv: {},
        integrationGrants: native.integrationGrants,
        integrationConnections: [connection],
        capabilities: native.capabilities,
        network: native.workerLaunch.profileNetwork,
        integrationPolicyJson: JSON.stringify(native.workerLaunch.policy),
        secrets: [],
        repos: [],
        apps: [],
      },
    });
    await db.insert(taskSession).values([native, worker(caller, null)]);
  });

  afterEach(async () => {
    const { events, ...spies } = api;
    for (const spy of Object.values(spies)) spy.mockRestore();
    const children = await db
      .select({ id: taskSession.sessionId })
      .from(taskSession)
      .innerJoin(task, eq(taskSession.taskId, task.id))
      .where(eq(task.rootTaskId, root));
    const sessionIds = [caller, first, unknown, ...children.map((c) => c.id)];
    const removed = await db
      .delete(coordinationOperation)
      .where(inArray(coordinationOperation.callerSessionId, sessionIds))
      .returning({ id: coordinationOperation.reservedSessionId });
    for (const { id } of removed) if (id) sessionIds.push(id);
    await db.delete(sessionListener).where(inArray(sessionListener.sessionId, sessionIds));
    await db.delete(automation).where(eq(automation.id, root));
    await db.delete(task).where(or(eq(task.rootTaskId, root), eq(task.id, member)));
    await db.delete(profile).where(eq(profile.id, profileId));
    await db
      .delete(integrationConnection)
      .where(inArray(integrationConnection.id, [connection.id, root]));
    await db.delete(routerModel).where(inArray(routerModel.modelId, [original, selected]));
    await db.delete(user).where(inArray(user.id, [creator, member]));
  });

  test("one locked read identifies the caller and its saved launch", async () => {
    const queries: string[] = [];
    const observed = drizzle(pool, { schema, logger: { logQuery: (q) => queries.push(q) } });
    const { worker } = await spawnParent(parent, observed);
    expect(worker?.authority).toMatchObject(parent);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("for share");
  });

  async function expectAbsent(taskId: string, sessionId: string) {
    expect(await db.select().from(task).where(eq(task.id, taskId))).toHaveLength(0);
    expect(
      await db.select().from(taskSession).where(eq(taskSession.sessionId, sessionId)),
    ).toHaveLength(0);
  }

  async function failLaunch(stage: "create" | "copy", request: SpawnOptions = {}) {
    api[stage].mockRejectedValueOnce(failure);
    await expect(spawn(request)).rejects.toThrow("Child session launch failed");
    return reservation();
  }

  async function expectNoChild() {
    const { taskId, sessionId, row } = await reservation();
    expect(row).toMatchObject({
      status: "failed",
      result: null,
      error: "Child session launch failed",
    });
    await expectAbsent(taskId, sessionId);
    expect(api.get).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
    expect(api.copy).not.toHaveBeenCalled();
    expect(api.prompt).not.toHaveBeenCalled();
  }

  const closed = { code: Code.FailedPrecondition, rawMessage: "Child session launch failed" };

  async function expectClosedAdmission(request: SpawnOptions) {
    await setAdmission(false);
    await expect(spawn(request)).rejects.toMatchObject(closed);
    expect(api.harness).not.toHaveBeenCalled();
    expect(api.secrets).not.toHaveBeenCalled();
    expect(api.credentials).not.toHaveBeenCalled();
    await expectNoChild();
  }

  test.each(["inherited", "explicit"])("closed admission stops an %s route", async (source) => {
    await expectClosedAdmission(source === "explicit" ? { model_override: selected } : {});
  });

  test("closure during preparation prevents commit", async () => {
    api.harness.mockImplementationOnce(async () => {
      await setAdmission(false);
      return catalog;
    });
    await expect(spawn()).rejects.toMatchObject(closed);
    expect(api.harness).toHaveBeenCalledTimes(1);
    await expectNoChild();
  });

  test("admission cannot close during a child insert", async () => {
    // The task_session foreign key check waits for this profile row.
    await expectAdmissionLock(pool, writer, spawn, async (blocker) => {
      const result = await blocker.query("SELECT id FROM profile WHERE id = $1 FOR UPDATE", [
        profileId,
      ]);
      expect(result.rowCount).toBe(1);
    });
    await setAdmission(false);
    const { row } = await reservation();
    expect(await spawn()).toEqual(row.result);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.prompt).toHaveBeenCalledTimes(1);
  });

  test("a committed retry and completed replay survive closure", async () => {
    const { sessionId, promptId } = await failLaunch("create");
    await setAdmission(false);
    api.get.mockResolvedValue(live(sessionId));
    expect(await spawn()).toEqual({ session_id: sessionId, canonical_task_name: "child" });
    expect(await spawn()).toEqual((await reservation()).row.result);
    expect(api.harness).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.events).toEqual(["copy", "prompt"]);
    expect(api.prompt.mock.calls.map(([input]) => input.promptId)).toEqual([promptId]);
  });

  test("the calling session owns the child and grandchild before boot", async () => {
    await db.insert(automation).values({ id: root, name: root });
    await db.insert(automationRun).values({
      id: root,
      automationId: root,
      trigger: { source: "manual", receivedAt: new Date().toISOString() },
    });
    await db.insert(automationSession).values({ sessionId: caller, runId: root, blockId: "work" });
    let source: string = caller;
    api.create.mockImplementation(async (input) => {
      const ids = await reservation(source);
      expect(input.requestedSessionId).toBe(ids.sessionId);
      const child = await readWorkerLaunch(ids.taskId, ids.sessionId);
      expect(child?.authority).toMatchObject({
        integrationPrincipalId: null,
        capabilities: ["catalog:read"],
        integrationConnections: [connection],
        route: { modelId: selected, harness: "other", routerId: "openrouter" },
      });
      expect(child?.launch).toMatchObject({
        audience: "programmatic",
        effort: "high",
        profileNetwork: network,
      });
      expect(await db.select().from(task).where(eq(task.id, ids.taskId))).toMatchObject([
        {
          type: "subsession",
          createdByUserId: creator,
          spawningSessionId: source,
          rootTaskId: root,
          launchPolicy: {
            model: selected,
            harness: "other",
            network,
            capabilities: ["catalog:read"],
          },
        },
      ]);
      expect(
        await db
          .select()
          .from(automationSession)
          .where(eq(automationSession.sessionId, ids.sessionId)),
      ).toMatchObject([{ role: "child", runId: root, keep: true }]);
      expect(input).toMatchObject({
        imageUri: "image:worker",
        harnessEnv: { ENGRAM_MODEL_ROUTER_MODEL: selected, EFFORT: "high" },
      });
      expect(input.harnessEnv).not.toHaveProperty("ENGRAM_USER_NAME");
      expect(input.harnessEnv).not.toHaveProperty("ENGRAM_USER_EMAIL");
      expect(input).not.toHaveProperty("workerLaunch");
      expect(input.prompt).toBeUndefined();
      expect(JSON.parse(input.integrationPolicyJson!)).toMatchObject({
        secrets: [{ env_var: "ENGRAM_MODEL_ROUTER_API_KEY", mode: "broker" }],
        network: { allow_hosts: ["worker.example.test", "openrouter.ai"] },
      });
      source = ids.sessionId;
      return create(CreateSessionResponseSchema, { sessionId: source });
    });
    await spawn({
      model_override: selected,
      effort_override: "high",
      harness_override: "other",
    });
    const child = await reservation();
    await enable(original, false);
    expect(await spawn({}, child)).toEqual({
      session_id: source,
      canonical_task_name: "child/child",
    });
    expect(api.create).toHaveBeenCalledTimes(2);
    expect(api.credentials).not.toHaveBeenCalled();
    expect(api.events).toEqual(["copy", "prompt", "copy", "prompt"]);
  });

  test.each([false, null])(
    "a human worker uses its own account and git identity with banned = %j",
    async (banned) => {
      await db.update(user).set({ banned }).where(eq(user.id, member));
      await db.update(taskSession).set(worker(caller, member)).where(pair);
      await spawn();
      expect(api.credentials.mock.calls[0][0].subject?.id).toBe(member);
      expect(api.create.mock.calls[0][0]).toMatchObject({
        oauthCredential: { subject: { id: member } },
        harnessEnv: { ENGRAM_USER_NAME: member },
      });
    },
  );

  for (const stage of ["initial launch", "pre-boot retry"]) {
    test.each(["service", "missing", "banned"])(`a %s account blocks ${stage}`, async (account) => {
      await db.update(taskSession).set(worker(caller, member)).where(pair);
      const retry = stage === "pre-boot retry";
      if (retry) await failLaunch("create");
      const identity = eq(user.id, member);
      if (account === "missing") await db.delete(user).where(identity);
      else {
        const change =
          account === "banned" ? { banned: true } : { email: `apikey+${member}@service.local` };
        await db.update(user).set(change).where(identity);
      }
      await expect(spawn()).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(api.credentials).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(api.create).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(api.events).toEqual([]);
    });
  }

  test("a legacy caller keeps the task snapshot and two SQL nulls during closure", async () => {
    await setAdmission(false);
    await db.update(taskSession).set(legacy).where(pair);
    await enableConnection(false);
    await spawn();
    const { sessionId } = await reservation();
    expect(api.create.mock.calls[0][0]).toMatchObject({
      imageUri: "image:owner",
      harnessEnv: { ENGRAM_USER_NAME: creator },
    });
    expect(
      await db
        .select()
        .from(taskSession)
        .where(
          and(
            eq(taskSession.sessionId, sessionId),
            isNull(taskSession.sessionRoute),
            isNull(taskSession.workerLaunch),
          ),
        ),
    ).toHaveLength(1);
  });

  const identityError = /^Cannot identify the task for this session$/;
  test("only a unique caller can reserve a child", async () => {
    await db.insert(task).values({ id: member, type: "chat" });
    for (const ids of [
      { sessionId: caller },
      { ...parent, taskId: "" },
      { ...parent, sessionId: unknown },
      { ...parent, taskId: member },
    ]) {
      await expect(spawn({}, ids)).rejects.toThrow(identityError);
    }
    await db.insert(taskSession).values({ taskId: member, sessionId: caller });
    await expect(spawn()).rejects.toThrow(identityError);
    await db.delete(taskSession).where(pair);
    await expect(spawn()).rejects.toThrow(identityError);
    await expectNoReservation();
  });

  async function expectNoReservation() {
    const callers = inArray(coordinationOperation.callerSessionId, [first, caller, unknown]);
    expect(await db.select().from(coordinationOperation).where(callers)).toEqual([]);
    expect(api.harness).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
    expect(api.events).toEqual([]);
  }

  test("a historical result survives without a child only for a unique legacy caller", async () => {
    await db.update(task).set({ launchPolicy: null }).where(eq(task.id, root));
    await db.update(taskSession).set(legacy).where(eq(taskSession.taskId, root));
    await db.insert(task).values({ id: member, type: "chat" });
    await db.insert(taskSession).values({ taskId: member, sessionId: first });
    await expect(spawn({}, { taskId: root, sessionId: first })).rejects.toThrow(identityError);
    await expectNoReservation();
    const error = "tasks created before launch-policy snapshots cannot spawn children";
    await expect(spawn()).rejects.toThrow(error);
    const { sessionId, row } = await reservation();
    expect(row).toMatchObject({ status: "failed", error });
    const result = { session_id: sessionId, canonical_task_name: args.task_name };
    const [before] = await db
      .update(coordinationOperation)
      .set({ status: "complete", result, error: null })
      .where(key)
      .returning();
    await db.insert(taskSession).values({ taskId: member, sessionId: caller });
    await expect(spawn()).rejects.toThrow(identityError);
    expect(await db.select().from(coordinationOperation).where(key)).toEqual([before]);
    await db.delete(task).where(eq(task.id, member));
    expect(await spawn()).toEqual(result);
    await expect(spawn({ message: "different" })).rejects.toThrow(
      "idempotency key was already used with different arguments",
    );
  });

  test("an invalid worker cannot reserve or use a session", async () => {
    await db.delete(taskSession).where(pair);
    const row = worker(caller, null);
    for (const patch of [
      { workerLaunch: null },
      { sessionRoute: null },
      { workerLaunch: sql`'null'::jsonb`, sessionRoute: null },
      { capabilities: [] },
    ]) {
      await db.insert(taskSession).values({ ...row, ...patch });
      await expect(spawn()).rejects.toThrow();
      await db.delete(taskSession).where(pair);
    }
    await expectNoReservation();
  });

  test("current policy, credentials, connections and host must permit a new child", async () => {
    await enable(original, false);
    await expect(spawn()).rejects.toMatchObject({ code: Code.PermissionDenied });
    await enable(original, true);
    api.secrets.mockResolvedValueOnce(create(ListSecretsResponseSchema));
    await expect(spawn()).rejects.toThrow();
    await enableConnection(false);
    await expect(spawn()).rejects.toThrow("Child session launch failed");
    await enableConnection(true);
    await db.insert(integrationConnection).values({
      id: root,
      provider: "openrouter",
      alias: root,
      displayName: "Other host",
      isDefault: true,
      enabled: true,
      config: { settings: { api_host: "us.openrouter.ai" } },
    });
    await expect(spawn()).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(api.create).not.toHaveBeenCalled();
    expect(api.events).toEqual([]);
  });

  test("a message can reuse a spawn key without changing either result", async () => {
    const child = await spawn();
    const { sessionId } = await reservation();
    const message = {
      session_id: sessionId,
      message: "next",
      idempotency_key: args.idempotency_key,
    };
    const send = () => call("send_session_message", message);
    api.prompt.mockRejectedValueOnce(failure);
    await expect(send()).rejects.toThrow(failure.message);
    const sent = await send();
    expect(sent).toEqual({ session_id: sessionId, accepted: true });
    expect(await spawn()).toEqual(child);
    expect(await send()).toEqual(sent);
    expect(api.prompt).toHaveBeenCalledTimes(3);
  });

  test("a completed result needs the same arguments, caller and child, but no new model check", async () => {
    const result = await spawn();
    await enable(original, false);
    expect(await spawn()).toEqual(result);
    await expect(spawn({ message: "different" })).rejects.toMatchObject({
      code: Code.AlreadyExists,
    });
    const { taskId, row } = await reservation();
    await db.insert(task).values({ id: member, type: "chat" });
    await db
      .update(taskSession)
      .set({ ...legacy, taskId: member })
      .where(pair);
    await expect(spawn({}, { taskId: member, sessionId: caller })).rejects.toThrow();
    await db.update(taskSession).set(worker(caller, null)).where(pair);
    await db
      .update(coordinationOperation)
      .set({ result: { session_id: member, canonical_task_name: "child" } })
      .where(key);
    await expect(spawn()).rejects.toThrow();
    await db.update(coordinationOperation).set({ result: row.result }).where(key);
    await db.delete(task).where(eq(task.id, taskId));
    await expect(spawn()).rejects.toThrow();
    expect(api.harness).toHaveBeenCalledTimes(1);
    expect(api.get).not.toHaveBeenCalled();
    expect(api.prompt).toHaveBeenCalledTimes(1);
  });

  test("a failed preparation can retry the same reservation when admission reopens", async () => {
    await enable(original, false);
    await expect(spawn()).rejects.toMatchObject({ code: Code.PermissionDenied });
    const { taskId, sessionId, promptId, row } = await reservation();
    expect(row).toMatchObject({ status: "failed", result: null });
    await enable(original, true);
    api.harness.mockClear();
    api.secrets.mockClear();
    api.credentials.mockClear();
    await expectClosedAdmission({});
    await setAdmission(true);
    expect(await spawn()).toEqual({ session_id: sessionId, canonical_task_name: "child" });
    expect(await readWorkerLaunch(taskId, sessionId)).not.toBeNull();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.prompt.mock.calls[0][0]).toMatchObject({ sessionId, promptId });
  });

  test.each(["create", "copy"])(
    "a failed %s cannot recreate a deleted child on retry",
    async (stage) => {
      const { taskId, sessionId, row } = await failLaunch(stage);
      await db.delete(task).where(eq(task.id, taskId));
      await expect(spawn()).rejects.toThrow("Child session launch failed");
      expect(row.status).toBe("failed");
      expect(row.result).not.toBeNull();
      expect((await reservation()).row.result).toEqual(row.result);
      await expectAbsent(taskId, sessionId);
      expect(api.harness).toHaveBeenCalledTimes(1);
      expect(api.get).toHaveBeenCalledTimes(stage === "create" ? 1 : 0);
      expect(api.create).toHaveBeenCalledTimes(1);
      expect(api.copy).toHaveBeenCalledTimes(stage === "copy" ? 1 : 0);
      expect(api.prompt).not.toHaveBeenCalled();
    },
  );

  test("a deleted child cannot be recreated while the first create is pending", async () => {
    let pending;
    api.create.mockImplementationOnce(async ({ requestedSessionId }) => {
      const { taskId, row } = await reservation();
      await db.delete(task).where(eq(task.id, taskId));
      const [retry] = await Promise.allSettled([spawn()]);
      pending = { row, retry };
      return create(CreateSessionResponseSchema, { sessionId: requestedSessionId });
    });
    await expect(spawn()).rejects.toThrow();
    expect(pending).toMatchObject({
      row: { status: "reserved", result: expect.any(Object) },
      retry: { status: "rejected" },
    });
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.get).not.toHaveBeenCalled();
    expect(api.copy).not.toHaveBeenCalled();
    expect(api.prompt).not.toHaveBeenCalled();
  });

  test("a pre-boot failure retries the committed route and IDs only after authorization", async () => {
    const request = { model_override: selected };
    const { row, sessionId, promptId } = await failLaunch("create", request);
    expect(row.status).toBe("failed");
    expect(row.error).not.toContain(failure.message);
    await setAdmission(false);
    await enable(selected, false);
    await expect(spawn(request)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.events).toEqual([]);
    await enable(original, false);
    await enable(selected, true);
    await spawn(request);
    expect(api.create.mock.calls[1][0]).toEqual(api.create.mock.calls[0][0]);
    expect(api.create.mock.calls[1][0].requestedSessionId).toBe(sessionId);
    expect(api.prompt.mock.calls[0][0]).toMatchObject({ sessionId, promptId });
    expect(api.get).toHaveBeenCalledTimes(3);
  });

  test("a lost create reply cannot expose a private error or accept a different session", async () => {
    api.create.mockRejectedValueOnce(failure);
    api.get.mockResolvedValueOnce(live(member));
    await expect(spawn()).rejects.toThrow("Child session launch failed");
    expect((await reservation()).row.error).toBe("Child session launch failed");
    expect(api.events).toEqual([]);
  });

  test("a lost reply can continue with the exact live session", async () => {
    api.create.mockRejectedValueOnce(failure);
    api.get.mockImplementation(async ({ sessionId }) => live(sessionId!));
    await spawn();
    const { sessionId } = await reservation();
    expect(api.get.mock.calls[0][0]).toEqual({ sessionId });
    expect(api.events).toEqual(["copy", "prompt"]);
  });

  test("uncertain or terminal sessions cannot receive the prompt or trigger a new create", async () => {
    api.create.mockResolvedValueOnce(create(CreateSessionResponseSchema, { sessionId: member }));
    await expect(spawn()).rejects.toThrow();
    const { sessionId } = await reservation();
    api.get.mockRejectedValueOnce(new ConnectError("probe failed", Code.Unavailable));
    await expect(spawn()).rejects.toThrow();
    for (const result of [
      create(GetSessionResponseSchema),
      live(member),
      live(sessionId, "dead"),
      live(sessionId, "completed"),
      live(sessionId, "failed"),
      live(sessionId, "host_lost"),
      live(sessionId, "unknown"),
    ]) {
      api.get.mockResolvedValueOnce(result);
      await expect(spawn()).rejects.toThrow();
    }
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.events).toEqual([]);
  });

  test("a live retry at the limit keeps the prompt ID across copy and prompt failures", async () => {
    const { sessionId, promptId } = await failLaunch("copy");
    expect(api.prompt).not.toHaveBeenCalled();
    await db.insert(task).values(
      Array.from({ length: config.subSessionMaxDescendants - 1 }, () => ({
        id: crypto.randomUUID(),
        type: "subsession",
        rootTaskId: root,
      })),
    );
    api.get.mockResolvedValue(live(sessionId));
    api.prompt.mockRejectedValueOnce(failure);
    await enable(original, false);
    await expect(spawn()).rejects.toThrow();
    await spawn();
    expect(api.harness).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.prompt.mock.calls.map(([request]) => request)).toEqual(
      Array(2).fill({ sessionId, promptId, text: args.message }),
    );
    expect(
      await db.select().from(sessionListener).where(eq(sessionListener.sessionId, sessionId)),
    ).toHaveLength(1);
    await enable(original, true);
    await expect(spawn({ task_name: "another", idempotency_key: "next" })).rejects.toThrow(
      "Child session launch failed",
    );
  });

  test.each(["missing probe", "live probe", "authorization", "create", "copy"])(
    "cancellation during %s stops the next external call",
    async (stage) => {
      async function cancel() {
        const { taskId } = await reservation();
        await db.update(task).set({ status: "cancelled" }).where(eq(task.id, taskId));
      }
      if (stage === "copy") {
        api.copy.mockImplementationOnce(async () => {
          await cancel();
          return create(CopyFilesResponseSchema);
        });
      } else if (stage === "create") {
        api.create.mockImplementationOnce(async ({ requestedSessionId }) => {
          await cancel();
          return create(CreateSessionResponseSchema, { sessionId: requestedSessionId });
        });
      } else {
        await failLaunch("create");
        if (stage === "authorization") {
          api.harness.mockImplementationOnce(async () => {
            await cancel();
            return catalog;
          });
        } else {
          api.get.mockImplementationOnce(async ({ sessionId }) => {
            await cancel();
            if (stage === "missing probe") throw absent;
            return live(sessionId!);
          });
        }
      }
      await expect(spawn()).rejects.toThrow();
      expect(api.create).toHaveBeenCalledTimes(1);
      if (stage === "copy") {
        await expect(spawn()).rejects.toThrow();
        expect(api.get).not.toHaveBeenCalled();
      }
      const { taskId } = await reservation();
      expect(
        await db.select({ status: task.status }).from(task).where(eq(task.id, taskId)),
      ).toEqual([{ status: "cancelled" }]);
      expect(api.harness).toHaveBeenCalledTimes(stage === "authorization" ? 2 : 1);
      expect(api.copy).toHaveBeenCalledTimes(stage === "copy" ? 1 : 0);
      expect(api.prompt).not.toHaveBeenCalled();
    },
  );

  test.each(["caller", "child", "reservation"])(
    "a changed %s during copy prevents the prompt",
    async (target) => {
      await db.insert(task).values({ id: member, type: "chat" });
      api.copy.mockImplementationOnce(async ({ sourceSessionId, targetSessionId }) => {
        if (target === "reservation") {
          await db.update(coordinationOperation).set({ promptId: crypto.randomUUID() }).where(key);
        } else {
          const id = target === "caller" ? sourceSessionId : targetSessionId;
          await db
            .update(taskSession)
            .set({ taskId: member })
            .where(eq(taskSession.sessionId, id!));
        }
        return create(CopyFilesResponseSchema);
      });
      await expect(spawn()).rejects.toThrow();
      expect(api.copy).toHaveBeenCalledTimes(1);
      expect(api.prompt).not.toHaveBeenCalled();
    },
  );

  test("completion during copy prevents a second prompt", async () => {
    api.copy.mockImplementationOnce(async () => {
      const { sessionId } = await reservation();
      api.get.mockResolvedValueOnce(live(sessionId));
      await spawn();
      return create(CopyFilesResponseSchema);
    });
    expect(await spawn()).toEqual((await reservation()).row.result);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.prompt).toHaveBeenCalledTimes(1);
  });

  test("a changed, partial or foreign reservation fails before any session probe", async () => {
    const { taskId, sessionId, promptId } = await failLaunch("copy");
    await db.update(coordinationOperation).set({ promptId: crypto.randomUUID() }).where(key);
    await expect(spawn()).rejects.toThrow();
    await db.update(coordinationOperation).set({ promptId: null }).where(key);
    await expect(spawn()).rejects.toThrow();
    await db.update(coordinationOperation).set({ promptId }).where(key);
    await db.update(task).set({ spawningSessionId: first }).where(eq(task.id, taskId));
    await expect(spawn()).rejects.toThrow();
    await db.update(task).set({ spawningSessionId: caller }).where(eq(task.id, taskId));
    await db.insert(taskSession).values({ taskId: root, sessionId });
    await expect(spawn()).rejects.toThrow();
    await db
      .delete(taskSession)
      .where(and(eq(taskSession.sessionId, sessionId), eq(taskSession.taskId, root)));
    await db
      .update(taskSession)
      .set({ capabilities: [] })
      .where(eq(taskSession.sessionId, sessionId));
    await expect(spawn()).rejects.toThrow();
    await db.delete(taskSession).where(eq(taskSession.sessionId, sessionId));
    await expect(spawn()).rejects.toThrow();
    expect(api.get).not.toHaveBeenCalled();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.events).toEqual([]);
  });

  test("the caller must still be unique after preparation", async () => {
    api.harness.mockImplementationOnce(async () => {
      await db.insert(task).values({ id: member, type: "chat" });
      await db.insert(taskSession).values({ taskId: member, sessionId: caller });
      return catalog;
    });
    await expect(spawn()).rejects.toThrow();
    expect(api.create).not.toHaveBeenCalled();
    expect(api.events).toEqual([]);
  });

  test("a concurrent winner takes precedence over an earlier selection", async () => {
    let winner;
    api.harness.mockImplementationOnce(async () => {
      winner = await spawn();
      api.get.mockResolvedValue(live((await reservation()).sessionId));
      return catalog;
    });
    expect(await spawn()).toEqual(winner);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.prompt).toHaveBeenCalledTimes(1);
  });

  test("a stale failure cannot replace a completed operation", async () => {
    let result;
    api.prompt.mockImplementationOnce(async () => {
      api.get.mockResolvedValue(live((await reservation()).sessionId));
      result = await spawn();
      throw failure;
    });
    await expect(spawn()).rejects.toThrow();
    const { row, promptId } = await reservation();
    expect(row).toMatchObject({ status: "complete", result, error: null });
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.prompt.mock.calls.map(([request]) => request.promptId)).toEqual([
      promptId,
      promptId,
    ]);
  });
});
