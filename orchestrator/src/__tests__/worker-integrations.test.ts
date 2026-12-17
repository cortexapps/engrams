import { create } from "@bufbuild/protobuf";
import { expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import { loadRegistry, parseConnector } from "../connectors/registry.ts";
import { oauthCredential } from "../control-plane/client.ts";
import { getDb } from "../db/client.ts";
import { makeBindingStore } from "../db/integration-bindings.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { integrationBinding, user, type ProfileIntegrationGrant } from "../db/schema.ts";
import { ListCredentialsResponseSchema, OauthSubjectKind } from "../gen/engram/app/v1/oauth_pb.ts";
import { authorizationTarget, bindingKey, resolveBinding } from "../integrations/authorization.ts";
import { integrationSnapshotHash, snapshotConnectionStore } from "../integrations/grants.ts";
import type { LaunchSources } from "../integrations/launch.ts";
import { restoreWorkerIntegrations } from "../integrations/snapshot.ts";
import {
  decodeWorkerLaunch,
  workerLaunchDigest,
  type WorkerAuthority,
  type WorkerLaunch,
} from "../integrations/worker-launch.ts";
import { sessionFor } from "./projections.ts";

const docs = {
  protocol: "http",
  provider: "docs",
  hosts: ["docs.example.test"],
  credential: { source: "none" },
  operations: [{ grants: ["read"], match: { mcpTool: "find", access: "read" } }],
  mcp: { transport: "http", endpoint: "/mcp?version=2" },
};
const catalog = {
  provider: "docs",
  connectionId: "catalog",
  operation: "read",
  resourceConstraints: [],
};
const issues = {
  provider: "linear",
  connectionId: "issues",
  operation: "org:read",
  resourceConstraints: [],
  surface: "cli" as const,
  credentialScope: "user" as const,
};
const network = {
  default: "deny" as const,
  allowHosts: ["base.example.test"],
  allowHostPatterns: [],
};

function decode({ authority, launch }: { authority: WorkerAuthority; launch: WorkerLaunch }) {
  authority.integrationSnapshotHash = integrationSnapshotHash(authority);
  return decodeWorkerLaunch(authority, {
    ...launch,
    digest: workerLaunchDigest(authority, launch),
  });
}

type Selection = ProfileIntegrationGrant & { provider: string; visible?: boolean };

async function compile(
  selections: Selection[],
  actor: { member: string } | { automation: string | null },
  definition = docs,
) {
  const connectors = { list: async () => [{ provider: definition.provider, config: definition }] };
  const member = "member" in actor ? actor.member : null;
  const { policy, mcp, bindings } = await sessionFor(
    selections,
    await loadRegistry(connectors),
    { network, userSubjectId: member ?? undefined },
    (item) => resolveBinding(item, member ? { kind: "interactive", memberId: member } : undefined),
  );
  const capabilities = selections.map(({ provider, operation }) => provider + ":" + operation);
  const authority: WorkerAuthority = {
    taskId: "task",
    sessionId: "later",
    profileId: "profile",
    integrationPrincipalId: "member" in actor ? actor.member : actor.automation,
    route: {
      version: 1,
      kind: "native",
      operation: "session",
      harness: "agent",
      policyRevision: "session:v1",
      modelId: null,
    },
    integrationSnapshotHash: "",
    integrationGrants: selections.map(({ provider, visible, ...grant }) => grant),
    integrationConnections: selections.map(({ connectionId: id, provider }) => ({
      id,
      provider,
      alias: id,
      displayName: provider,
      config: { settings: { field: "marker" } },
      ...(mcp.powers.has(id) ? { mcpPowers: mcp.powers.get(id) } : {}),
      ...(bindings.has(id) ? { mcpBinding: bindings.get(id) } : {}),
    })),
    capabilities,
  };
  const launch: WorkerLaunch = {
    version: 1,
    audience: member ? "human" : "programmatic",
    execution: member && bindings.size ? "interactive" : "unattended",
    profileNetwork: network,
    imageUri: "image:1",
    effort: null,
    includeUserTokens: member !== null,
    envVars: { MODE: "build" },
    skills: ["base", "search"],
    integrationEnv: {},
    surfacedCapabilities: capabilities.filter((_, i) => selections[i].visible !== false),
    mcpServers: mcp.servers,
    policy,
  };
  const worker = await decode({ authority, launch });
  const deps = {
    connectors,
    connections: snapshotConnectionStore(authority),
    oauthSubject: { id: member ?? "creator" },
    listUserConnectorCredentials: mock(async () => [{ provider: "linear", status: "connected" }]),
  };
  return { worker, deps };
}

type Worker = Awaited<ReturnType<typeof decode>>;

async function denied(worker: Worker, deps: LaunchSources) {
  const error = await restoreWorkerIntegrations(worker, deps).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ message: "Saved worker integrations are unavailable" });
  expect(error).not.toHaveProperty("cause");
}

