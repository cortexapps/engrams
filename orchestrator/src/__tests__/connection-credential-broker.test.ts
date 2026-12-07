import { describe, expect, test } from "bun:test";

import type { FederatedSpec } from "../integrations/federated-exchange.ts";
import type { FederatedConnection } from "../integrations/federated-mint.ts";
import type { GoogleAccessToken } from "../integrations/google-wif.ts";
import { integrationSnapshotHash } from "../integrations/grants.ts";
import type { MintIdentity } from "../integrations/oidc.ts";
import {
  bearerMatches,
  makeConnectionCredentialBrokerRoute,
  type CredentialBrokerSessionStore,
} from "../routes/connection-credential-broker.ts";

const connection = {
  id: "connection-1",
  alias: "prod-readonly",
  provider: "gcp",
  displayName: "Production read only",
  config: {
    workloadIdentityProvider:
      "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/oidc",
    serviceAccountEmail: "reader@customer.iam.gserviceaccount.com",
    endpoints: ["compute.googleapis.com"],
    cloudSqlPostgresInstance: "customer:us-central1:prod",
  },
};

const sessionGrants = [{
  connectionId: "connection-1",
  operation: "compute.instances.get",
  resourceConstraints: [],
}];

function sessionStore(): CredentialBrokerSessionStore {
  return {
    async get(sessionId) {
      if (sessionId !== "session-1") return null;
      return {
        userId: "user-1",
        principalId: "user-1",
        profileId: "profile-1",
        integrationGrants: structuredClone(sessionGrants),
        integrationConnections: [structuredClone(connection)],
      };
    },
  };
}

