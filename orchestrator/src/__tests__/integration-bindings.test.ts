import { sessionFor } from "./projections.ts";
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
    expect(await store.eligibleRevision(provider, first.revision)).toBe(false);
    expect(await connections.setEnabled(connection.id, true)).toBeNull();
    expect(
      await connections.markTested(connection.id, new Date(), { settings: { site: "old" } }),
    ).toBeNull();
    await connections.markTested(connection.id, new Date(), connection.config);
    await connections.setEnabled(connection.id, true);
    expect(await store.eligibleRevision(provider, first.revision)).toBe(true);
    expect(await store.eligibleRevision("other", first.revision)).toBe(false);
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
    expect(await store.eligibleRevision(provider, first.revision)).toBe(false);
    expect(await store.eligibleRevision(provider, winner.revision)).toBe(true);
    expect(await store.revoke(org, first)).toBeNull();
    expect(await store.release(org, winner)).toBe(false);
    expect(await store.revoke(personal, winner)).toBeNull();
    expect(await store.revoke(org, winner)).toMatchObject({ status: "revoking" });
    expect(await store.eligibleRevision(provider, winner.revision)).toBe(false);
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

test.skipIf(!live)(
  "machine access requires an organization and never crosses a connection",
  async () => {
    const { authorizationTarget, resolveBinding, bindingKey, validateBindingSnapshot } =
      await import("../integrations/authorization.ts");
    const { parseConnector } =
      await import("../connectors/registry.ts");
    const connector = parseConnector(
      {
        protocol: "http",
        provider: "example",
        hosts: ["example.test"],
        credential: { source: "none" },
        mcp: {
          transport: "http",
          endpoint: "/mcp",
          authorization: { issuer: "https://auth.example.test", scopes: ["read"] },
        },
        operations: [{ grants: ["docs:read"], match: { mcpTool: "find" } }],
      },
      "example",
    );
    const connections = makeIntegrationConnectionStore();
    const create = () =>
      connections.create({
        provider: connector.provider,
        alias: "test-" + crypto.randomUUID(),
        displayName: "Test",
        config: {},
      });
    const first = await create();
    await connections.markTested(first.id, new Date(), first.config);
    await connections.setEnabled(first.id, true);
    const second = await create();
    const target = authorizationTarget(connector);
    const store = makeBindingStore();
    const authority = {
      ...bindingKey(first.id, false),
      issuer: target.auth.issuer,
      method: "client_credentials" as const,
      resource: target.endpoint,
      scopes: target.auth.scopes,
      targetHash: target.fingerprint,
    };
    const { destination } = await import("../connectors/resolve.ts");
    const plan = {
      connector,
      connectionId: first.id,
      credentialScope: "org" as const,
      ...destination(connector),
    };
    try {
      await expect(
        store.reserve({ ...authority, ...bindingKey(first.id, true, "member") }),
      ).rejects.toThrow();
      const slot = await store.reserve(authority);
      await expect(resolveBinding(plan)).rejects.toThrow("Connect");
      const revision = crypto.randomUUID();
      const row = await store.publish(authority, revision, slot);
      const compile = (userScoped: boolean) =>
        sessionFor(
          [
            {
              provider: connector.provider,
              connectionId: first.id,
              operation: "docs:read",
              resourceConstraints: [],
              visible: true,
              credentialScope: userScoped ? "user" : "org",
            },
          ],
          new Map([[connector.provider, connector]]),
          {},
          (item) => resolveBinding(item),
        );
      await expect(compile(true)).rejects.toThrow("organization connection");
      const { policy, mcp, bindings } = await compile(false);
      expect(policy.injects).toEqual([]);
      expect(policy.gates).toBeUndefined();
      expect(policy.mcp_injects).toMatchObject([
        {
          mcp_tool: "find",
          mint_source: {
            oauth_binding: { revision, provider: connector.provider, endpoint: target.endpoint },
          },
        },
      ]);
      expect(mcp.servers).toMatchObject([
        { name: connector.provider, url: target.endpoint, allowedTools: ["find"] },
      ]);
      expect(JSON.stringify(mcp.servers)).not.toContain(revision);
      const snapshot = { id: first.id, mcpBinding: bindings.get(first.id)! };
      expect(snapshot.mcpBinding).toEqual({
        id: row!.id,
        revision,
        ownerKind: "org",
        method: "client_credentials",
      });
      await validateBindingSnapshot(snapshot);
      await connections.setEnabled(first.id, false);
      await expect(validateBindingSnapshot(snapshot)).rejects.toThrow("original");
      await connections.setEnabled(first.id, true);
      await expect(
        validateBindingSnapshot({
          ...snapshot,
          mcpBinding: { ...snapshot.mcpBinding, revision: "old" },
        }),
      ).rejects.toThrow("original");
      await expect(resolveBinding({ ...plan, connectionId: second.id })).rejects.toThrow("Connect");
      await expect(
        resolveBinding(
          { ...plan, credentialScope: "user" as const },
          { kind: "interactive", memberId: "member" },
        ),
      ).rejects.toThrow("Connect");
      await store.revoke(authority, row!);
      await expect(compile(false)).rejects.toThrow("Connect");
      await expect(validateBindingSnapshot(snapshot)).rejects.toThrow("original");
      await expect(resolveBinding(plan)).rejects.toThrow("Connect");
    } finally {
      const row = await store.read(authority);
      if (row) {
        if (row.status === "active") await store.revoke(authority, row);
        await store.release(authority, row);
      }
      await connections.delete(first.id);
      await connections.delete(second.id);
    }
  },
);