test("a later worker can restore a smaller projection after a profile edit", async () => {
  const profile = [catalog, { ...issues, visible: false }];
  const { worker, deps } = await compile(profile, { automation: null });
  profile.push({ ...catalog, operation: "write" });
  const original = structuredClone(worker);
  const { authority, launch } = original;
  const getMany = spyOn(deps.connections, "getMany");
  const registry = spyOn(deps.connectors, "list").mockRejectedValue(new Error("marker"));
  const expected = {
    policy: launch.policy,
    integrationEnv: {},
    bundles: ["base", "search"],
    capabilities: ["docs:read", "linear:org:read"],
    surfacedCapabilities: ["docs:read"],
    droppedIntegrations: [],
    integrationGrants: authority.integrationGrants,
    integrationConnections: authority.integrationConnections,
    mcpServersJson: JSON.stringify(launch.mcpServers),
  };
  expect(launch.mcpServers).toMatchObject([{ name: "docs", allowedTools: ["find"] }]);
  expect(launch.policy.injects[0].mint_source).toHaveProperty("oauth_connector");
  const first = await restoreWorkerIntegrations(worker, deps);
  expect(first).toStrictEqual(expected);
  expect(getMany).toHaveBeenCalledTimes(1);
  expect(getMany).toHaveBeenCalledWith(["catalog", "issues"]);
  first.policy.network.allow_hosts.push("other.example.test");
  first.integrationEnv.MODE = "changed";
  first.bundles.pop();
  first.capabilities.pop();
  first.surfacedCapabilities.pop();
  first.integrationConnections[0].config.settings = {};
  first.integrationGrants[0].resourceConstraints.push("changed");
  expect(await restoreWorkerIntegrations(worker, deps)).toStrictEqual(expected);
  expect(worker).toStrictEqual(original);
  expect(registry).not.toHaveBeenCalled();
  expect(deps.listUserConnectorCredentials).not.toHaveBeenCalled();

  const rows = await deps.connections.list();
  for (const changed of [
    [],
    [{ ...rows[1], enabled: false }],
    [{ ...rows[1], provider: "other" }],
  ]) {
    getMany.mockResolvedValueOnce([rows[0], ...changed]);
    await denied(worker, deps);
  }
  getMany.mockRejectedValueOnce(new Error("marker"));
  await denied(worker, deps);
});

test("a named programmatic worker with no powers keeps empty lists", async () => {
  const { worker, deps } = await compile([], { automation: "automation" });
  expect(await restoreWorkerIntegrations(worker, deps)).toMatchObject({
    integrationEnv: {},
    capabilities: [],
    surfacedCapabilities: [],
    mcpServersJson: undefined,
    integrationConnections: [],
    integrationGrants: [],
  });
  expect(deps.listUserConnectorCredentials).not.toHaveBeenCalled();
});

test("all personal API sources require the recorded human and one current listing", async () => {
  const { worker, deps } = await compile([issues], { member: "member" });
  const { policy } = worker.launch;
  const inject = policy.injects[0];
  expect(inject.mint_source).toHaveProperty("oauth_user");
  policy.tunnels.push({
    id: "stream",
    connector: "stream",
    config_json: "marker",
    mint_source: inject.mint_source,
  });
  policy.mcp_injects = [inject];
  worker.launch.integrationEnv = { CUSTOM: "saved" };
  const list = deps.listUserConnectorCredentials;
  await denied(await decode(worker), { ...deps, oauthSubject: { id: "creator" } });
  expect(list).not.toHaveBeenCalled();
  expect(await restoreWorkerIntegrations(await decode(worker), deps)).toMatchObject({
    integrationEnv: { CUSTOM: "saved" },
    policy,
  });
  expect(list).toHaveBeenCalledTimes(1);
  for (const only of ["injects", "mcp_injects", "tunnels"] as const) {
    const candidate = structuredClone(worker);
    candidate.launch.policy = {
      ...policy,
      injects: [],
      mcp_injects: [],
      tunnels: [],
      [only]: policy[only],
    };
    const saved = await decode(candidate);
    list.mockResolvedValueOnce([
      { provider: "other", status: "connected" },
      { provider: "linear", status: "revoked" },
    ]);
    await denied(saved, deps);
    list.mockRejectedValueOnce(new Error("marker"));
    await denied(saved, deps);
  }
});