function post(body: Record<string, string>, bearer = "broker-secret"): RequestInit {
  return {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

const body = { sessionId: "session-1", connectionId: "connection-1" };
const path = "/internal/v1/integrations/credentials/mint";

describe("named-connection credential broker", () => {
  test("Cloud SQL scopes require the Cloud SQL grant and cache separately", async () => {
    const denied = makeConnectionCredentialBrokerRoute({
      db: {} as never,
      bearer: "broker-secret",
      sessions: sessionStore(),
      sessionStatus: async () => "active",
      exchange: async () => { throw new Error("must not mint"); },
    });
    expect((await denied.request(path, post({ ...body, purpose: "cloud_sql_login" }))).status)
      .toBe(403);

    const sessions = sessionStore();
    const originalGet = sessions.get.bind(sessions);
    sessions.get = async (sessionId) => {
      const session = await originalGet(sessionId);
      if (session) {
        session.integrationGrants = [{
          connectionId: "connection-1",
          operation: "cloudsql.postgres.connect",
          resourceConstraints: [],
        }];
      }
      return session;
    };
    const captured: string[][] = [];
    const app = makeConnectionCredentialBrokerRoute({
      db: {} as never,
      bearer: "broker-secret",
      sessions,
      sessionStatus: async () => "active",
      now: () => new Date("2026-07-31T12:00:00Z"),
      exchange: async (_config, _identity, { scopes }) => {
        captured.push([...scopes]);
        return { accessToken: `token-${captured.length}`, expiresAt: new Date("2026-07-31T13:00:00Z") };
      },
    });
    expect((await app.request(path, post({ ...body, purpose: "cloud_sql_admin" }))).status).toBe(200);
    expect((await app.request(path, post({ ...body, purpose: "cloud_sql_login" }))).status).toBe(200);
    expect(captured).toEqual([
      ["https://www.googleapis.com/auth/sqlservice.admin"],
      ["https://www.googleapis.com/auth/sqlservice.login"],
    ]);
  });

  test("mints from the immutable session snapshot and caches by session and connection", async () => {
    let exchanges = 0;
    const exchangedPrincipals: string[] = [];
    const exchangedOrganizations: string[] = [];
    const exchangedSnapshots: Array<string | null> = [];
    const identities: MintIdentity[] = [];
    const app = makeConnectionCredentialBrokerRoute({
      db: {} as never,
      bearer: "broker-secret",
      sessions: sessionStore(),
      sessionStatus: async () => "active",
      now: () => new Date("2026-07-31T12:00:00Z"),
      organizationId: "tenant.example",
      exchange: async (_config, identity): Promise<GoogleAccessToken> => {
        exchanges += 1;
        identities.push(identity);
        exchangedPrincipals.push(identity.userId);
        exchangedOrganizations.push(identity.organizationId);
        exchangedSnapshots.push(identity.profileSnapshotId);
        return {
          accessToken: `host-token-${exchanges}`,
          expiresAt: new Date("2026-07-31T12:05:00Z"),
        };
      },
    });

    const first = await app.request(path, post(body));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      kind: "bearer",
      token: "host-token-1",
      expiresAt: "2026-07-31T12:05:00.000Z",
    });
    expect((await app.request(path, post(body))).status).toBe(200);
    expect(exchanges).toBe(1);
    expect(exchangedPrincipals).toEqual(["user-1"]);
    // A-claims: the organization claim is the deployment id, and the profile
    // snapshot claim is the content-hash of the immutable snapshot.
    expect(exchangedOrganizations).toEqual(["tenant.example"]);
    expect(exchangedSnapshots).toEqual([integrationSnapshotHash({
      profileId: "profile-1",
      integrationGrants: sessionGrants,
      integrationConnections: [connection],
    })]);
    // The session, its profile and the connection's provider come from the
    // immutable session record.
    expect(identities[0]).toMatchObject({
      sessionId: "session-1",
      connectionId: "connection-1",
      provider: "gcp",
      profileId: "profile-1",
    });
  });

  test("the issuer follows the flag in the session's connection snapshot", async () => {
    const issuerFor = async (snapshot: Record<string, unknown>) => {
      const sessions = sessionStore();
      const originalGet = sessions.get.bind(sessions);
      sessions.get = async (sessionId) => {
        const session = await originalGet(sessionId);
        if (session) session.integrationConnections = [{ ...structuredClone(connection), ...snapshot }];
        return session;
      };
      const issuers: string[] = [];
      const app = makeConnectionCredentialBrokerRoute({
        db: {} as never,
        bearer: "broker-secret",
        sessions,
        sessionStatus: async () => "active",
        baseUrl: "https://tenant.example",
        exchange: async (_config, _identity, { issuer }) => {
          issuers.push(issuer);
          return { accessToken: "token", expiresAt: new Date(Date.now() + 3_600_000) };
        },
      });
      expect((await app.request(path, post(body))).status).toBe(200);
      return issuers[0];
    };

    // A snapshot from an earlier build has no flag: its WIF pool pins the
    // legacy issuer.
    expect(await issuerFor({})).toBe("https://tenant.example/api/v1/integrations/google-cloud/oidc");
    expect(await issuerFor({ genericOidcIssuer: true })).toBe("https://tenant.example/api/v1/oidc");
  });

  test("rejects a connection that is absent from either session snapshot", async () => {
    const sessions = sessionStore();
    const originalGet = sessions.get.bind(sessions);
    sessions.get = async (sessionId) => {
      const session = await originalGet(sessionId);
      if (session) session.integrationConnections = [];
      return session;
    };
    const app = makeConnectionCredentialBrokerRoute({
      db: {} as never,
      bearer: "broker-secret",
      sessions,
      sessionStatus: async () => "active",
      exchange: async () => { throw new Error("must not run"); },
    });
    expect((await app.request(path, post(body))).status).toBe(403);
  });

  test("rejects callers without the broker bearer", async () => {
    const app = makeConnectionCredentialBrokerRoute({
      db: {} as never,
      bearer: "broker-secret",
      sessions: sessionStore(),
      sessionStatus: async () => "active",
      exchange: async () => { throw new Error("must not run"); },
    });
    expect((await app.request(path, post(body, "wrong"))).status).toBe(401);
  });

  // O6: `task_session` rows outlive the session; authorization is bounded by
  // the session's LIFETIME.
  test("refuses to mint for an ended or deleted session and evicts its cache", async () => {
    let status: string | null = "active";
    let exchanges = 0;
    const app = makeConnectionCredentialBrokerRoute({
      db: {} as never,
      bearer: "broker-secret",
      sessions: sessionStore(),
      sessionStatus: async () => status,
      now: () => new Date("2026-07-31T12:00:00Z"),
      organizationId: "tenant.example",
      exchange: async (): Promise<GoogleAccessToken> => {
        exchanges += 1;
        return {
          accessToken: `host-token-${exchanges}`,
          expiresAt: new Date("2026-07-31T13:00:00Z"),
        };
      },
    });

    // Live: mints and caches.
    expect((await app.request(path, post(body))).status).toBe(200);
    expect(exchanges).toBe(1);

    // Ended: 403 even though a fresh cached token exists, and the cache entry
    // is evicted.
    for (const ended of ["completed", "failed", "dead", "host_lost", null]) {
      status = ended;
      expect((await app.request(path, post(body))).status).toBe(403);
    }

    // Back alive (a fresh probe result): the evicted cache forces a new
    // exchange rather than serving the ended-session token.
    status = "active";
    expect((await app.request(path, post(body))).status).toBe(200);
    expect(exchanges).toBe(2);
  });

  test("fails closed when the session status probe fails", async () => {
    let exchanges = 0;
    const app = makeConnectionCredentialBrokerRoute({
      db: {} as never,
      bearer: "broker-secret",
      sessions: sessionStore(),
      sessionStatus: async () => { throw new Error("control plane unreachable"); },
      exchange: async (): Promise<GoogleAccessToken> => {
        exchanges += 1;
        return { accessToken: "must-not-mint", expiresAt: new Date("2026-07-31T13:00:00Z") };
      },
    });
    // 502 (retryable), never a mint on unverified session state.
    expect((await app.request(path, post(body))).status).toBe(502);
    expect(exchanges).toBe(0);
  });
});

