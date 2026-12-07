/**
 * The IntegrationOp seam: spec-building + delegation (run-op.ts) and the generic
 * SDK seam (clients.ts). Uses a fake coordinator client + an empty custom-connector
 * source so the real built-in seeds (github/datadog) drive the credential spec.
 */

import { expect, test, describe, beforeEach } from "bun:test";
import { create } from "@bufbuild/protobuf";

import { runIntegrationOp, resolveIntegrationCredential, type IntegrationOpClient } from "../integrations/run-op.ts";
import {
  asBearer,
  asHeaders,
  registerIntegrationClient,
  getIntegrationClient,
  invalidateIntegrationClient,
} from "../integrations/clients.ts";
import { invalidateRegistry } from "../connectors/registry.ts";
import entraGraph from "../connectors/examples/entra-graph.json" with { type: "json" };
import type { GuardedRequest } from "../integrations/guarded-https.ts";
import type { MintIdentity } from "../integrations/oidc.ts";
import {
  RunIntegrationOpResponseSchema,
  ResolveIntegrationCredentialResponseSchema,
  ResolvedCredentialSchema,
  type RunIntegrationOpRequest,
  type ResolveIntegrationCredentialRequest,
} from "../gen/engram/app/v1/integration_op_pb.ts";

/** No custom DB connectors — loadRegistry falls back to the built-in seeds. */
const emptySource = { list: async () => [] };

interface Recorder {
  run: RunIntegrationOpRequest[];
  resolve: ResolveIntegrationCredentialRequest[];
}

function fakeClient(
  resolved?: { case: "bearer"; token: string } | { case: "headers"; values: Record<string, string> },
): { client: IntegrationOpClient; calls: Recorder } {
  const calls: Recorder = { run: [], resolve: [] };
  const credential =
    resolved?.case === "headers"
      ? create(ResolvedCredentialSchema, { cred: { case: "headers", value: { values: resolved.values } } })
      : create(ResolvedCredentialSchema, {
          cred: { case: "bearer", value: { token: resolved?.token ?? "xoxb-default" } },
        });
  const client = {
    runIntegrationOp: async (req: RunIntegrationOpRequest) => {
      calls.run.push(req);
      return create(RunIntegrationOpResponseSchema, {
        status: 200,
        body: new TextEncoder().encode('{"ok":true}'),
        contentType: "application/json",
        truncated: false,
      });
    },
    resolveIntegrationCredential: async (req: ResolveIntegrationCredentialRequest) => {
      calls.resolve.push(req);
      return create(ResolveIntegrationCredentialResponseSchema, { credential });
    },
  } as unknown as IntegrationOpClient;
  return { client, calls };
}

describe("runIntegrationOp", () => {
  beforeEach(() => invalidateRegistry());

  test("inject connector → resolved spec carries host + every injected secretRef", async () => {
    const { client, calls } = fakeClient();
    const res = await runIntegrationOp(
      "datadog",
      { method: "GET", path: "/api/v1/dashboard" },
      { connectors: emptySource, integrationOp: client },
    );
    expect(res.status).toBe(200);
    expect(calls.run).toHaveLength(1);
    const req = calls.run[0]!;
    expect(req.host).toBe("api.datadoghq.com");
    expect(req.method).toBe("GET");
    expect(req.path).toBe("/api/v1/dashboard");
    expect(req.credential?.source).toBe("inject");
    // The API host receives the REST spellings only. MCP uses the same stored
    // keys under underscore headers, but those aliases are host-scoped.
    const refs = (req.credential?.injects ?? []).map((i) => i.secretRef).sort();
    expect(refs).toEqual(["datadog-api-key", "datadog-app-key"]);
  });

  test("mint connector → spec carries the provider id (not the kind)", async () => {
    const { client, calls } = fakeClient();
    await runIntegrationOp(
      "github",
      { method: "POST", path: "/repos/o/r/issues", body: '{"title":"hi"}' },
      { connectors: emptySource, integrationOp: client },
    );
    const req = calls.run[0]!;
    expect(req.credential?.source).toBe("mint");
    expect(req.credential?.mintProvider).toBe("github");
    // String body is UTF-8 encoded onto the wire.
    expect(new TextDecoder().decode(req.body)).toBe('{"title":"hi"}');
  });

  test("unknown connector throws", async () => {
    const { client } = fakeClient();
    await expect(
      runIntegrationOp("nope", { method: "GET", path: "/" }, { connectors: emptySource, integrationOp: client }),
    ).rejects.toThrow(/unknown connector/);
  });
});