test.skipIf(!live)(
  "only the initiating browser can consume an unexpired consent once",
  async () => {
    const connections = makeIntegrationConnectionStore();
    const store = makeBindingStore();
    const connection = await connections.create({
      provider: "example",
      alias: "test-" + crypto.randomUUID(),
      displayName: "Test",
      config: {},
    });
    const key = {
      ownerKind: "user" as const,
      ownerId: "member",
      connectionId: connection.id,
      endpoint: "mcp" as const,
    };
    const resource = "https://example.test/mcp";
    const slot = await store.reserve({
      ...key,
      issuer: "https://auth.example.test",
      resource,
      method: "authorization_code",
      scopes: ["read"],
    });
    const browser = {
      state: crypto.randomUUID(),
      sessionId: "browser",
      userId: key.ownerId,
      targetHash: "target",
    };
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10000);
    try {
      const flow = {
        ...browser,
        resource,
        bindingId: slot.id,
        previousRevision: slot.revision,
        revision: crypto.randomUUID(),
        sealedFlow: "fixture",
        expiresAt,
      };
      expect(await store.attachConsent(flow)).toBe(true);
      for (const field of Object.keys(browser)) {
        expect(await store.consumeConsent({ ...browser, [field]: "different" }, now)).toBeNull();
      }
      expect(await store.consumeConsent(browser, expiresAt)).toBeNull();
      const attempts = await Promise.all([
        store.consumeConsent(browser, now),
        store.consumeConsent(browser, now),
      ]);
      expect(attempts.filter(Boolean)).toHaveLength(1);
      expect(await store.consumeConsent(browser, now)).toBeNull();
      expect(await store.release(key, slot)).toBe(true);
      expect(await store.attachConsent(flow)).toBe(false);
    } finally {
      await store.release(key, slot);
      await connections.delete(connection.id);
    }
  },
);