for (const personal of [true, false]) {
  test.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)(
    `deny the old account when its authority changes (${personal ? "hidden" : "shared"})`,
    async () => {
      const db = getDb();
      const connections = makeIntegrationConnectionStore();
      const store = makeBindingStore();
      const definition = {
        ...structuredClone(docs),
        mcp: {
          ...docs.mcp,
          authorization: { issuer: "https://auth.example.test", scopes: ["read"] },
        },
      };
      const target = authorizationTarget(parseConnector(definition, "fixture"));
      const id = crypto.randomUUID();
      const now = new Date();
      const member = {
        id,
        name: "Member",
        email: id + "@example.test",
        createdAt: now,
        updatedAt: now,
      };
      const connection = await connections.create({
        provider: docs.provider,
        alias: id,
        displayName: "Docs",
        config: {},
      });
      const key = bindingKey(connection.id, personal, id);
      const authority = {
        ...key,
        issuer: target.auth.issuer,
        resource: target.endpoint,
        scopes: target.auth.scopes,
        targetHash: target.fingerprint,
        method: personal ? ("authorization_code" as const) : ("client_credentials" as const),
      };
      const revision = crypto.randomUUID();
      const status = (version: bigint, status = "connected", provider = docs.provider) =>
        create(ListCredentialsResponseSchema, { credentials: [{ provider, version, status }] });
      const list = spyOn(oauthCredential, "listCredentials").mockResolvedValue(status(1n));
      try {
        if (personal) await db.insert(user).values(member);
        await connections.markTested(connection.id, now, connection.config);
        await connections.setEnabled(connection.id, true);
        const row = await store.publish(authority, revision, await store.reserve(authority));
        if (!row) throw new Error("Missing test binding");
        const { worker, deps } = await compile(
          [
            {
              ...catalog,
              connectionId: connection.id,
              visible: !personal,
              credentialScope: personal ? "user" : "org",
            },
          ],
          personal ? { member: id } : { automation: null },
          definition,
        );
        deps.connections = connections;
        const restore = () => restoreWorkerIntegrations(worker, deps);
        const reject = () => denied(worker, deps);
        const inject = worker.launch.policy.mcp_injects![0];
        expect(inject.mint_source).toHaveProperty("oauth_binding");
        expect(worker.launch.mcpServers).toHaveLength(personal ? 0 : 1);
        const first = await restore();
        expect(list.mock.calls[0][0].subject).toEqual({ kind: OauthSubjectKind.MCP, id: revision });
        list.mockResolvedValue(status(2n));
        definition.operations[0].match.mcpTool = "new_tool";
        expect(await restore()).toStrictEqual(first);
        expect(first.policy.mcp_injects![0].mcp_tool).toBe("find");
        expect(deps.listUserConnectorCredentials).not.toHaveBeenCalled();
        definition.mcp.endpoint = "/other";
        await reject();
        definition.mcp.endpoint = docs.mcp.endpoint;
        const changed = structuredClone(worker);
        changed.launch.policy.mcp_injects!.push({
          ...inject,
          mint_source: {
            oauth_binding: {
              provider: docs.provider,
              revision,
              endpoint: "https://docs.example.test/other",
            },
          },
        });
        await denied(await decode(changed), deps);
        const moved = structuredClone(worker);
        const server = moved.launch.mcpServers[0];
        if (!personal) {
          if (server?.transport !== "http") throw new Error("Missing HTTP server");
          server.url = "https://docs.example.test/other";
          await denied(await decode(moved), deps);
        }
        for (const outcome of [status(3n, "revoked"), status(3n, "connected", "other")]) {
          list.mockResolvedValueOnce(outcome);
          await reject();
        }
        list.mockRejectedValueOnce(new Error("marker"));
        await reject();

        await connections.setEnabled(connection.id, false);
        await reject();
        await connections.setEnabled(connection.id, true);
        const where = eq(integrationBinding.id, row.id);
        await db.update(integrationBinding).set({ scopes: [] }).where(where);
        await reject();
        await db.update(integrationBinding).set({ scopes: authority.scopes }).where(where);
        if (personal) {
          const other = { ...deps, oauthSubject: { id: "other" } };
          await denied(worker, other);
          const reassigned = structuredClone(worker);
          reassigned.authority.integrationPrincipalId = "other";
          await denied(await decode(reassigned), other);
          await db.update(user).set({ banned: true }).where(eq(user.id, id));
          await reject();
          await db.delete(user).where(eq(user.id, id));
          await reject();
          await db.insert(user).values(member);
        } else {
          await db.update(integrationBinding).set({ method: "authorization_code" }).where(where);
          await reject();
          await db.update(integrationBinding).set({ method: authority.method }).where(where);
        }
        expect(await restore()).toStrictEqual(first);
        const replacement = await store.publish(authority, crypto.randomUUID(), row);
        if (!replacement) throw new Error("Missing replacement");
        await reject();
        const original = await store.publish(authority, revision, replacement);
        if (!original) throw new Error("Missing original binding");
        await store.revoke(key, original);
        await reject();
        await store.release(key, original);
        const substitute = await store.publish(authority, revision, await store.reserve(authority));
        if (!substitute) throw new Error("Missing substitute binding");
        expect(substitute.id).not.toBe(row.id);
        expect(await store.active(key)).toEqual(substitute);
        await reject();
      } finally {
        list.mockRestore();
        const row = await store.read(key);
        if (row) {
          await store.revoke(key, row);
          await store.release(key, row);
        }
        await connections.delete(connection.id);
        if (personal) await db.delete(user).where(eq(user.id, id));
      }
    },
  );
}