describe("resolveIntegrationCredential", () => {
  beforeEach(() => invalidateRegistry());

  test("returns the coordinator-resolved credential", async () => {
    const { client, calls } = fakeClient({ case: "bearer", token: "xoxb-abc" });
    const cred = await resolveIntegrationCredential("datadog", { connectors: emptySource, integrationOp: client });
    expect(calls.resolve).toHaveLength(1);
    expect(asBearer(cred)).toBe("xoxb-abc");
  });
});

describe("the generic SDK seam (clients.ts)", () => {
  beforeEach(() => {
    invalidateRegistry();
    invalidateIntegrationClient("datadog");
  });

  test("asBearer / asHeaders extract the right shape", () => {
    const bearer = create(ResolvedCredentialSchema, { cred: { case: "bearer", value: { token: "t" } } });
    expect(asBearer(bearer)).toBe("t");
    expect(asHeaders(bearer)).toEqual({ Authorization: "Bearer t" });

    const headers = create(ResolvedCredentialSchema, {
      cred: { case: "headers", value: { values: { "DD-API-KEY": "k", "DD-APPLICATION-KEY": "a" } } },
    });
    expect(asHeaders(headers)).toEqual({ "DD-API-KEY": "k", "DD-APPLICATION-KEY": "a" });
    expect(() => asBearer(headers)).toThrow(/expected a bearer/);
  });

  test("getIntegrationClient builds via the adapter and caches by provider", async () => {
    const { client, calls } = fakeClient({ case: "headers", values: { "DD-API-KEY": "k", "DD-APPLICATION-KEY": "a" } });
    let built = 0;
    registerIntegrationClient("datadog", (cred) => {
      built++;
      return { keys: asHeaders(cred) };
    });
    const deps = { connectors: emptySource, integrationOp: client };
    const c1 = await getIntegrationClient<{ keys: Record<string, string> }>("datadog", deps);
    const c2 = await getIntegrationClient<{ keys: Record<string, string> }>("datadog", deps);
    expect(c1.keys["DD-API-KEY"]).toBe("k");
    expect(c2).toBe(c1); // cached instance
    expect(built).toBe(1); // adapter ran once
    expect(calls.resolve).toHaveLength(1); // credential resolved once
  });

  test("getIntegrationClient throws for an unregistered provider", async () => {
    const { client } = fakeClient();
    await expect(
      getIntegrationClient("github", { connectors: emptySource, integrationOp: client }),
    ).rejects.toThrow(/no integration client registered/);
  });
});

describe("runIntegrationOp — the settings facet picks the host", () => {
  beforeEach(() => invalidateRegistry());

  test("a host-parameterized connector reaches its stored host, else its default", async () => {
    const { client, calls } = fakeClient();
    await runIntegrationOp(
      "cortex",
      { method: "GET", path: "/api/v1/teams" },
      {
        connectors: emptySource,
        integrationOp: client,
        settingsFor: async () => ({ api_host: "api.eu.cortex.io" }),
      },
    );
    expect(calls.run[0]!.host).toBe("api.eu.cortex.io");

    await runIntegrationOp(
      "cortex",
      { method: "GET", path: "/api/v1/teams" },
      { connectors: emptySource, integrationOp: client, settingsFor: async () => ({}) },
    );
    expect(calls.run[1]!.host).toBe("api.getcortexapp.com");
  });

  test("a connector without settings never looks a connection up", async () => {
    const { client, calls } = fakeClient();
    let asked = 0;
    await runIntegrationOp(
      "datadog",
      { method: "GET", path: "/api/v1/dashboard" },
      {
        connectors: emptySource,
        integrationOp: client,
        settingsFor: async () => {
          asked += 1;
          return {};
        },
      },
    );
    expect(asked).toBe(0);
    expect(calls.run[0]!.host).toBe("api.datadoghq.com");
  });
});