test.skipIf(!live)(
  "membership loss fences personal MCP accounts and retries failed disconnects",
  async () => {
    const { getDb } = await import("../db/client.ts");
    const { user, integrationConnection } = await import("../db/schema.ts");
    const { eq } = await import("drizzle-orm");
    const { retireMcpAccounts } = await import("../integrations/mcp-accounts.ts");
    const rollback = new Error("rollback test transaction");
    await expect(
      getDb().transaction(async (tx) => {
        const store = makeBindingStore(tx);
        const id = crypto.randomUUID();
        const now = new Date();
        await tx.insert(user).values({
          id,
          name: "Member",
          email: id + "@example.test",
          createdAt: now,
          updatedAt: now,
        });
        await tx
          .insert(integrationConnection)
          .values({ id, provider: id, alias: id, displayName: "Test", enabled: true });
        const shared = {
          connectionId: id,
          endpoint: "mcp" as const,
          ownerKind: "org" as const,
          ownerId: id,
          issuer: "https://auth.example.test",
          resource: "https://example.test/mcp",
          method: "authorization_code" as const,
          scopes: ["read"],
        };
        const personal = { ...shared, ownerKind: "user" as const };
        const org = await store.publish(shared, crypto.randomUUID(), await store.reserve(shared));
        const member = await store.publish(
          personal,
          crypto.randomUUID(),
          await store.reserve(personal),
        );
        expect(await store.active(personal)).toEqual(member);
        expect(await store.eligibleRevision(id, member!.revision)).toBe(true);
        await tx.update(user).set({ banned: true }).where(eq(user.id, id));
        expect(await store.active(personal)).toBeNull();
        expect(await store.eligibleRevision(id, member!.revision)).toBe(false);
        expect(await store.eligibleRevision(id, org!.revision)).toBe(true);
        const failed = await retireMcpAccounts(
          now,
          async () => {
            throw new Error("temporarily unavailable");
          },
          store,
          async () => undefined,
        );
        expect(failed).toBeGreaterThan(0);
        expect((await store.read(personal))?.status).toBe("revoking");
        await tx.delete(user).where(eq(user.id, id));
        const seen: string[] = [];
        await retireMcpAccounts(
          now,
          async (provider, revision) => {
            if (provider === id) seen.push(revision);
          },
          store,
        );
        expect(seen).toEqual([member!.revision]);
        expect(await store.read(personal)).toBeNull();
        expect(await store.active(shared)).toEqual(org);
        throw rollback;
      }),
    ).rejects.toThrow(rollback.message);
  },
);

test.skipIf(!live)(
  "lost grant responses, replacement and deletion retire only unpublished or superseded revisions",
  async () => {
    const { replaceAccount, retireMcpAccounts } = await import("../integrations/mcp-accounts.ts");
    const store = makeBindingStore();
    const connections = makeIntegrationConnectionStore();
    const provider = "test-" + crypto.randomUUID();
    const c = await connections.create({
      provider,
      alias: provider,
      displayName: "Test",
      config: {},
    });
    await connections.markTested(c.id, new Date(), c.config);
    await connections.setEnabled(c.id, true);
    const account = {
      connectionId: c.id,
      ownerKind: "org",
      ownerId: c.id,
      endpoint: "mcp",
      issuer: "https://example.test",
      resource: "https://example.test/mcp",
      method: "authorization_code",
      scopes: ["read"],
    } as const;
    const org = { ...account, scopes: [...account.scopes] };
    const lost = crypto.randomUUID(),
      first = crypto.randomUUID(),
      second = crypto.randomUUID();
    const revoked: string[] = [];
    const disconnect = async (_: string, id: string) => {
      revoked.push(id);
    };
    const pending = await store.reserve(org);
    await expect(
      replaceAccount(
        org,
        provider,
        lost,
        pending,
        async () => {
          throw new Error("lost response");
        },
        store,
        disconnect,
      ),
    ).rejects.toThrow("lost response");
    await replaceAccount(
      org,
      provider,
      first,
      pending,
      async () => ({ revision: first }),
      store,
      disconnect,
    );
    const active = await store.active(org);
    if (!active) throw new Error("Missing account");
    await replaceAccount(
      org,
      provider,
      second,
      active,
      async () => ({ revision: second }),
      store,
      async () => {
        throw new Error("offline");
      },
    );
    await retireMcpAccounts(new Date(Date.now() + 360000), disconnect, store);
    expect(revoked.sort()).toEqual([lost, first].sort());
    expect((await store.active(org))?.revision).toBe(second);
    await connections.delete(c.id);
    await retireMcpAccounts(new Date(), disconnect, store);
    expect(revoked).toContain(second);
    expect(await store.read(org)).toBeNull();
  },
);

