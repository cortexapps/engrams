import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../db/schema.ts";
import { generateKeyPairSync } from "node:crypto";

import { connectorRegistry, resolveConnectorFederated, connectionSettings } from "../connectors/registry.ts";
import type { IntegrationConnectionSnapshot } from "../db/schema.ts";
import type { IntegrationOidcKeyStore } from "../db/integration-oidc-keys.ts";
import type { FederatedSpec } from "../integrations/federated-exchange.ts";
import {
  makeFederatedMinter,
  type FederatedConnection,
  type FederatedMinter,
} from "../integrations/federated-mint.ts";
import type { GuardedRequest } from "../integrations/guarded-https.ts";
import { integrationSnapshotHash } from "../integrations/grants.ts";
import { makeOidcSigner, type MintIdentity } from "../integrations/oidc.ts";
import {
  bearerMatches,
  makeConnectionCredentialBrokerRoute,
  type CredentialBrokerSessionStore,
} from "../routes/connection-credential-broker.ts";

const db = drizzle.mock({ schema });

/** A Google Cloud connection as an earlier build snapshots it: no `federated` block. */
const connection: IntegrationConnectionSnapshot = {
  id: "connection-1",
  alias: "prod-readonly",
  provider: "gcp",
  displayName: "Production read only",
  config: {
    workloadIdentityProvider:
      "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/oidc-dev",
    serviceAccountEmail: "reader@customer.iam.gserviceaccount.com",
    endpoints: ["compute.googleapis.com"],
    cloudSqlPostgresInstance: "customer:us-central1:prod",
  },
};

/** The exchange the built-in gcp connector resolves for `connection`. */
function googleExchange(): FederatedSpec {
  const connector = connectorRegistry().get("gcp");
  if (!connector) throw new Error("the built-in gcp connector is missing");
  const spec = resolveConnectorFederated(connector, connectionSettings(connection));
  if (!spec) throw new Error("the gcp connector resolves no exchange");
  return spec;
}

const sessionGrants = [{
  connectionId: "connection-1",
  operation: "compute.instances.get",
  resourceConstraints: [],
}];

function sessionStore(
  snapshot: IntegrationConnectionSnapshot = connection,
  grants = sessionGrants,
): CredentialBrokerSessionStore {
  return {
    async get(sessionId) {
      if (sessionId !== "session-1") return null;
      return {
        userId: "user-1",
        principalId: "user-1",
        profileId: "profile-1",
        integrationGrants: structuredClone(grants),
        integrationConnections: [structuredClone(snapshot)],
      };
    },
  };
}

interface MintCall {
  connection: FederatedConnection;
  identity: MintIdentity;
  purpose: string | undefined;
}

/** A minter that records each call and returns a numbered token. */
function recordingMinter(expiresAt = new Date("2026-07-31T13:00:00Z")): FederatedMinter & { calls: MintCall[] } {
  const calls: MintCall[] = [];
  return {
    calls,
    async mint(connection, identity, purpose) {
      calls.push({ connection, identity, purpose });
      return { token: `host-token-${calls.length}`, expiresAt };
    },
  };
}

const refusingMinter: FederatedMinter = {
  async mint() { throw new Error("must not mint"); },
};

function post(body: Record<string, string>, bearer = "broker-secret"): RequestInit {
  return {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

const body = { sessionId: "session-1", connectionId: "connection-1" };
const path = "/internal/v1/integrations/credentials/mint";

function signingKeys(): IntegrationOidcKeyStore {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    async getOrCreateActive() {
      return {
        kid: "key-1",
        publicJwk: pair.publicKey.export({ format: "jwk" }),
        privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        state: "active",
        createdAt: new Date(0),
        publishUntil: null,
      };
    },
    async listPublished() { return []; },
    async rotate() { throw new Error("unused"); },
  };
}

function decodePart(token: string, index: number): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[index]!, "base64url").toString("utf8"));
}

