import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { ZodError } from "zod";

import {
  makeBackgroundModelGrantStore,
  type BackgroundGrantKey,
} from "../db/background-model-grants.ts";
import { getDb, getPool } from "../db/client.ts";
import { makeModelRouterStore } from "../db/model-routers.ts";
import { makeRouterInventoryStore } from "../db/router-inventory.ts";
import {
  backgroundModelGrant,
  routerInventory,
  routerModel,
  routerSyncState,
} from "../db/schema.ts";

const routerIds: string[] = [];
function newKey() {
  const routerId = `grant-${crypto.randomUUID()}`;
  routerIds.push(routerId);
  return { purpose: "title", routerId, modelId: "a/Mixed:2", configurationRevision: "r1" } as const;
}

afterAll(async () => {
  if (!routerIds.length) return;
  for (const table of [backgroundModelGrant, routerInventory, routerModel, routerSyncState]) {
    await getDb().delete(table).where(inArray(table.routerId, routerIds));
  }
});

describe.skipIf(!process.env["ORCHESTRATOR_DATABASE_URL"])(
  "background model grants with live Postgres",
  () => {
    test("a grant is specific to the background purpose and exact destination", async () => {
      const store = makeBackgroundModelGrantStore();
      const key = newKey();
      const granted = { state: "granted", revision: 1 } as const;
      expect(await store.read(key)).toBeNull();
      const extra = { ...key, revision: 99, state: "revoked" };
      expect(await store.compareAndSet(extra, null, "granted")).toEqual(granted);
      expect(await store.read(key)).toEqual(granted);
      const siblings: BackgroundGrantKey[] = [
        { ...key, purpose: "decision" },
        { ...key, purpose: "slack_routing" },
        { ...key, routerId: key.routerId.toUpperCase() },
        { ...key, modelId: "a/mixed:2" },
        { ...key, modelId: "a/Mixed/2" },
        { ...key, configurationRevision: "R1" },
      ];
      for (const sibling of siblings) {
        expect(await store.read(sibling)).toBeNull();
        expect(await store.compareAndSet(sibling, 1, "revoked")).toBeNull();
      }
      expect(await store.compareAndSet({ ...key, purpose: "decision" }, null, "granted")).toEqual(
        granted,
      );
      expect(await store.read({ ...key, purpose: "slack_routing" })).toBeNull();
      expect(await store.read(key)).toEqual(granted);
      expect(await makeModelRouterStore().getModel(key.routerId, key.modelId)).toBeNull();
    });

    test("rejects invalid inputs before querying Postgres", async () => {
      const store = makeBackgroundModelGrantStore();
      const key = newKey();
      for (const id of ["", " ", "\tvalue", "value\n", "a\u00a0", "\ufeffb"]) {
        for (const field of ["routerId", "modelId", "configurationRevision"]) {
          const invalid = { ...key, [field]: id };
          await expect(store.read(invalid)).rejects.toThrow(ZodError);
          await expect(store.compareAndSet(invalid, null, "granted")).rejects.toThrow(ZodError);
        }
      }
      // Simulate a JavaScript caller outside the TypeScript unions.
      for (const purpose of ["", "session", "Title", "decision ", "generate_text", "decide"]) {
        const invalid = { ...key, purpose };
        await expect(Reflect.apply(store.read, store, [invalid])).rejects.toThrow(ZodError);
        await expect(
          Reflect.apply(store.compareAndSet, store, [invalid, null, "granted"]),
        ).rejects.toThrow(ZodError);
      }
      await expect(
        Reflect.apply(store.compareAndSet, store, [key, null, "enabled"]),
      ).rejects.toThrow(ZodError);
      for (const revision of [0, -1, 1.5, NaN, Infinity, 2 ** 31]) {
        await expect(store.compareAndSet(key, revision, "granted")).rejects.toThrow(ZodError);
      }
      expect(await store.read(key)).toBeNull();
    });

    test("a malformed ID cannot select a grant for the Unicode replacement character", async () => {
      const store = makeBackgroundModelGrantStore();
      const key = { ...newKey(), modelId: "a/\ufffd" };
      const granted = { state: "granted", revision: 1 } as const;
      expect(await store.compareAndSet(key, null, "granted")).toEqual(granted);
      for (const modelId of ["a/\ud800", "a/\udc00", "a/\0"]) {
        const invalid = { ...key, modelId };
        await expect(store.read(invalid)).rejects.toThrow(ZodError);
        await expect(store.compareAndSet(invalid, 1, "revoked")).rejects.toThrow(ZodError);
      }
      const pair = { ...key, modelId: "a/\ud800\udc00" };
      expect(await store.read(pair)).toBeNull();
      expect(await store.compareAndSet(pair, null, "revoked")).toEqual({
        state: "revoked",
        revision: 1,
      });
      expect(await store.read(key)).toEqual(granted);
    });

    test("Postgres rejects invalid purposes, identifiers, states and revisions", async () => {
      const { routerId, modelId } = newKey();
      const padded = `\t${routerId}`;
      routerIds.push(padded);
      for (const row of [
        ["session", routerId, modelId, "r1", "granted", 1],
        ["title", padded, modelId, "r1", "granted", 1],
        ["title", routerId, "", "r1", "granted", 1],
        ["title", routerId, modelId + "\u00a0", "r1", "granted", 1],
        ["title", routerId, modelId, " r1", "granted", 1],
        ["title", routerId, modelId, "r1", "enabled", 1],
        ["title", routerId, modelId, "r1", "granted", 0],
      ]) {
        await expect(
          getPool().query(
            `INSERT INTO background_model_grant
               (purpose, router_id, model_id, configuration_revision, state, revision)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            row,
          ),
        ).rejects.toMatchObject({ code: "23514" });
      }
    });

    test("a revocation survives discovery and a stale grant", async () => {
      const key = newKey();
      const { routerId, modelId, configurationRevision } = key;
      const grants = makeBackgroundModelGrantStore();
      const inventory = makeRouterInventoryStore();
      const catalog = makeModelRouterStore();
      const scope = { routerId, configurationRevision, operation: "generate_text" };
      const t1 = new Date("2026-01-01T00:00:00Z");
      const t2 = new Date("2026-01-01T00:00:01Z");
      const revoked = { state: "revoked", revision: 1 } as const;
      expect(await grants.compareAndSet(key, null, "revoked")).toEqual(revoked);
      expect(await grants.compareAndSet(key, 1, "revoked")).toEqual(revoked);
      expect(await grants.compareAndSet(key, null, "granted")).toBeNull();
      await inventory.publish(
        scope,
        [{ id: modelId, label: "Model", protocols: ["text"], features: [] }],
        t1,
      );
      await catalog.replaceCatalog(
        routerId,
        [
          {
            routerId,
            modelId,
            canonicalSlug: modelId,
            name: "Model",
            author: null,
            description: null,
            contextLength: 1,
            promptPrice: null,
            completionPrice: null,
            inputModalities: [],
            outputModalities: [],
            supportedParameters: [],
            huggingFaceId: null,
            upstream: {},
          },
        ],
        t1,
      );
      expect(await grants.read(key)).toEqual(revoked);
      for (const [enabled, userEnabled] of [
        [true, false],
        [true, true],
        [false, false],
      ]) {
        expect(await catalog.updatePolicy(routerId, modelId, enabled, userEnabled)).toMatchObject({
          enabled,
          userEnabled,
        });
        expect(await grants.read(key)).toEqual(revoked);
      }
      expect(await grants.compareAndSet({ ...key, purpose: "decision" }, null, "granted")).toEqual({
        state: "granted",
        revision: 1,
      });
      expect(await catalog.getModel(routerId, modelId)).toMatchObject({
        enabled: false,
        userEnabled: false,
      });
      await inventory.publish(scope, [], t2);
      expect(await catalog.replaceCatalog(routerId, [], t2)).toEqual({ markedUnavailable: 1 });
      expect(await grants.read(key)).toEqual(revoked);
      await getDb().delete(routerModel).where(eq(routerModel.routerId, routerId));
      expect(await grants.read(key)).toEqual(revoked);
      expect(await grants.compareAndSet(key, 1, "granted")).toEqual({
        state: "granted",
        revision: 2,
      });
      expect(await grants.compareAndSet(key, 2, "revoked")).toEqual({
        state: "revoked",
        revision: 3,
      });
      expect(await grants.compareAndSet(key, 2, "granted")).toBeNull();
      expect(await grants.read(key)).toEqual({ state: "revoked", revision: 3 });
    });

    test("only one writer can create or change a grant at the same revision", async () => {
      const key = { ...newKey(), purpose: "slack_routing" } as const;
      const store = makeBackgroundModelGrantStore();
      for (const [revision, state] of [
        [null, "granted"],
        [1, "revoked"],
      ] as const) {
        const results = await Promise.all([
          store.compareAndSet(key, revision, state),
          store.compareAndSet(key, revision, state),
        ]);
        const expected = { state, revision: (revision ?? 0) + 1 };
        expect(results).toContain(null);
        expect(results).toContainEqual(expected);
        expect(await store.read(key)).toEqual(expected);
      }
    });

    test("a failed read rejects", async () => {
      const key = newKey();
      await expect(
        getDb().transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL search_path = pg_catalog`);
          return makeBackgroundModelGrantStore(tx).read(key);
        }),
      ).rejects.toMatchObject({ cause: { code: "42P01" } });
    });
  },
);