test.skipIf(!live)("abandoned MCP slots expire after the consent window", async () => {
  const store = makeBindingStore();
  const connections = makeIntegrationConnectionStore();
  const provider = "test-" + crypto.randomUUID();
  const c = await connections.create({
    provider,
    alias: provider,
    displayName: "Test",
    config: {},
  });
  const account = {
    connectionId: c.id,
    ownerKind: "org" as const,
    ownerId: c.id,
    endpoint: "mcp" as const,
    issuer: "https://example.test",
    resource: "https://example.test/mcp",
    method: "authorization_code" as const,
    scopes: ["read"],
  };
  const pending = await store.reserve(account);
  await store.retireInactive(new Date(pending.reservedAt.getTime() + 31 * 60000));
  expect(await store.read(account)).toBeNull();
  expect(await connections.delete(c.id)).toBe(true);
});

test.skipIf(!live)("first consent shares one registration and fences expired claims", async () => {
  const store = makeBindingStore();
  const key = crypto.randomUUID();
  const now = new Date();
  const attempts = await Promise.all([
    store.claimRegistration(key, now),
    store.claimRegistration(key, now),
  ]);
  expect(attempts.filter(Boolean)).toHaveLength(1);
  const first = attempts.find(Boolean)!.claimUntil!;
  const next = await store.claimRegistration(key, new Date(first.getTime() + 1));
  expect(await store.finishRegistration(key, first, "stale")).toBe(false);
  expect(await store.finishRegistration(key, next!.claimUntil!, "client")).toBe(true);
  expect((await store.claimRegistration(key, now))?.clientId).toBe("client");
});

test.skipIf(!live)(
  "destination review rejects stale approval and preserves every endpoint",
  async () => {
    const { approveDestination, approvedDestination, destinationHash } =
      await import("../integrations/mcp-destination.ts");
    const { mcpDestination } = await import("../db/schema.ts");
    const { getDb } = await import("../db/client.ts");
    const { eq } = await import("drizzle-orm");
    const fingerprint = crypto.randomUUID();
    const issuer = "https://issuer.example.test";
    const initial = {
      issuer,
      resource: "https://docs.example.test/mcp",
      authorizationEndpoint: issuer + "/authorize",
      tokenEndpoint: issuer + "/token",
      registrationEndpoint: issuer + "/register",
      revocationEndpoint: issuer + "/revoke",
    };
    try {
      expect(await approveDestination(fingerprint, initial, "")).toBe(true);
      const previous = destinationHash(fingerprint, initial);
      expect(destinationHash(fingerprint, (await approvedDestination(fingerprint))!)).toBe(
        previous,
      );
      const changed = { ...initial, resource: initial.resource + "/v2" };
      expect(await approveDestination(fingerprint, changed, "")).toBe(false);
      expect(await approveDestination(fingerprint, changed, previous)).toBe(true);
      expect(await approveDestination(fingerprint, initial, previous)).toBe(false);
      expect(await approvedDestination(fingerprint)).toEqual(changed);
    } finally {
      await getDb().delete(mcpDestination).where(eq(mcpDestination.fingerprint, fingerprint));
    }
  },
);

test.skipIf(!live)("an issuer outage keeps a retirement job only after local invalidation", async () => {
  const { disconnectAccount } = await import("../integrations/mcp-accounts.ts");
  const store = makeBindingStore();
  const revision = crypto.randomUUID();
  const fail = async () => { throw new Error("issuer unavailable"); };
  await expect(disconnectAccount("example", revision, store, fail, async () => ({status:"connected"}))).rejects.toThrow("issuer unavailable");
  await disconnectAccount("example", revision, store, fail, async () => ({status:"revoked"}));
  expect((await store.due(new Date())).some(job => job.revision === revision)).toBe(true);
  await store.retired(revision);
});

test.skipIf(!live)("only one concurrent connector create wins and edits require the saved definition", async () => {
  const { makeConnectorStore } = await import("../db/connectors.ts");
  const store = makeConnectorStore();
  const id = "example-" + crypto.randomUUID();
  try {
    const rows = await Promise.all([1,2].map(version => store.upsert(id,{version})));
    expect(rows.filter(Boolean)).toHaveLength(1);
    const original = rows.find(Boolean)!.config;
    expect((await store.get(id))?.config).toEqual(original);
    expect(await store.upsert(id,{version:3},original)).not.toBeNull();
    expect(await store.upsert(id,{version:4},original)).toBeNull();
  } finally {
    await store.delete(id);
  }
});
