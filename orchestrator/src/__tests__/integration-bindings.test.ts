import { expect, test } from "bun:test";
import { checkDb } from "../db/client.ts";
import { makeBindingStore } from "../db/integration-bindings.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";

const live = process.env.ORCHESTRATOR_DATABASE_URL && (await checkDb());

test.skipIf(!live)("binding ownership and revision fence replacement and disconnect", async () => {
  const connections = makeIntegrationConnectionStore();
  const store = makeBindingStore();
  const provider = "test-" + crypto.randomUUID();
  const connection = await connections.create({
    provider,
    alias: provider,
    displayName: "Test",
    config: {},
  });
  const authority = {
    connectionId: connection.id,
    ownerKind: "org",
    ownerId: connection.id,
    endpoint: "mcp",
    issuer: "https://auth.example.test",
    resource: "https://example.test/mcp",
    method: "authorization_code",
    scopes: ["read"],
  } as const;
  const org = { ...authority, scopes: [...authority.scopes] };
  const personal = { ...org, ownerKind: "user" as const, ownerId: crypto.randomUUID() };
  const api = { ...org, endpoint: "api" as const, resource: "https://api.example.test" };
  try {
    const pending = await store.reserve(org);
    const first = await store.publish(org, crypto.randomUUID(), pending);
    if (!first) throw new Error("Missing binding");
    expect(await store.read(personal)).toBeNull();
    expect(await store.read(api)).toBeNull();
    const member = await store.publish(
      personal,
      crypto.randomUUID(),
      await store.reserve(personal),
    );
    const rest = await store.publish(api, crypto.randomUUID(), await store.reserve(api));
    expect(await store.publish(org, crypto.randomUUID(), pending)).toBeNull();
    const attempts = await Promise.all(
      [1, 2].map(() => store.publish(org, crypto.randomUUID(), first)),
    );
    expect(attempts.filter(Boolean)).toHaveLength(1);
    const winner = attempts.find((item) => item)!;
    expect(winner.id).toBe(first.id);
    expect(await store.revoke(org, first)).toBeNull();
    expect(await store.release(org, winner)).toBe(false);
    expect(await store.revoke(personal, winner)).toBeNull();
    expect(await store.revoke(org, winner)).toMatchObject({ status: "revoking" });
    expect(await store.publish(org, crypto.randomUUID(), winner)).toBeNull();
    expect(await store.read(personal)).toEqual(member);
    expect(await store.read(api)).toEqual(rest);
  } finally {
    for (const key of [org, personal, api]) {
      const row = await store.read(key);
      if (row) {
        const revoked = await store.revoke(key, row);
        await store.release(key, revoked ?? row);
        expect(await store.publish(key, crypto.randomUUID(), row)).toBeNull();
      }
    }
    await connections.delete(connection.id);
  }
});