describe("a federated connector outside a session", () => {
  beforeEach(() => invalidateRegistry());

  const settings = {
    tenant_id: "11111111-1111-4111-8111-111111111111",
    client_id: "22222222-2222-4222-8222-222222222222",
  };
  const withScope = (subjectScope: string) => ({
    ...entraGraph,
    credential: { ...entraGraph.credential, federated: { ...entraGraph.credential.federated, subjectScope } },
  });

  /** `connectionId` is distinct in each test: the token cache is process-wide. */
  function deps(connectionId: string, config: unknown = entraGraph) {
    const identities: MintIdentity[] = [];
    const requests: GuardedRequest[] = [];
    const { client, calls } = fakeClient();
    return {
      identities,
      requests,
      calls,
      deps: {
        connectors: { list: async () => [{ provider: "entra_graph", config }] },
        integrationOp: client,
        settingsFor: async () => settings,
        connectionIdFor: async () => connectionId,
        now: () => new Date("2026-07-31T12:00:00Z"),
        federated: {
          async mint(_connection: unknown, identity: MintIdentity) {
            identities.push(identity);
            return { token: `access-${identities.length}`, expiresAt: new Date("2026-07-31T12:30:00Z") };
          },
        },
        https: async (request: GuardedRequest) => {
          requests.push(request);
          return { status: 200, body: '{"value":[]}', contentType: "application/json" };
        },
      },
    };
  }

  test("a connection subject mints in process and reuses the token", async () => {
    const h = deps("connection-a");
    const first = await runIntegrationOp("entra_graph", { method: "GET", path: "/v1.0/users" }, h.deps);
    expect(first.status).toBe(200);
    expect(new TextDecoder().decode(first.body)).toBe('{"value":[]}');
    await runIntegrationOp("entra_graph", { method: "POST", path: "/v1.0/users", body: "{}" }, h.deps);
    // The coordinator holds no secret for this connector, so it gets no call.
    expect(h.calls.run).toHaveLength(0);
    expect(h.identities).toHaveLength(1);
    expect(h.identities[0]).toMatchObject({ connectionId: "connection-a", profileId: null });
    expect(h.requests).toEqual([
      {
        url: "https://graph.microsoft.com/v1.0/users",
        method: "GET",
        headers: { Authorization: "Bearer access-1" },
      },
      {
        url: "https://graph.microsoft.com/v1.0/users",
        method: "POST",
        headers: { Authorization: "Bearer access-1", "content-type": "application/json" },
        body: "{}",
      },
    ]);
  });

  test("a request path with no leading slash is refused before a mint", async () => {
    const h = deps("connection-path");
    await expect(
      runIntegrationOp("entra_graph", { method: "GET", path: ".example.org/x" }, h.deps),
    ).rejects.toThrow('must start with "/"');
    expect(h.identities).toHaveLength(0);
    expect(h.requests).toHaveLength(0);
  });

  test("the raw credential is a bearer token with its expiry", async () => {
    const h = deps("connection-b");
    const credential = await resolveIntegrationCredential("entra_graph", h.deps);
    expect(asBearer(credential)).toBe("access-1");
    expect(credential.expiresAt).toBe("2026-07-31T12:30:00.000Z");
    expect(h.calls.resolve).toHaveLength(0);
  });

  test("a session or profile subject has no identity outside a session", async () => {
    for (const scope of ["session", "profile"]) {
      invalidateRegistry();
      const h = deps(`connection-${scope}`, withScope(scope));
      await expect(
        runIntegrationOp("entra_graph", { method: "GET", path: "/v1.0/users" }, h.deps),
      ).rejects.toThrow(`has one identity for each ${scope}`);
      await expect(resolveIntegrationCredential("entra_graph", h.deps)).rejects.toThrow(
        `has one identity for each ${scope}`,
      );
      expect(h.identities).toHaveLength(0);
      expect(h.requests).toHaveLength(0);
    }
  });
});