describe("named-connection credential broker", () => {
  test("a federated exchange on an MCP snapshot cannot authorize a guest mint", async () => {
    const minter = recordingMinter();
    const app = makeConnectionCredentialBrokerRoute({
      bearer: "broker-secret",
      db,
      sessions: sessionStore({ ...connection, provider: "mcp", federated: googleExchange() }),
      sessionStatus: async () => "active",
      federated: minter,
    });
    expect((await app.request(path, post(body))).status).toBe(403);
    expect(minter.calls).toHaveLength(0);
  });

  test("Cloud SQL purposes require the Cloud SQL grant and cache separately", async () => {
    const denied = makeConnectionCredentialBrokerRoute({
      db,
      bearer: "broker-secret",
      sessions: sessionStore(),
      sessionStatus: async () => "active",
      federated: refusingMinter,
    });
    for (const purpose of ["cloud_sql_login", "cloud_sql_admin"]) {
      expect((await denied.request(path, post({ ...body, purpose }))).status).toBe(403);
    }

    const minter = recordingMinter();
    const app = makeConnectionCredentialBrokerRoute({
      db,
      bearer: "broker-secret",
      sessions: sessionStore(connection, [{
        connectionId: "connection-1",
        operation: "cloudsql.postgres.connect",
        resourceConstraints: [],
      }]),
      sessionStatus: async () => "active",
      now: () => new Date("2026-07-31T12:00:00Z"),
      federated: minter,
    });
    expect((await app.request(path, post({ ...body, purpose: "cloud_sql_admin" }))).status).toBe(200);
    expect((await app.request(path, post({ ...body, purpose: "cloud_sql_login" }))).status).toBe(200);
    expect((await app.request(path, post({ ...body, purpose: "cloud_sql_login" }))).status).toBe(200);
    expect(minter.calls.map((call) => call.purpose)).toEqual(["cloud_sql_admin", "cloud_sql_login"]);
    // A purpose that no operation authorizes is refused before any mint.
    expect((await app.request(path, post({ ...body, purpose: "storage_admin" }))).status).toBe(400);
    expect((await app.request(path, post({ ...body, purpose: "Not A Purpose" }))).status).toBe(400);
    expect(minter.calls).toHaveLength(2);
  });

  test("Cloud SQL purposes ask IAM for the Cloud SQL scopes", async () => {
    const iamScopes: unknown[] = [];
    const app = makeConnectionCredentialBrokerRoute({
      db,
      bearer: "broker-secret",
      sessions: sessionStore(connection, [{
        connectionId: "connection-1",
        operation: "cloudsql.postgres.connect",
        resourceConstraints: [],
      }]),
      sessionStatus: async () => "active",
      now: () => new Date("2026-07-31T12:00:00Z"),
      federated: makeFederatedMinter({
        signer: makeOidcSigner({ keys: signingKeys() }),
        https: async (request: GuardedRequest) => {
          if (request.url === "https://sts.googleapis.com/v1/token") {
            return { status: 200, body: JSON.stringify({ access_token: "federated-token" }) };
          }
          iamScopes.push(JSON.parse(request.body ?? "{}").scope);
          return {
            status: 200,
            body: JSON.stringify({ accessToken: "sql-token", expireTime: "2026-07-31T12:15:00Z" }),
          };
        },
      }),
    });
    expect((await app.request(path, post({ ...body, purpose: "cloud_sql_admin" }))).status).toBe(200);
    expect((await app.request(path, post({ ...body, purpose: "cloud_sql_login" }))).status).toBe(200);
    expect(iamScopes).toEqual([
      ["https://www.googleapis.com/auth/sqlservice.admin"],
      ["https://www.googleapis.com/auth/sqlservice.login"],
    ]);
  });

  test("mints from the immutable session snapshot and caches by session and connection", async () => {
    const minter = recordingMinter(new Date("2026-07-31T12:05:00Z"));
    const app = makeConnectionCredentialBrokerRoute({
      db,
      bearer: "broker-secret",
      sessions: sessionStore(),
      sessionStatus: async () => "active",
      now: () => new Date("2026-07-31T12:00:00Z"),
      organizationId: "tenant.example",
      federated: minter,
    });

    const first = await app.request(path, post(body));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      kind: "bearer",
      token: "host-token-1",
      expiresAt: "2026-07-31T12:05:00.000Z",
    });
    expect((await app.request(path, post(body))).status).toBe(200);
    expect(minter.calls).toHaveLength(1);
    const [call] = minter.calls;
    expect(call?.purpose).toBe("api");
    // The organization claim is the deployment id, and the profile snapshot
    // claim is the content hash of the immutable snapshot.
    expect(call?.identity).toEqual({
      sessionId: "session-1",
      organizationId: "tenant.example",
      connectionId: "connection-1",
      provider: "gcp",
      userId: "user-1",
      profileId: "profile-1",
      profileSnapshotId: integrationSnapshotHash({
        profileId: "profile-1",
        integrationGrants: sessionGrants,
        integrationConnections: [connection],
      }),
    });
    // The snapshot's config goes to the minter, and its exchange comes from
    // the connector and that config.
    expect(call?.connection.config).toEqual(connection.config);
    expect(call?.connection.federated).toEqual(googleExchange());
  });

  test("a snapshot's exchange does not follow the connection row", async () => {
    // A snapshot that holds its exchange mints with it, even where the
    // connector would resolve another one from the config.
    const pinned: FederatedSpec = {
      ...googleExchange(),
      audience:
        "//iam.googleapis.com/projects/999/locations/global/workloadIdentityPools/pinned/providers/pinned-oidc",
    };
    const minter = recordingMinter();
    const app = makeConnectionCredentialBrokerRoute({
      db,
      bearer: "broker-secret",
      sessions: sessionStore({ ...connection, genericOidcIssuer: true, federated: pinned }),
      sessionStatus: async () => "active",
      federated: minter,
    });
    expect((await app.request(path, post(body))).status).toBe(200);
    expect(minter.calls[0]?.connection.federated).toEqual(pinned);
    expect(minter.calls[0]?.connection.genericOidcIssuer).toBe(true);
  });

  test("an older Google Cloud snapshot mints with the issuer its flag selects", async () => {
    const mintFor = async (snapshot: IntegrationConnectionSnapshot) => {
      const calls: GuardedRequest[] = [];
      const app = makeConnectionCredentialBrokerRoute({
        db,
        bearer: "broker-secret",
        sessions: sessionStore(snapshot),
        sessionStatus: async () => "active",
        organizationId: "tenant-1",
        federated: makeFederatedMinter({
          signer: makeOidcSigner({ keys: signingKeys() }),
          baseUrl: "https://tenant.example",
          https: async (request) => {
            calls.push(request);
            return request.url === "https://sts.googleapis.com/v1/token"
              ? { status: 200, body: JSON.stringify({ access_token: "federated-token" }) }
              : {
                  status: 200,
                  body: JSON.stringify({ accessToken: "ya29.session", expireTime: "2099-01-01T00:00:00Z" }),
                };
          },
        }),
      });
      const response = await app.request(path, post(body));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ kind: "bearer", token: "ya29.session" });
      expect(calls.map((call) => call.url)).toEqual([
        "https://sts.googleapis.com/v1/token",
        "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" +
          "reader%40customer.iam.gserviceaccount.com:generateAccessToken",
      ]);
      const sts = new URLSearchParams(calls[0]!.body);
      expect(sts.get("audience")).toBe(String(connection.config.workloadIdentityProvider));
      return decodePart(sts.get("subject_token")!, 1);
    };

    // A snapshot with no flag: its pool trusts the Google-only issuer.
    expect(await mintFor(connection)).toMatchObject({
      iss: "https://tenant.example/api/v1/integrations/google-cloud/oidc",
      sub: "session-1",
      engrams_organization: "tenant-1",
      engrams_connection: "connection-1",
    });
    expect((await mintFor({ ...connection, genericOidcIssuer: true })).iss)
      .toBe("https://tenant.example/api/v1/oidc");
  });

  test("an older Google Cloud snapshot whose config does not resolve an exchange fails the mint", async () => {
    const { workloadIdentityProvider: _dropped, ...config } = connection.config;
    const app = makeConnectionCredentialBrokerRoute({
      db,
      bearer: "broker-secret",
      sessions: sessionStore({ ...connection, config }),
      sessionStatus: async () => "active",
      federated: refusingMinter,
    });
    // A host tries a failed mint again; it does not try a refused one.
    expect((await app.request(path, post(body))).status).toBe(502);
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
      db,
      bearer: "broker-secret",
      sessions,
      sessionStatus: async () => "active",
      federated: refusingMinter,
    });
    expect((await app.request(path, post(body))).status).toBe(403);

    const ungranted = makeConnectionCredentialBrokerRoute({
      db,
      bearer: "broker-secret",
      sessions: sessionStore(connection, []),
      sessionStatus: async () => "active",
      federated: refusingMinter,
    });
    expect((await ungranted.request(path, post(body))).status).toBe(403);
  });

  test("rejects callers without the broker bearer", async () => {
    const app = makeConnectionCredentialBrokerRoute({
      db,
      bearer: "broker-secret",
      sessions: sessionStore(),
      sessionStatus: async () => "active",
      federated: refusingMinter,
    });
    expect((await app.request(path, post(body, "wrong"))).status).toBe(401);
  });

  // `task_session` rows outlive the session; the session's lifetime bounds
  // its authorization.
  test("refuses to mint for an ended or deleted session and evicts its cache", async () => {
    let status: string | null = "active";
    const minter = recordingMinter();
    const app = makeConnectionCredentialBrokerRoute({
      db,
      bearer: "broker-secret",
      sessions: sessionStore(),
      sessionStatus: async () => status,
      now: () => new Date("2026-07-31T12:00:00Z"),
      organizationId: "tenant.example",
      federated: minter,
    });

    // Live: mints and caches.
    expect((await app.request(path, post(body))).status).toBe(200);
    expect(minter.calls).toHaveLength(1);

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
    expect(minter.calls).toHaveLength(2);
  });

  test("fails closed when the session status probe fails", async () => {
    const minter = recordingMinter();
    const app = makeConnectionCredentialBrokerRoute({
      db,
      bearer: "broker-secret",
      sessions: sessionStore(),
      sessionStatus: async () => { throw new Error("control plane unreachable"); },
      federated: minter,
    });
    // 502 (retryable), never a mint on unverified session state.
    expect((await app.request(path, post(body))).status).toBe(502);
    expect(minter.calls).toHaveLength(0);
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
      db,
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

test("mixed session audit hash includes the MCP binding envelope", async () => {
  const { bindingAuthority } = await import("./mcp-binding-fixture.ts");
  const { compileSessionBindings } = await import("../mcp/session-bindings.ts");
  const { bindingSnapshotColumns } = await import("../mcp/binding-store.ts");
  const authority = bindingAuthority();
  const snapshot = compileSessionBindings({
    launchPolicy: { profileId: authority.profileId, integrationGrants: authority.profileGrants },
    liveAuthority: authority,
    bindingEpoch: 0,
  });
  const source = authority.connections[0]!;
  const columns = bindingSnapshotColumns(snapshot, [
    {
      id: source.id,
      alias: source.alias,
      displayName: "Docs",
      provider: "mcp",
      config: source.config,
    },
    connection,
  ]);
  const session = {
    userId: "user-1",
    principalId: "user-1",
    profileId: authority.profileId,
    integrationGrants: [...sessionGrants, ...authority.profileGrants],
    ...columns,
  };
  const minter = recordingMinter();
  const app = makeConnectionCredentialBrokerRoute({
    db,
    bearer: "broker-secret",
    sessions: { get: async () => session },
    sessionStatus: async () => "active",
    federated: minter,
  });
  expect((await app.request(path, post(body))).status).toBe(200);
  expect(minter.calls[0]?.identity.profileSnapshotId).toBe(integrationSnapshotHash(session));
});
