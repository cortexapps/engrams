import { and, eq, ne } from "drizzle-orm";
import { getDb } from "./client.ts";
import { integrationBinding as bindings } from "./schema.ts";

type Binding = typeof bindings.$inferSelect;
type Key = Pick<Binding, "connectionId" | "endpoint" | "ownerKind" | "ownerId">;
type Authority = Omit<Binding, "id" | "revision" | "status">;
type Version = Pick<Binding, "id" | "revision">;

function matches(key: Key) {
  return and(
    eq(bindings.connectionId, key.connectionId),
    eq(bindings.endpoint, key.endpoint),
    eq(bindings.ownerKind, key.ownerKind),
    eq(bindings.ownerId, key.ownerId),
  );
}

function version({ id, revision }: Version) {
  return and(eq(bindings.id, id), eq(bindings.revision, revision));
}

export function makeBindingStore(db = getDb()) {
  return {
    async read(key: Key) {
      const [row] = await db.select().from(bindings).where(matches(key));
      return row ?? null;
    },

    // Reserve the slot before starting consent. A callback can only update
    // its original slot, even if disconnect removed that slot entirely.
    async reserve(authority: Authority) {
      return db.transaction(async (tx) => {
        await tx
          .insert(bindings)
          .values({
            ...authority,
            id: crypto.randomUUID(),
            revision: crypto.randomUUID(),
          })
          .onConflictDoNothing();
        const [row] = await tx.select().from(bindings).where(matches(authority));
        if (!row || row.status === "revoking") throw new Error("Authorization was cancelled");
        return row;
      });
    },

    async publish(authority: Authority, revision: string, previous: Version) {
      if (revision === previous.revision) throw new Error("Expected a new authorization");
      const [row] = await db
        .update(bindings)
        .set({ ...authority, revision, status: "active" })
        .where(and(matches(authority), version(previous), ne(bindings.status, "revoking")))
        .returning();
      return row ?? null;
    },

    async revoke(key: Key, expected: Version) {
      const [row] = await db
        .update(bindings)
        .set({ status: "revoking" })
        .where(and(matches(key), version(expected), eq(bindings.status, "active")))
        .returning();
      return row ?? null;
    },

    // Release only after the coordinator confirms revocation.
    async release(key: Key, expected: Version) {
      const rows = await db
        .delete(bindings)
        .where(and(matches(key), version(expected), ne(bindings.status, "active")))
        .returning();
      return rows.length === 1;
    },
  };
}
