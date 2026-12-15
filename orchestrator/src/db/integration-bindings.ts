import { sql, and, eq, gt, ne, exists, not, or, isNull, lte } from "drizzle-orm";
import { getDb } from "./client.ts";
import {
  integrationBinding as bindings,
  integrationConsent as consent,
  integrationConnection,
  integrationRegistration as registration,
  mcpRetirement as retirements,
  user,
} from "./schema.ts";

type Binding = typeof bindings.$inferSelect;
type Key = Pick<Binding, "connectionId" | "endpoint" | "ownerKind" | "ownerId">;
type Authority = Omit<Binding, "reservedAt" | "id" | "revision" | "status" | "targetHash"> & {
  targetHash?: string;
};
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

type Database = ReturnType<typeof getDb>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export function makeBindingStore(db: Database | Transaction = getDb()) {
  const eligibleOwner = or(
    eq(bindings.ownerKind, "org"),
    exists(
      db
        .select({ id: user.id })
        .from(user)
        .where(and(eq(user.id, bindings.ownerId), or(isNull(user.banned), eq(user.banned, false)))),
    ),
  )!;
  const eligible = and(
    eligibleOwner,
    eq(bindings.status, "active"),
    eq(integrationConnection.enabled, true),
  );
  return {
    async claimRegistration(fingerprint: string, now: Date) {
      const claimUntil = new Date(now.getTime() + 120_000);
      const [claim] = await db
        .insert(registration)
        .values({ fingerprint, claimUntil })
        .onConflictDoUpdate({
          target: registration.fingerprint,
          set: { claimUntil },
          setWhere: lte(registration.claimUntil, now),
        })
        .returning();
      if (claim) return { claimUntil, clientId: null };
      const [row] = await db
        .select()
        .from(registration)
        .where(eq(registration.fingerprint, fingerprint));
      return row?.clientId ? { clientId: row.clientId, claimUntil: null } : null;
    },

    async finishRegistration(fingerprint: string, claimUntil: Date, clientId: string | null) {
      const match = and(
        eq(registration.fingerprint, fingerprint),
        eq(registration.claimUntil, claimUntil),
      );
      const rows =
        clientId === null
          ? await db.delete(registration).where(match).returning()
          : await db
              .update(registration)
              .set({ clientId, claimUntil: null })
              .where(match)
              .returning();
      return rows.length === 1;
    },

    // The coordinator checks this before every issue or renewal. Cleanup can lag.
    async eligibleRevision(provider: string, revision: string) {
      const [row] = await db
        .select({ id: bindings.id })
        .from(bindings)
        .innerJoin(integrationConnection, eq(integrationConnection.id, bindings.connectionId))
        .where(
          and(
            eq(bindings.endpoint, "mcp"),
            eq(bindings.revision, revision),
            eq(integrationConnection.provider, provider),
            eligible,
          ),
        )
        .limit(1);
      return !!row;
    },

    async active(key: Key) {
      const [row] = await db
        .select({ binding: bindings })
        .from(bindings)
        .innerJoin(integrationConnection, eq(integrationConnection.id, bindings.connectionId))
        .where(and(matches(key), eligible));
      return row?.binding ?? null;
    },

    // Persist the decision before contacting the coordinator. If the process
    // stops, the next scan resumes the same revision even after a ban ends.
    async retireInactive(now: Date) {
      return db.transaction(async (tx) => {
        await tx.delete(consent).where(lte(consent.expiresAt, now));
        await tx
          .delete(bindings)
          .where(
            and(
              eq(bindings.endpoint, "mcp"),
              eq(bindings.status, "pending"),
              lte(bindings.reservedAt, new Date(now.getTime() - 30 * 60_000)),
              not(
                exists(
                  tx
                    .select({ state: consent.state })
                    .from(consent)
                    .where(eq(consent.bindingId, bindings.id)),
                ),
              ),
            ),
          );
        await tx
          .update(bindings)
          .set({ status: "revoking" })
          .where(
            and(eq(bindings.endpoint, "mcp"), ne(bindings.status, "revoking"), not(eligibleOwner)),
          );
        return tx
          .select({ row: bindings, provider: integrationConnection.provider })
          .from(bindings)
          .innerJoin(integrationConnection, eq(bindings.connectionId, integrationConnection.id))
          .where(and(eq(bindings.endpoint, "mcp"), eq(bindings.status, "revoking")));
      });
    },

    // A revision stays scheduled for retirement until its publication commits.
    async stage(provider: string, revision: string, deadline: Date) {
      await db.insert(retirements).values({ provider, revision, retireAt: deadline });
    },

    // Queue issuer cleanup before freeing the confirmed locally revoked revision.
    async deferRevocation(provider: string, revision: string) {
      await db.insert(retirements).values({ provider, revision, retireAt: new Date(0) }).onConflictDoNothing();
    },

    async due(now: Date) {
      // Serialize with the publication DELETE. A stale reader must not revoke
      // a credential that another replica successfully published.
      return db
        .update(retirements)
        .set({ retireAt: new Date(0) })
        .where(lte(retirements.retireAt, now))
        .returning();
    },

    async retired(revision: string) {
      await db.delete(retirements).where(eq(retirements.revision, revision));
    },

    async publishStaged(authority: Authority, revision: string, previous: Binding, now: Date) {
      return db.transaction(async (tx) => {
        const [job] = await tx
          .delete(retirements)
          .where(
            and(
              eq(retirements.revision, revision),
              gt(retirements.retireAt, sql`clock_timestamp()`),
            ),
          )
          .returning();
        if (!job) throw new Error("Authorization expired");
        const current = await makeBindingStore(tx).publish(authority, revision, previous);
        if (!current) throw new Error("Authorization was cancelled");
        if (previous.status === "active")
          await tx
            .insert(retirements)
            .values({ provider: job.provider, revision: previous.revision, retireAt: now });
      });
    },

    // Disconnect may have removed the slot while the issuer registered the client.
    async attachConsent(flow: typeof consent.$inferInsert) {
      return db.transaction(async (tx) => {
        const [slot] = await tx
          .select({ id: bindings.id })
          .from(bindings)
          .where(
            and(
              version({ id: flow.bindingId, revision: flow.previousRevision }),
              ne(bindings.status, "revoking"),
            ),
          )
          .for("update");
        if (!slot) return false;
        await tx.insert(consent).values(flow);
        return true;
      });
    },

    async consumeConsent(
      browser: Pick<typeof consent.$inferSelect, "state" | "sessionId" | "userId" | "targetHash">,
      now: Date,
    ) {
      const [flow] = await db
        .delete(consent)
        .where(
          and(
            eq(consent.state, browser.state),
            eq(consent.sessionId, browser.sessionId),
            eq(consent.userId, browser.userId),
            eq(consent.targetHash, browser.targetHash),
            gt(consent.expiresAt, now),
          ),
        )
        .returning();
      return flow ?? null;
    },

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
        // Extend the reservation through consent and the callback exchange.
        const [row] = await tx
          .update(bindings)
          .set({ reservedAt: new Date() })
          .where(matches(authority))
          .returning();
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