describe("federated connection minting", () => {
  const spec: FederatedSpec = {
    exchange: "client_assertion",
    tokenUrl: "https://login.example.com/tenant-1/oauth2/v2.0/token",
    audience: "api://AzureADTokenExchange",
    clientId: "client-1",
    scopes: ["https://graph.example.com/.default"],
    subjectScope: "connection",
  };
  const federatedConnection = {
    id: "connection-1",
    alias: "entra_graph",
    provider: "entra_graph",
    displayName: "Microsoft Graph",
    config: { settings: { tenant_id: "tenant-1" } },
    genericOidcIssuer: true,
    federated: spec,
  };

  function harness(profileId: string | null = "profile-1", federated: FederatedSpec = spec) {
    const minted: Array<{ connection: FederatedConnection; identity: MintIdentity }> = [];
    const app = makeConnectionCredentialBrokerRoute({
      db: {} as never,
      bearer: "broker-secret",
      sessions: {
        async get() {
          return {
            userId: "user-1",
            principalId: "user-1",
            profileId,
            integrationGrants: [{
              connectionId: "connection-1",
              operation: "graph.read",
              resourceConstraints: [],
            }],
            integrationConnections: [{ ...structuredClone(federatedConnection), federated }],
          };
        },
      },
      sessionStatus: async () => "active",
      now: () => new Date("2026-07-31T12:00:00Z"),
      providers: new Map(),
      federated: {
        async mint(connection, identity) {
          // The real minter derives the subject, so a profile scope with no
          // profile fails here.
          if (connection.federated.subjectScope === "profile" && identity.profileId === null) {
            throw new Error("the subject needs a profile");
          }
          minted.push({ connection, identity });
          return { token: `federated-${minted.length}`, expiresAt: new Date("2026-07-31T12:30:00Z") };
        },
      },
    });
    return { app, minted };
  }

  test("mints through the exchange in the session snapshot and caches the token", async () => {
    const { app, minted } = harness();
    const first = await app.request(path, post(body));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      kind: "bearer",
      token: "federated-1",
      expiresAt: "2026-07-31T12:30:00.000Z",
    });
    expect((await app.request(path, post(body))).status).toBe(200);
    expect(minted).toHaveLength(1);
    expect(minted[0]?.connection.federated).toEqual(spec);
    expect(minted[0]?.connection.genericOidcIssuer).toBe(true);
    expect(minted[0]?.identity).toMatchObject({
      sessionId: "session-1",
      connectionId: "connection-1",
      provider: "entra_graph",
      profileId: "profile-1",
    });
  });

  test("has the api purpose only", async () => {
    const { app, minted } = harness();
    const response = await app.request(path, post({ ...body, purpose: "cloud_sql_login" }));
    expect(response.status).toBe(400);
    expect(minted).toHaveLength(0);
  });

  test("a profile subject with no profile on the session mints nothing", async () => {
    const { app, minted } = harness(null, { ...spec, subjectScope: "profile" });
    const response = await app.request(path, post(body));
    expect(response.status).toBe(502);
    expect(minted).toHaveLength(0);
  });
});

describe("broker bearer comparison", () => {
  test.each([undefined, "", "Bearer "])("rejects an empty secret with header %p", (header) => {
    expect(bearerMatches(header, "")).toBe(false);
  });

  test("requires the exact bearer", () => {
    expect(bearerMatches("Bearer secret", "secret")).toBe(true);
    for (const header of [undefined, "", "secret", "Basic secret", "Bearer secreT", "Bearer secret "]) {
      expect(bearerMatches(header, "secret")).toBe(false);
    }
  });
});
