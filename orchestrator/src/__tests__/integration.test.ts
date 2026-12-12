/**
 * Native IntegrationService tests (ADR 0057 C3) — connector catalog CRUD.
 *
 *   - all RPCs admin-only (401 anon, 403 member)
 *   - ListConnectors merges read-only built-in seeds (github/datadog) with custom
 *   - UpsertConnector validates via parseConnector + rejects built-in providers
 *   - DeleteConnector rejects built-in providers; deletes custom
 */

import { expect, test, describe } from "bun:test";
import { ConnectError, Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { Hono } from "hono";
import type { AddressInfo } from "node:net";

import { buildServer } from "../server.ts";
import { registerIntegration } from "../rpc/integration.ts";
import type { IntegrationDeps, GetSession, IntegrationOpAccess, MintAccess, OauthCredentialAccess, OrgSecretAccess } from "../rpc/integration.ts";
import type { ConnectorStore, ConnectorRow } from "../db/connectors.ts";
import type { ConnectorLogoStore } from "../db/connector-logos.ts";
import type {
  IntegrationConnectionRow,
  IntegrationConnectionStore,
} from "../db/integration-connections.ts";
import type { ProfileStore } from "../db/profiles.ts";
import type { FederatedConnection, FederatedMinter } from "../integrations/federated-mint.ts";
import type { GuardedRequest } from "../integrations/guarded-https.ts";
import { connectionIssuer, type MintIdentity } from "../integrations/oidc.ts";
import entraGraph from "../connectors/examples/entra-graph.json" with { type: "json" };
import { CURATED_GOOGLE_OPERATIONS, googleCloudExtension } from "../connectors/gcp-extension.ts";
import { invalidateRegistry } from "../connectors/registry.ts";
import { IntegrationService } from "../gen/engram/app/v1/integration_pb.ts";
import type { MintKind } from "../gen/engram/app/v1/mint_pb.ts";

function makeGetSession(userId: string | null, role: "user" | "admin" = "user"): GetSession {
  return async () => (userId ? { user: { id: userId, role } } : null);
}

// The github_app mint kind (shape mirrors mint.test.ts; only name/required are read).
const GITHUB_MINT_KIND = {
  kind: "github_app",
  provider: "github",
  displayName: "GitHub App",
  fields: [
    { name: "app_id", label: "App ID", fieldKind: 1, required: true },
    { name: "private_key_pem", label: "Private key (PEM)", fieldKind: 2, required: true },
  ],
} as unknown as MintKind;

function fakeMint(): MintAccess {
  return {
    async listMintKinds() {
      return { mintKinds: [GITHUB_MINT_KIND] };
    },
  };
}

/** Kind-wide connector-credential listing (the oauth status input). */
function fakeOauthCredential(creds: Array<{ provider: string; status: string }> = []): OauthCredentialAccess {
  return {
    async listCredentials() {
      return { credentials: creds };
    },
  };
}

/** Capture RunIntegrationOp requests (the connector test rides Mode A now). */
function fakeIntegrationOp(status = 200, body: unknown = { ok: true }) {
  const calls: Array<Record<string, unknown>> = [];
  const client: IntegrationOpAccess = {
    async runIntegrationOp(req) {
      calls.push(req as unknown as Record<string, unknown>);
      return { status, body: new TextEncoder().encode(JSON.stringify(body)) };
    },
  };
  return { client, calls };
}

function fakeOrgSecret(names: string[] = []) {
  const set = new Set(names);
  const puts: Array<{ name: string; value: string }> = [];
  const client: OrgSecretAccess = {
    async listSecrets() {
      return { secrets: [...set].map((name) => ({ name })) };
    },
    async putSecret(req) {
      puts.push(req);
      set.add(req.name);
      return {};
    },
  };
  return { client, puts };
}

function fakeLogoStore(seed: Record<string, { mediaType: string; data: Buffer }> = {}) {
  const rows = new Map(Object.entries(seed));
  const store: ConnectorLogoStore = {
    async get(provider) {
      const r = rows.get(provider);
      return r ? { provider, mediaType: r.mediaType, data: r.data, updatedAt: new Date(0) } : null;
    },
    async put(provider, mediaType, data) {
      rows.set(provider, { mediaType, data });
    },
    async delete(provider) {
      return rows.delete(provider);
    },
    async listProviders() {
      return [...rows.keys()];
    },
  };
  return { store, rows };
}

// Minimal valid magic-byte fixtures for the logo sniff.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const SVG_BYTES = new TextEncoder().encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>');

interface Recorded {
  upserts: Array<{ provider: string; config: unknown }>;
  deletes: string[];
}

function fakeStore(seed: ConnectorRow[] = []): { store: ConnectorStore; rec: Recorded } {
  const rec: Recorded = { upserts: [], deletes: [] };
  const rows = new Map(seed.map((r) => [r.provider, r]));
  const store: ConnectorStore = {
    async list() {
      return [...rows.values()];
    },
    async get(provider) {
      return rows.get(provider) ?? null;
    },
    async upsert(provider, config) {
      rec.upserts.push({ provider, config });
      const row: ConnectorRow = {
        provider,
        config,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      };
      rows.set(provider, row);
      return row;
    },
    async delete(provider) {
      rec.deletes.push(provider);
      return rows.delete(provider);
    },
  };
  return { store, rec };
}

function fakeConnectionStore(seed: IntegrationConnectionRow[] = []): IntegrationConnectionStore {
  const rows = new Map(seed.map((row) => [row.id, row]));
  let sequence = rows.size;
  return {
    async list() {
      return [...rows.values()];
    },
    async get(id) {
      return rows.get(id) ?? null;
    },
    async getMany(ids) {
      return ids.map((id) => rows.get(id)).filter((row) => row != null);
    },
    async getDefault(provider) {
      const existing = [...rows.values()].find((row) =>
        row.provider === provider && row.isDefault
      );
      if (existing) return existing;
      const now = new Date("2026-07-31T12:00:00Z");
      const row: IntegrationConnectionRow = {
        id: `default-${provider}`,
        alias: `${provider}-default`,
        provider,
        displayName: `${provider} default`,
        isDefault: true,
        genericOidcIssuer: true,
        config: {},
        enabled: true,
        testedAt: new Date(0),
        createdAt: now,
        updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    async create(input) {
      sequence += 1;
      const now = new Date("2026-07-31T12:00:00Z");
      const row: IntegrationConnectionRow = {
        id: `connection-${sequence}`,
        ...input,
        isDefault: false,
        genericOidcIssuer: true,
        enabled: false,
        testedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    async update(id, input) {
      const current = rows.get(id);
      if (!current) return null;
      const row = {
        ...current,
        ...input,
        enabled: false,
        testedAt: null,
        updatedAt: new Date("2026-07-31T12:01:00Z"),
      };
      rows.set(id, row);
      return row;
    },
    async delete(id) {
      return rows.delete(id);
    },
    async markTested(id, testedAt) {
      const current = rows.get(id);
      if (!current) return null;
      const row = { ...current, testedAt, updatedAt: testedAt };
      rows.set(id, row);
      return row;
    },
    async setEnabled(id, enabled) {
      const current = rows.get(id);
      if (!current) return null;
      const row = { ...current, enabled };
      rows.set(id, row);
      return row;
    },
    async setConfig(id, config) {
      const current = rows.get(id);
      if (!current) return null;
      const row = { ...current, config, updatedAt: new Date("2026-07-31T12:02:00Z") };
      rows.set(id, row);
      return row;
    },
    async ensureDefault(provider) {
      return (await this.getDefault(provider))!;
    },
  };
}

const noProfiles = {
  async list() {
    return [];
  },
} as unknown as ProfileStore;

/** A Google Cloud connection's config, as the Google Cloud message carries it. */
const GOOGLE_CLOUD = {
  workloadIdentityProvider:
    "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/prod",
  serviceAccountEmail: "engrams-reader@example-project.iam.gserviceaccount.com",
  endpoints: ["compute.googleapis.com", "tunnel.cloudproxy.app"],
  cloudSqlPostgresInstance: "",
};

/** The same config as connector settings. */
const GOOGLE_SETTINGS = {
  workload_identity_provider: GOOGLE_CLOUD.workloadIdentityProvider,
  service_account_email: GOOGLE_CLOUD.serviceAccountEmail,
  endpoints: GOOGLE_CLOUD.endpoints.join(","),
};

interface MintCall {
  connection: FederatedConnection;
  identity: MintIdentity;
  purpose: string | undefined;
}

/** A minter that records each call and returns a token. */
function recordingMinter(): FederatedMinter & { calls: MintCall[] } {
  const calls: MintCall[] = [];
  return {
    calls,
    async mint(connection, identity, purpose) {
      calls.push({ connection, identity, purpose });
      return { token: "host-only-token", expiresAt: new Date("2026-07-31T12:07:00Z") };
    },
  };
}

const CUSTOM = JSON.stringify({
  provider: "customco",
  protocol: "http",
  credential: { source: "inject", injects: [{ header: "Authorization", secretRef: "customco-token", template: "Bearer {}" }] },
  hosts: ["customco.io"],
  operations: [{ grants: ["issues:read"], match: { method: "GET", path: "/api/0/projects/*/issues/" } }],
});

async function spawn(deps: IntegrationDeps) {
  const app = new Hono();
  app.notFound((c) => c.json({ error: "not found" }, 404));
  // Default a fake logo store so tests that don't exercise logos never hit the
  // real getDb() defaults (no DB in unit tests). Explicit deps override these.
  const withDefaults: IntegrationDeps = {
    connectorLogos: fakeLogoStore().store,
    connections: fakeConnectionStore(),
    profiles: noProfiles,
    federated: recordingMinter(),
    ...deps,
  };
  const srv = buildServer(app, (router) => registerIntegration(router, withDefaults));
  const url = await new Promise<string>((res) =>
    srv.listen(0, "127.0.0.1", () => res(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`)),
  );
  return {
    client: createClient(
      IntegrationService,
      createConnectTransport({ baseUrl: `${url}/rpc`, httpVersion: "1.1" }),
    ),
    close: () => new Promise<void>((res, rej) => srv.close((e) => (e ? rej(e) : res()))),
  };
}

async function expectErr(p: Promise<unknown>, code: Code) {
  try {
    await p;
    throw new Error(`expected ${Code[code]}`);
  } catch (e) {
    if (!(e instanceof ConnectError)) throw e;
    expect(e.code).toBe(code);
  }
}

describe("IntegrationService (native)", () => {
  test("anon → Unauthenticated; member → PermissionDenied", async () => {
    const anon = await spawn({ getSession: makeGetSession(null), connectors: fakeStore().store });
    try {
      await expectErr(anon.client.listConnectors({}), Code.Unauthenticated);
    } finally {
      await anon.close();
    }
    const mem = await spawn({ getSession: makeGetSession("m"), connectors: fakeStore().store });
    try {
      await expectErr(mem.client.listConnectors({}), Code.PermissionDenied);
      await expectErr(mem.client.listConnections({}), Code.PermissionDenied);
      await expectErr(mem.client.upsertConnector({ configJson: CUSTOM }), Code.PermissionDenied);
      await expectErr(mem.client.deleteConnector({ provider: "customco" }), Code.PermissionDenied);
    } finally {
      await mem.close();
    }
  });

  test("Google Cloud connection requires a successful test before enable", async () => {
    const connections = fakeConnectionStore();
    const minter = recordingMinter();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections,
      profiles: noProfiles,
      baseUrl: "https://tenant.example",
      deploymentId: "tenant.example",
      now: () => new Date("2026-07-31T12:02:00Z"),
      federated: minter,
    });
    try {
      const created = await s.client.createConnection({
        alias: "prod-readonly",
        provider: "gcp",
        displayName: "Production read only",
        googleCloud: GOOGLE_CLOUD,
      });
      const id = created.connection!.id;
      expect(created.connection!.enabled).toBe(false);
      await expectErr(s.client.setConnectionEnabled({ id, enabled: true }), Code.FailedPrecondition);

      const setup = await s.client.getGoogleCloudSetup({ id });
      expect(setup.audience).toBe(GOOGLE_CLOUD.workloadIdentityProvider);
      expect(setup.terraform).toContain(`assertion.engrams_connection == '${id}'`);
      // The organization claim carries the deployment id, not the issuer URL
      // (the URL is already in issuer_uri).
      expect(setup.terraform).toContain(
        "assertion.engrams_organization == 'tenant.example'",
      );
      // A connection this build creates trusts the generic issuer.
      expect(setup.issuer).toBe("https://tenant.example/api/v1/oidc");
      expect(setup.terraform).toContain('issuer_uri        = "https://tenant.example/api/v1/oidc"');
      expect(setup.gcloudScript).toContain("roles/iam.workloadIdentityUser");
      expect(setup.terraform).not.toContain("private_key");

      // An operator pastes this into a shell. Without `set -euo pipefail` a
      // failed pool creation is invisible: the next command runs anyway and
      // the script "succeeds" with a half-built pool.
      expect(setup.gcloudScript.startsWith("#!/usr/bin/env bash\nset -euo pipefail\n")).toBe(true);
      // The operator runs the setup again after an edit of the endpoints, so
      // creation is describe-then-create, not an ALREADY_EXISTS error.
      expect(setup.gcloudScript).toContain("workload-identity-pools describe engrams");
      expect(setup.gcloudScript).toContain("workload-identity-pools providers describe prod");

      // Terraform resource names are addresses. The address comes from the
      // provider id, so two connections in one project do not define the same
      // resource.
      expect(setup.terraform).toContain('resource "google_iam_workload_identity_pool" "engrams_prod"');
      expect(setup.terraform).toContain(
        'workload_identity_pool_id          = google_iam_workload_identity_pool.engrams_prod.workload_identity_pool_id',
      );
      expect(setup.terraform).not.toContain('"google_iam_workload_identity_pool" "engrams"\n');

      expect((await s.client.testConnection({ id })).ok).toBe(true);
      expect(minter.calls).toHaveLength(1);
      const [testMint] = minter.calls;
      // The test mints with the stored config, the exchange the connector
      // resolves from it, and the connection's issuer.
      expect(testMint?.connection).toEqual({
        provider: "gcp",
        genericOidcIssuer: true,
        federated: {
          exchange: "token_exchange",
          tokenUrl: "https://sts.googleapis.com/v1/token",
          audience: GOOGLE_CLOUD.workloadIdentityProvider,
          scopes: ["https://www.googleapis.com/auth/cloud-platform"],
          subjectScope: "session",
        },
        config: {
          workloadIdentityProvider: GOOGLE_CLOUD.workloadIdentityProvider,
          serviceAccountEmail: GOOGLE_CLOUD.serviceAccountEmail,
          endpoints: GOOGLE_CLOUD.endpoints,
        },
      });
      expect(connectionIssuer(testMint!.connection, "https://tenant.example")).toBe(
        "https://tenant.example/api/v1/oidc",
      );
      // The test mints the ordinary API credential.
      expect(testMint?.purpose ?? "api").toBe("api");
      // A test mint has no session: a fresh UUID stands in for the subject,
      // and no profile or snapshot is claimed.
      expect(testMint?.identity).toMatchObject({
        organizationId: "tenant.example",
        connectionId: id,
        provider: "gcp",
        profileId: null,
        profileSnapshotId: null,
      });
      expect(testMint!.identity.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect((await s.client.setConnectionEnabled({ id, enabled: true })).connection!.enabled).toBe(true);

      const updated = await s.client.updateConnection({
        id,
        alias: "prod-readonly",
        displayName: "Production read only",
        googleCloud: created.connection!.googleCloud,
      });
      expect(updated.connection!.enabled).toBe(false);
      expect(updated.connection!.testedAt).toBe("");
      await expectErr(s.client.setConnectionEnabled({ id, enabled: true }), Code.FailedPrecondition);

      // A connection from an earlier build keeps the issuer its pool trusts,
      // in the setup document and in a mint, across an update.
      (await connections.get(id))!.genericOidcIssuer = false;
      await s.client.updateConnection({
        id,
        alias: "prod-readonly",
        displayName: "Production read only",
        googleCloud: created.connection!.googleCloud,
      });
      const legacyIssuer = "https://tenant.example/api/v1/integrations/google-cloud/oidc";
      const legacySetup = await s.client.getGoogleCloudSetup({ id });
      expect(legacySetup.issuer).toBe(legacyIssuer);
      expect(legacySetup.terraform).toContain(`issuer_uri        = "${legacyIssuer}"`);
      expect((await s.client.testConnection({ id })).ok).toBe(true);
      expect(minter.calls.at(-1)?.connection.genericOidcIssuer).toBe(false);
      expect(connectionIssuer(minter.calls.at(-1)!.connection, "https://tenant.example")).toBe(legacyIssuer);

      expect((await s.client.deleteConnection({ id })).deleted).toBe(true);
    } finally {
      await s.close();
    }
  });

  test("a failed Google Cloud test reports the error and leaves the connection untested", async () => {
    const connections = fakeConnectionStore();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections,
      baseUrl: "https://tenant.example",
      federated: {
        async mint() {
          throw new Error("Google service account impersonation failed with status 403");
        },
      },
    });
    try {
      const { connection } = await s.client.createConnection({
        alias: "prod-readonly",
        provider: "gcp",
        displayName: "Production read only",
        googleCloud: GOOGLE_CLOUD,
      });
      const result = await s.client.testConnection({ id: connection!.id });
      expect(result).toMatchObject({
        ok: false,
        message: "Google service account impersonation failed with status 403",
      });
      expect((await connections.get(connection!.id))?.testedAt).toBeNull();
      await expectErr(s.client.setConnectionEnabled({ id: connection!.id, enabled: true }), Code.FailedPrecondition);
    } finally {
      await s.close();
    }
  });

  test("Google Cloud connections require a public HTTPS issuer", async () => {
    const connections = fakeConnectionStore();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections,
      baseUrl: "http://127.0.0.1:8787",
      federated: {
        async mint() {
          throw new Error("must not mint");
        },
      },
    });
    try {
      const create = s.client.createConnection({
        alias: "prod-readonly",
        provider: "gcp",
        displayName: "Production read only",
        googleCloud: GOOGLE_CLOUD,
      });
      await expectErr(create, Code.FailedPrecondition);
      await expect(create).rejects.toThrow(/An identity provider cannot trust this deployment/);
      expect(await connections.list()).toEqual([]);
    } finally {
      await s.close();
    }
  });

  test("create and update take the settings as config_json or as the Google Cloud message", async () => {
    const connections = fakeConnectionStore();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections,
      baseUrl: "https://tenant.example",
    });
    try {
      const fromMessage = await s.client.createConnection({
        alias: "from-message",
        provider: "gcp",
        displayName: "From the message",
        googleCloud: { ...GOOGLE_CLOUD, cloudSqlPostgresInstance: "example-project:us-central1:prod" },
      });
      const fromJson = await s.client.createConnection({
        alias: "from-json",
        provider: "gcp",
        displayName: "From config_json",
        configJson: JSON.stringify({ settings: { ...GOOGLE_SETTINGS, cloud_sql_postgres_instance: "example-project:us-central1:prod" } }),
      });
      const stored = {
        workloadIdentityProvider: GOOGLE_CLOUD.workloadIdentityProvider,
        serviceAccountEmail: GOOGLE_CLOUD.serviceAccountEmail,
        endpoints: GOOGLE_CLOUD.endpoints,
        cloudSqlPostgresInstance: "example-project:us-central1:prod",
      };
      // Both store the config in the one shape that sessions, the broker and
      // the setup read.
      expect((await connections.get(fromMessage.connection!.id))?.config).toEqual(stored);
      expect((await connections.get(fromJson.connection!.id))?.config).toEqual(stored);

      // Both forms come back, for new and for older clients.
      for (const { connection } of [fromMessage, fromJson]) {
        expect(JSON.parse(connection!.configJson)).toEqual({
          settings: { ...GOOGLE_SETTINGS, cloud_sql_postgres_instance: "example-project:us-central1:prod" },
        });
        expect(connection!.googleCloud).toMatchObject({
          ...GOOGLE_CLOUD,
          cloudSqlPostgresInstance: "example-project:us-central1:prod",
        });
        expect(connection!.genericOidcIssuer).toBe(true);
      }

      // An update takes either form too, and the last one wins.
      const id = fromMessage.connection!.id;
      await s.client.updateConnection({
        id,
        alias: "from-message",
        displayName: "From the message",
        configJson: JSON.stringify({ settings: { ...GOOGLE_SETTINGS, endpoints: "logging.googleapis.com" } }),
      });
      expect((await connections.get(id))?.config).toEqual({
        workloadIdentityProvider: GOOGLE_CLOUD.workloadIdentityProvider,
        serviceAccountEmail: GOOGLE_CLOUD.serviceAccountEmail,
        endpoints: ["logging.googleapis.com"],
      });
      await s.client.updateConnection({
        id,
        alias: "from-message",
        displayName: "From the message",
        googleCloud: GOOGLE_CLOUD,
      });
      expect((await connections.get(id))?.config).toEqual({
        workloadIdentityProvider: GOOGLE_CLOUD.workloadIdentityProvider,
        serviceAccountEmail: GOOGLE_CLOUD.serviceAccountEmail,
        endpoints: GOOGLE_CLOUD.endpoints,
      });
    } finally {
      await s.close();
    }
  });

  test("a Cloud SQL connection with no API endpoints can be created", async () => {
    const connections = fakeConnectionStore();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections,
      baseUrl: "https://tenant.example",
    });
    try {
      // The stored config allows an empty endpoint list: a connection used
      // only for the Cloud SQL tunnel reaches no API host.
      const { connection } = await s.client.createConnection({
        alias: "sql-only",
        provider: "gcp",
        displayName: "Cloud SQL only",
        googleCloud: { ...GOOGLE_CLOUD, endpoints: [], cloudSqlPostgresInstance: "example-project:us-central1:prod" },
      });
      expect((await connections.get(connection!.id))?.config).toEqual({
        workloadIdentityProvider: GOOGLE_CLOUD.workloadIdentityProvider,
        serviceAccountEmail: GOOGLE_CLOUD.serviceAccountEmail,
        endpoints: [],
        cloudSqlPostgresInstance: "example-project:us-central1:prod",
      });
      // An older client sends this list back in an update.
      expect(connection!.googleCloud?.endpoints).toEqual([]);
    } finally {
      await s.close();
    }
  });

  test("create and update refuse a config that is not valid", async () => {
    const connections = fakeConnectionStore();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections,
      baseUrl: "https://tenant.example",
    });
    const create = (over: { configJson?: string; googleCloud?: typeof GOOGLE_CLOUD }) =>
      s.client.createConnection({ alias: "prod-readonly", provider: "gcp", displayName: "Production", ...over });
    try {
      for (const configJson of [
        "{",
        JSON.stringify({ settings: [] }),
        JSON.stringify({ settings: { ...GOOGLE_SETTINGS, endpoints: ["compute.googleapis.com"] } }),
        JSON.stringify({ settings: { ...GOOGLE_SETTINGS, private_key: "x" } }),
        JSON.stringify({ settings: { ...GOOGLE_SETTINGS, endpoints: "iamcredentials.googleapis.com" } }),
        JSON.stringify({ settings: { ...GOOGLE_SETTINGS, service_account_email: "reader@gmail.com" } }),
        JSON.stringify({ settings: { endpoints: "compute.googleapis.com" } }),
      ]) {
        await expectErr(create({ configJson }), Code.InvalidArgument);
      }
      for (const googleCloud of [
        { ...GOOGLE_CLOUD, endpoints: ["sts.mtls.googleapis.com"] },
        { ...GOOGLE_CLOUD, workloadIdentityProvider: "projects/123/providers/prod" },
        { ...GOOGLE_CLOUD, cloudSqlPostgresInstance: "https://sqladmin.googleapis.com" },
      ]) {
        await expectErr(create({ googleCloud }), Code.InvalidArgument);
      }
      // A request with no config at all is refused.
      await expectErr(create({}), Code.InvalidArgument);
      // A provider that is not a named connector has no connections to create.
      await expectErr(
        s.client.createConnection({ alias: "x", provider: "github", displayName: "x", googleCloud: GOOGLE_CLOUD }),
        Code.InvalidArgument,
      );
      await expectErr(
        s.client.createConnection({ alias: "x", provider: "nope", displayName: "x", googleCloud: GOOGLE_CLOUD }),
        Code.InvalidArgument,
      );
      expect(await connections.list()).toEqual([]);

      const { connection } = await create({ googleCloud: GOOGLE_CLOUD });
      await expectErr(
        s.client.updateConnection({
          id: connection!.id,
          alias: "prod-readonly",
          displayName: "Production",
          googleCloud: { ...GOOGLE_CLOUD, endpoints: ["iamcredentials.googleapis.com"] },
        }),
        Code.InvalidArgument,
      );
      expect((await connections.get(connection!.id))?.config.endpoints).toEqual(GOOGLE_CLOUD.endpoints);
    } finally {
      await s.close();
    }
  });

  test("useGenericIssuer moves a connection to the generic issuer, and an ordinary update keeps the issuer", async () => {
    const connections = fakeConnectionStore();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections,
      baseUrl: "https://tenant.example",
    });
    const update = (id: string, useGenericIssuer: boolean) =>
      s.client.updateConnection({
        id,
        alias: "prod-readonly",
        displayName: "Production",
        googleCloud: GOOGLE_CLOUD,
        useGenericIssuer,
      });
    try {
      const { connection } = await s.client.createConnection({
        alias: "prod-readonly",
        provider: "gcp",
        displayName: "Production",
        googleCloud: GOOGLE_CLOUD,
      });
      const id = connection!.id;
      // A connection from an earlier build.
      (await connections.get(id))!.genericOidcIssuer = false;

      const kept = await update(id, false);
      expect(kept.connection!.genericOidcIssuer).toBe(false);
      expect((await connections.get(id))?.genericOidcIssuer).toBe(false);
      expect((await s.client.getGoogleCloudSetup({ id })).issuer)
        .toBe("https://tenant.example/api/v1/integrations/google-cloud/oidc");

      const moved = await update(id, true);
      expect(moved.connection!.genericOidcIssuer).toBe(true);
      expect((await connections.get(id))?.genericOidcIssuer).toBe(true);
      expect((await s.client.getGoogleCloudSetup({ id })).issuer).toBe("https://tenant.example/api/v1/oidc");
      // The move needs a new test before the connection can be enabled.
      expect(moved.connection!.testedAt).toBe("");

      // An ordinary update does not move it back.
      expect((await update(id, false)).connection!.genericOidcIssuer).toBe(true);
    } finally {
      await s.close();
    }
  });

  test("GetConnectionSetup gives a Google Cloud connection the same script and Terraform as GetGoogleCloudSetup", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections: fakeConnectionStore(),
      baseUrl: "https://tenant.example",
      deploymentId: "tenant.example",
    });
    try {
      const { connection } = await s.client.createConnection({
        alias: "prod-readonly",
        provider: "gcp",
        displayName: "Production",
        googleCloud: { ...GOOGLE_CLOUD, cloudSqlPostgresInstance: "example-project:us-central1:prod" },
      });
      const id = connection!.id;
      const setup = await s.client.getConnectionSetup({ id });
      const google = await s.client.getGoogleCloudSetup({ id });
      expect(setup.script).toBe(google.gcloudScript);
      expect(setup.terraform).toBe(google.terraform);
      expect(setup.script).toContain("roles/cloudsql.instanceUser");
      expect(setup.terraform).toContain(`assertion.engrams_connection == '${id}'`);
      expect(setup).toMatchObject({
        issuer: "https://tenant.example/api/v1/oidc",
        currentIssuer: "https://tenant.example/api/v1/oidc",
        jwksUri: "https://tenant.example/api/v1/oidc/jwks",
        audience: GOOGLE_CLOUD.workloadIdentityProvider,
        subjectScope: "session",
      });
    } finally {
      await s.close();
    }
  });

  test("the Google Cloud connector has its settings on each connection", async () => {
    const minter = recordingMinter();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections: fakeConnectionStore(),
      baseUrl: "https://tenant.example",
      federated: minter,
    });
    try {
      await expectErr(
        s.client.setConnectorSettings({ provider: "gcp", settings: GOOGLE_SETTINGS }),
        Code.InvalidArgument,
      );
      const tested = await s.client.testConnector({ provider: "gcp", draftValues: {}, draftSettings: GOOGLE_SETTINGS });
      expect(tested.ok).toBe(false);
      expect(minter.calls).toHaveLength(0);
    } finally {
      await s.close();
    }
  });

  test("the catalog serves Google Cloud as a named federated provider with the extension's operations", async () => {
    invalidateRegistry();
    const s = await spawn({ getSession: makeGetSession("m"), connectors: fakeStore().store });
    try {
      const gcp = (await s.client.getIntegrationCatalog({})).providers.find((p) => p.provider === "gcp");
      expect(gcp).toMatchObject({
        credentialSource: "federated",
        connectionModel: "named",
        defaultConnectionId: "",
      });
      expect(gcp?.display?.name).toBe("Google Cloud");
      expect(gcp?.hosts).toContain("compute.googleapis.com");
      expect(gcp?.hosts).not.toContain("sts.googleapis.com");
      const capabilities = new Map(gcp!.capabilities.map((c) => [c.action, c]));
      expect(capabilities.size).toBe(googleCloudExtension.operations.length);
      for (const operation of googleCloudExtension.operations) {
        expect(capabilities.get(operation.action)).toMatchObject({
          access: operation.access,
          label: operation.label,
          host: operation.host ?? "",
          endpointRule: operation.endpointRule ?? "",
          requiresSetting: operation.requiresSetting ?? "",
        });
      }
      expect(capabilities.get("cloudsql.postgres.connect")?.requiresSetting)
        .toBe("cloud_sql_postgres_instance");
      // The access of a curated operation follows its REST verbs.
      for (const [action, policy] of Object.entries(CURATED_GOOGLE_OPERATIONS)) {
        const writes = policy.rest.methods.some((method) => method !== "GET");
        if (action === "logging.entries.list") continue; // a read that the API sends as POST
        expect(capabilities.get(action)?.access).toBe(writes ? "write" : "read");
      }
    } finally {
      await s.close();
    }
  });

  test("a provider default connection cannot be deleted", async () => {
    const connections = fakeConnectionStore();
    await connections.ensureDefault("github", "GitHub (default)");
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections,
      profiles: noProfiles,
    });
    try {
      await expectErr(
        s.client.deleteConnection({ id: "default-github" }),
        Code.FailedPrecondition,
      );
    } finally {
      await s.close();
    }
  });

  test("ListConnectors merges built-in seeds (read-only) with custom rows", async () => {
    const custom: ConnectorRow = {
      provider: "customco",
      config: JSON.parse(CUSTOM),
      createdAt: new Date("2026-01-02T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
    };
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore([custom]).store,
    });
    try {
      const r = await s.client.listConnectors({});
      const byProvider = new Map(r.connectors.map((c) => [c.provider, c]));
      expect(byProvider.get("github")?.builtin).toBe(true); // file seed
      expect(byProvider.get("datadog")?.builtin).toBe(true); // file seed
      expect(byProvider.get("customco")?.builtin).toBe(false); // custom
    } finally {
      await s.close();
    }
  });

  test("UpsertConnector validates + stores a custom connector", async () => {
    const { store, rec } = fakeStore();
    const connections = fakeConnectionStore();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: store,
      connections,
    });
    try {
      const r = await s.client.upsertConnector({ configJson: CUSTOM });
      expect(rec.upserts).toHaveLength(1);
      expect(rec.upserts[0]!.provider).toBe("customco");
      expect(r.connector?.provider).toBe("customco");
      expect(r.connector?.builtin).toBe(false);
      expect((await connections.getDefault("customco"))?.id).toBe("default-customco");
    } finally {
      await s.close();
    }
  });

  test("UpsertConnector rejects a built-in provider", async () => {
    const evil = JSON.stringify({ ...JSON.parse(CUSTOM), provider: "github" });
    const s = await spawn({ getSession: makeGetSession("a", "admin"), connectors: fakeStore().store });
    try {
      await expectErr(s.client.upsertConnector({ configJson: evil }), Code.InvalidArgument);
    } finally {
      await s.close();
    }
  });

  test("UpsertConnector rejects invalid JSON + invalid connectors", async () => {
    const s = await spawn({ getSession: makeGetSession("a", "admin"), connectors: fakeStore().store });
    try {
      await expectErr(s.client.upsertConnector({ configJson: "{not json" }), Code.InvalidArgument);
      // valid JSON, invalid connector (overbroad host wildcard rejected by parseConnector hardening)
      const bad = JSON.stringify({ ...JSON.parse(CUSTOM), hosts: ["*"] });
      await expectErr(s.client.upsertConnector({ configJson: bad }), Code.InvalidArgument);
    } finally {
      await s.close();
    }
  });

  test("DeleteConnector deletes custom; rejects built-in", async () => {
    const custom: ConnectorRow = {
      provider: "customco",
      config: JSON.parse(CUSTOM),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { store, rec } = fakeStore([custom]);
    const s = await spawn({ getSession: makeGetSession("a", "admin"), connectors: store });
    try {
      const r = await s.client.deleteConnector({ provider: "customco" });
      expect(r.deleted).toBe(true);
      expect(rec.deletes).toEqual(["customco"]);
      await expectErr(s.client.deleteConnector({ provider: "github" }), Code.InvalidArgument);
    } finally {
      await s.close();
    }
  });
});

describe("IntegrationService — connector status (redesign)", () => {
  const adminDeps = (
    names: string[],
    oauthCreds: Array<{ provider: string; status: string }> = [],
  ): IntegrationDeps => ({
    getSession: makeGetSession("a", "admin"),
    connectors: fakeStore().store,
    orgSecret: fakeOrgSecret(names).client,
    mint: fakeMint(),
    oauthCredential: fakeOauthCredential(oauthCreds),
  });

  test("inject connected ⇔ secretRef present; mint connected ⇔ all required fields present", async () => {
    const s = await spawn(adminDeps(["datadog-api-key", "datadog-app-key", "github_app.app_id", "github_app.private_key_pem"]));
    try {
      const by = new Map((await s.client.listConnectors({})).connectors.map((c) => [c.provider, c]));
      expect(by.get("datadog")?.status).toBe("connected"); // both inject secretRefs present
      expect(by.get("github")?.status).toBe("connected"); // both mint fields present
    } finally {
      await s.close();
    }
  });

  test("an oauth connector's status comes from the sealed store (ADR 0106 addendum)", async () => {
    // No credential row -> available; a connected row -> connected; a broken
    // row (refresh terminally rejected) -> needs_reconnect.
    for (const [creds, expected] of [
      [[], "available"],
      [[{ provider: "slack", status: "connected" }], "connected"],
      // `expired` is degraded, not transient: the scanner refreshes hours
      // AHEAD of expiry, so reaching it means refresh has been failing and
      // guest requests are already 401ing — surface it.
      [[{ provider: "slack", status: "expired" }], "needs_reconnect"],
      [[{ provider: "slack", status: "broken" }], "needs_reconnect"],
      [[{ provider: "slack", status: "revoked" }], "needs_reconnect"],
    ] as const) {
      const s = await spawn(adminDeps([], [...creds]));
      try {
        const by = new Map((await s.client.listConnectors({})).connectors.map((c) => [c.provider, c]));
        expect(by.get("slack")?.status).toBe(expected);
      } finally {
        await s.close();
      }
    }
  });

  test("a failing OAuth listing degrades ONLY oauth statuses, not inject/mint", async () => {
    const failing: OauthCredentialAccess = {
      async listCredentials() {
        throw new Error("coordinator briefly unreachable");
      },
    };
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      orgSecret: fakeOrgSecret(["datadog-api-key", "datadog-app-key"]).client,
      mint: fakeMint(),
      oauthCredential: failing,
    });
    try {
      const by = new Map((await s.client.listConnectors({})).connectors.map((c) => [c.provider, c]));
      // The inject connector's org secrets resolved fine — it stays connected.
      expect(by.get("datadog")?.status).toBe("connected");
      // Only the oauth-facet connector degrades to available.
      expect(by.get("slack")?.status).toBe("available");
    } finally {
      await s.close();
    }
  });

  test("available when credentials are absent", async () => {
    const s = await spawn(adminDeps([]));
    try {
      const by = new Map((await s.client.listConnectors({})).connectors.map((c) => [c.provider, c]));
      expect(by.get("datadog")?.status).toBe("available");
      expect(by.get("github")?.status).toBe("available");
    } finally {
      await s.close();
    }
  });

  test("mint stays available until EVERY required field is present", async () => {
    const s = await spawn(adminDeps(["github_app.app_id"])); // missing private_key_pem
    try {
      const by = new Map((await s.client.listConnectors({})).connectors.map((c) => [c.provider, c]));
      expect(by.get("github")?.status).toBe("available");
    } finally {
      await s.close();
    }
  });
});

describe("GetIntegrationCatalog (member-readable)", () => {
  test("anon → Unauthenticated; a member gets the derived catalog", async () => {
    invalidateRegistry();
    const anon = await spawn({ getSession: makeGetSession(null), connectors: fakeStore().store });
    try {
      await expectErr(anon.client.getIntegrationCatalog({}), Code.Unauthenticated);
    } finally {
      await anon.close();
    }
    const mem = await spawn({ getSession: makeGetSession("m"), connectors: fakeStore().store });
    try {
      const r = await mem.client.getIntegrationCatalog({});
      const by = new Map(r.providers.map((p) => [p.provider, p]));
      expect(by.get("github")?.display?.name).toBe("GitHub");
      expect(by.get("github")?.defaultConnectionId).toBe("default-github");
      expect(by.get("github")?.display?.icon?.mono).toBe("GH");
      expect(by.get("datadog")?.credentialSource).toBe("inject");
      const ghCaps = new Map(by.get("github")!.capabilities.map((c) => [c.action, c]));
      expect(ghCaps.get("pulls:write")?.access).toBe("write");
      expect(ghCaps.get("pulls:write")?.asset).toBe("pull_request");
      expect(ghCaps.get("contents:read")?.access).toBe("read");
    } finally {
      await mem.close();
    }
  });

  test("carries no secret material", async () => {
    invalidateRegistry();
    const mem = await spawn({ getSession: makeGetSession("m"), connectors: fakeStore().store });
    try {
      const r = await mem.client.getIntegrationCatalog({});
      // Match the inject KEYS as quoted JSON ("secretRef"/"template"), not bare
      // substrings — else a legitimate capability action like SendGrid's
      // `templates:read` trips the `template` guard. Secret VALUES/kinds stay bare.
      expect(JSON.stringify(r)).not.toMatch(/"secretRef"|"template"|datadog-api-key|github_app|DD-API-KEY/);
    } finally {
      await mem.close();
    }
  });
});

describe("SetMintCredential", () => {
  test("anon → Unauthenticated; member → PermissionDenied", async () => {
    const anon = await spawn({ getSession: makeGetSession(null), connectors: fakeStore().store, mint: fakeMint() });
    try {
      await expectErr(anon.client.setMintCredential({ provider: "github", kind: "github_app", values: {} }), Code.Unauthenticated);
    } finally {
      await anon.close();
    }
    const mem = await spawn({ getSession: makeGetSession("m"), connectors: fakeStore().store, mint: fakeMint() });
    try {
      await expectErr(mem.client.setMintCredential({ provider: "github", kind: "github_app", values: {} }), Code.PermissionDenied);
    } finally {
      await mem.close();
    }
  });

  test("seals each non-blank field as `<kind>.<field>`", async () => {
    const os = fakeOrgSecret();
    const s = await spawn({ getSession: makeGetSession("a", "admin"), connectors: fakeStore().store, orgSecret: os.client, mint: fakeMint() });
    try {
      const r = await s.client.setMintCredential({
        provider: "github",
        kind: "github_app",
        values: { app_id: "1357924", private_key_pem: "-----BEGIN RSA PRIVATE KEY-----" },
      });
      expect(new Set(r.secretNames)).toEqual(new Set(["github_app.app_id", "github_app.private_key_pem"]));
      expect(os.puts.map((p) => p.name).sort()).toEqual(["github_app.app_id", "github_app.private_key_pem"]);
    } finally {
      await s.close();
    }
  });

  test("skips blank values (leave-unchanged for the Replace flow)", async () => {
    const os = fakeOrgSecret();
    const s = await spawn({ getSession: makeGetSession("a", "admin"), connectors: fakeStore().store, orgSecret: os.client, mint: fakeMint() });
    try {
      const r = await s.client.setMintCredential({ provider: "github", kind: "github_app", values: { app_id: "1357924", private_key_pem: "" } });
      expect(r.secretNames).toEqual(["github_app.app_id"]);
      expect(os.puts).toHaveLength(1);
    } finally {
      await s.close();
    }
  });

  test("rejects unknown kind / unknown field / provider mismatch", async () => {
    const os = fakeOrgSecret();
    const s = await spawn({ getSession: makeGetSession("a", "admin"), connectors: fakeStore().store, orgSecret: os.client, mint: fakeMint() });
    try {
      await expectErr(s.client.setMintCredential({ provider: "github", kind: "nope", values: {} }), Code.InvalidArgument);
      await expectErr(s.client.setMintCredential({ provider: "github", kind: "github_app", values: { bogus: "x" } }), Code.InvalidArgument);
      await expectErr(s.client.setMintCredential({ provider: "gitlab", kind: "github_app", values: { app_id: "1" } }), Code.InvalidArgument);
      expect(os.puts).toHaveLength(0);
    } finally {
      await s.close();
    }
  });
});

describe("UploadConnectorLogo + catalog overlay", () => {
  test("anon → Unauthenticated; member → PermissionDenied", async () => {
    const anon = await spawn({ getSession: makeGetSession(null), connectors: fakeStore().store });
    try {
      await expectErr(anon.client.uploadConnectorLogo({ provider: "github", data: PNG_BYTES, mediaType: "" }), Code.Unauthenticated);
    } finally {
      await anon.close();
    }
    const mem = await spawn({ getSession: makeGetSession("m"), connectors: fakeStore().store });
    try {
      await expectErr(mem.client.uploadConnectorLogo({ provider: "github", data: PNG_BYTES, mediaType: "" }), Code.PermissionDenied);
    } finally {
      await mem.close();
    }
  });

  test("stores a sniffed PNG / SVG for an existing connector + returns the serve URL", async () => {
    invalidateRegistry();
    const fl = fakeLogoStore();
    const s = await spawn({ getSession: makeGetSession("a", "admin"), connectors: fakeStore().store, connectorLogos: fl.store });
    try {
      const r = await s.client.uploadConnectorLogo({ provider: "github", data: PNG_BYTES, mediaType: "" });
      expect(r.logoUrl).toBe("/api/v1/integrations/github/logo");
      expect(fl.rows.get("github")?.mediaType).toBe("image/png");
      await s.client.uploadConnectorLogo({ provider: "datadog", data: SVG_BYTES, mediaType: "" });
      expect(fl.rows.get("datadog")?.mediaType).toBe("image/svg+xml");
    } finally {
      await s.close();
    }
  });

  test("rejects unknown provider / non-image / oversized; empty data clears", async () => {
    invalidateRegistry();
    const fl = fakeLogoStore({ github: { mediaType: "image/png", data: Buffer.from(PNG_BYTES) } });
    const s = await spawn({ getSession: makeGetSession("a", "admin"), connectors: fakeStore().store, connectorLogos: fl.store });
    try {
      await expectErr(s.client.uploadConnectorLogo({ provider: "nope", data: PNG_BYTES, mediaType: "" }), Code.InvalidArgument);
      await expectErr(s.client.uploadConnectorLogo({ provider: "github", data: new TextEncoder().encode("not an image"), mediaType: "" }), Code.InvalidArgument);
      await expectErr(s.client.uploadConnectorLogo({ provider: "github", data: new Uint8Array(512 * 1024 + 1), mediaType: "" }), Code.InvalidArgument);
      const cleared = await s.client.uploadConnectorLogo({ provider: "github", data: new Uint8Array(0), mediaType: "" });
      expect(cleared.logoUrl).toBe("");
      expect(fl.rows.has("github")).toBe(false);
    } finally {
      await s.close();
    }
  });

  test("getIntegrationCatalog overlays icon.logo only for providers that have one", async () => {
    invalidateRegistry();
    const fl = fakeLogoStore({ github: { mediaType: "image/png", data: Buffer.from(PNG_BYTES) } });
    const s = await spawn({ getSession: makeGetSession("m"), connectors: fakeStore().store, connectorLogos: fl.store });
    try {
      const by = new Map((await s.client.getIntegrationCatalog({})).providers.map((p) => [p.provider, p]));
      expect(by.get("github")?.display?.icon?.logo).toBe("/api/v1/integrations/github/logo");
      expect(by.get("datadog")?.display?.icon?.logo).toBe(""); // no uploaded logo → monogram
    } finally {
      await s.close();
    }
  });

  test("deleteConnector also clears the connector's logo", async () => {
    invalidateRegistry();
    const custom: ConnectorRow = { provider: "customco", config: JSON.parse(CUSTOM), createdAt: new Date(), updatedAt: new Date() };
    const fl = fakeLogoStore({ customco: { mediaType: "image/png", data: Buffer.from(PNG_BYTES) } });
    const s = await spawn({ getSession: makeGetSession("a", "admin"), connectors: fakeStore([custom]).store, connectorLogos: fl.store });
    try {
      await s.client.deleteConnector({ provider: "customco" });
      expect(fl.rows.has("customco")).toBe(false);
    } finally {
      await s.close();
    }
  });
});

describe("TestConnector", () => {
  test("anon → Unauthenticated; member → PermissionDenied", async () => {
    const anon = await spawn({ getSession: makeGetSession(null), connectors: fakeStore().store, mint: fakeMint() });
    try {
      await expectErr(anon.client.testConnector({ provider: "datadog", draftValues: {} }), Code.Unauthenticated);
    } finally {
      await anon.close();
    }
    const mem = await spawn({ getSession: makeGetSession("m"), connectors: fakeStore().store, mint: fakeMint() });
    try {
      await expectErr(mem.client.testConnector({ provider: "datadog", draftValues: {} }), Code.PermissionDenied);
    } finally {
      await mem.close();
    }
  });

  test("builds the inject spec with ALL headers, drafts keyed by secret ref (ADR 0058)", async () => {
    const op = fakeIntegrationOp();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      mint: fakeMint(),
      integrationOp: op.client,
    });
    try {
      const r = await s.client.testConnector({
        provider: "datadog",
        draftValues: { "datadog-api-key": "dd-key", "datadog-app-key": "dd-app" },
      });
      expect(r.ok).toBe(true);
      expect(r.message).toContain("datadoghq");
      // ADR 0058: EVERY injected header is probed; drafts keyed by org-secret ref.
      // The probe targets the connector's `test.path` (Datadog's `/` 307s to a
      // public page, so the test must hit an endpoint that needs both keys).
      expect(op.calls[0]).toMatchObject({
        provider: "datadog",
        host: "api.datadoghq.com",
        method: "GET",
        path: "/api/v1/dashboard",
        credential: {
          source: "inject",
          injects: [
            { header: "DD-API-KEY", template: "{}", secretRef: "datadog-api-key", draftSecret: "dd-key" },
            {
              header: "DD-APPLICATION-KEY",
              template: "{}",
              secretRef: "datadog-app-key",
              draftSecret: "dd-app",
            },
          ],
        },
      });
    } finally {
      await s.close();
    }
  });

  test("incident.io tests the draft key against the identity endpoint", async () => {
    const op = fakeIntegrationOp(200, { identity: { name: "test" } });
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      mint: fakeMint(),
      integrationOp: op.client,
    });
    try {
      const result = await s.client.testConnector({
        provider: "incident_io",
        draftValues: { "incident_io.api_key": "test-key" },
      });
      expect(result.ok).toBe(true);
      expect(op.calls).toHaveLength(1);
      expect(op.calls[0]).toMatchObject({
        host: "api.incident.io",
        method: "GET",
        path: "/v1/identity",
        credential: {
          source: "inject",
          injects: [
            { header: "Authorization", template: "Bearer {}", secretRef: "incident_io.api_key", draftSecret: "test-key" },
          ],
        },
      });
    } finally {
      await s.close();
    }
  });

  test.each(["", "<html>Sign in</html>", '{"ok":true}', '{"identity":[]}', '{"identity":{}}'])(
    "incident.io rejects an unexpected successful probe body %s",
    async (body) => {
      const s = await spawn({
        getSession: makeGetSession("a", "admin"),
        connectors: fakeStore().store,
        mint: fakeMint(),
        integrationOp: {
          async runIntegrationOp() {
            return { status: 200, body: new TextEncoder().encode(body) };
          },
        },
      });
      try {
        const result = await s.client.testConnector({ provider: "incident_io", draftValues: {} });
        expect(result.ok).toBe(false);
        expect(result.message).toContain("unexpected response");
        expect(result.message).not.toContain("Sign in");
      } finally {
        await s.close();
      }
    },
  );

  test.each([307, 404, 429, 503])("incident.io cannot verify a key after HTTP %i", async (status) => {
    const op = fakeIntegrationOp(status, { error: "upstream details" });
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      mint: fakeMint(),
      integrationOp: op.client,
    });
    try {
      const result = await s.client.testConnector({ provider: "incident_io", draftValues: {} });
      expect(result.ok).toBe(false);
      expect(result.message).toContain(`HTTP ${status}`);
      expect(result.message).not.toContain("rejected the credential");
      expect(result.message).not.toContain("upstream details");
    } finally {
      await s.close();
    }
  });

  test("a custom host with no root route can still connect without a defined test endpoint", async () => {
    const op = fakeIntegrationOp(404);
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      mint: fakeMint(),
      integrationOp: op.client,
    });
    try {
      await s.client.upsertConnector({ configJson: CUSTOM });
      const result = await s.client.testConnector({ provider: "customco", draftValues: {} });
      expect(op.calls[0]?.path).toBe("/");
      expect(result.ok).toBe(true);
      expect(result.message).not.toContain("credential accepted");
    } finally {
      invalidateRegistry();
      await s.close();
    }
  });

  test("a 200 body-auth failure (Slack ok:false) reports a rejected credential", async () => {
    const op = fakeIntegrationOp(200, { ok: false, error: "invalid_auth" });
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      mint: fakeMint(),
      integrationOp: op.client,
    });
    try {
      const r = await s.client.testConnector({ provider: "datadog", draftValues: {} });
      expect(r.ok).toBe(false);
      expect(r.message).toContain("invalid_auth");
    } finally {
      await s.close();
    }
  });

  test("a 401 from the host reports a rejected credential", async () => {
    const op = fakeIntegrationOp(401);
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      mint: fakeMint(),
      integrationOp: op.client,
    });
    try {
      const r = await s.client.testConnector({ provider: "datadog", draftValues: {} });
      expect(r.ok).toBe(false);
      expect(r.message).toContain("rejected the credential");
    } finally {
      await s.close();
    }
  });

  test("builds the mint spec (kind + draft fields) from the registry", async () => {
    const op = fakeIntegrationOp();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      mint: fakeMint(),
      integrationOp: op.client,
    });
    try {
      await s.client.testConnector({ provider: "github", draftValues: { app_id: "1357924" } });
      expect(op.calls[0]).toMatchObject({
        provider: "github",
        credential: { source: "mint", mintKind: "github_app" },
      });
      const cred = op.calls[0]!.credential as Record<string, unknown>;
      expect((cred.mintDraftFields as Record<string, string>).app_id).toBe("1357924");
    } finally {
      await s.close();
    }
  });

  test("rejects an unknown connector", async () => {
    const s = await spawn({ getSession: makeGetSession("a", "admin"), connectors: fakeStore().store, mint: fakeMint() });
    try {
      await expectErr(s.client.testConnector({ provider: "nope", draftValues: {} }), Code.InvalidArgument);
    } finally {
      await s.close();
    }
  });
});

describe("SetConnectorSettings + the settings-aware probe (the `settings` facet)", () => {
  const admin = () => ({
    getSession: makeGetSession("a", "admin"),
    connectors: fakeStore().store,
    mint: fakeMint(),
    orgSecret: fakeOrgSecret(["cortex.api_key"]).client,
  });

  test("anon → Unauthenticated; member → PermissionDenied", async () => {
    const anon = await spawn({ getSession: makeGetSession(null), connectors: fakeStore().store });
    try {
      await expectErr(anon.client.setConnectorSettings({ provider: "cortex", settings: {} }), Code.Unauthenticated);
    } finally {
      await anon.close();
    }
    const mem = await spawn({ getSession: makeGetSession("u"), connectors: fakeStore().store });
    try {
      await expectErr(mem.client.setConnectorSettings({ provider: "cortex", settings: {} }), Code.PermissionDenied);
    } finally {
      await mem.close();
    }
  });

  test("stores validated values on the default connection and serves them back", async () => {
    const connections = fakeConnectionStore();
    const s = await spawn({ ...admin(), connections });
    try {
      const r = await s.client.setConnectorSettings({
        provider: "cortex",
        settings: { api_host: "api.eu.cortex.io" },
      });
      expect(r.connector?.settings).toEqual({ api_host: "api.eu.cortex.io" });
      expect(r.connector?.builtin).toBe(true);
      expect(r.connector?.status).toBe("connected");
      const row = await connections.getDefault("cortex");
      expect(row?.config).toEqual({ settings: { api_host: "api.eu.cortex.io" } });
      // The admin rows and the member catalog both read the stored host.
      const list = await s.client.listConnectors({});
      expect(list.connectors.find((c) => c.provider === "cortex")?.settings).toEqual({
        api_host: "api.eu.cortex.io",
      });
      const cat = await s.client.getIntegrationCatalog({});
      const cortex = cat.providers.find((p) => p.provider === "cortex")!;
      expect(cortex.hosts).toEqual(["api.eu.cortex.io"]);
      expect(cortex.display?.featured).toBe(true);
      // A self-hosted value is an exact hostname.
      const self = await s.client.setConnectorSettings({
        provider: "cortex",
        settings: { api_host: "cortex-api.example.com" },
      });
      expect(self.connector?.settings).toEqual({ api_host: "cortex-api.example.com" });
      // Clearing the map restores the default.
      await s.client.setConnectorSettings({ provider: "cortex", settings: {} });
      const back = await s.client.getIntegrationCatalog({});
      expect(back.providers.find((p) => p.provider === "cortex")?.hosts).toEqual(["api.getcortexapp.com"]);
    } finally {
      await s.close();
    }
  });

  test("rejects an unknown setting, a bad host, and a connector without settings", async () => {
    const s = await spawn(admin());
    try {
      await expectErr(
        s.client.setConnectorSettings({ provider: "cortex", settings: { region: "eu" } }),
        Code.InvalidArgument,
      );
      await expectErr(
        s.client.setConnectorSettings({ provider: "cortex", settings: { api_host: "https://api.eu.cortex.io" } }),
        Code.InvalidArgument,
      );
      await expectErr(
        s.client.setConnectorSettings({ provider: "cortex", settings: { api_host: "*.cortex.io" } }),
        Code.InvalidArgument,
      );
      await expectErr(
        s.client.setConnectorSettings({ provider: "datadog", settings: { api_host: "x.y" } }),
        Code.InvalidArgument,
      );
      await expectErr(s.client.setConnectorSettings({ provider: "nope", settings: {} }), Code.InvalidArgument);
    } finally {
      await s.close();
    }
  });

  test("TestConnector probes the draft host, else the stored host, else the default", async () => {
    const op = fakeIntegrationOp();
    const connections = fakeConnectionStore();
    const s = await spawn({ ...admin(), integrationOp: op.client, connections });
    try {
      await s.client.testConnector({ provider: "cortex", draftValues: { "cortex.api_key": "k" } });
      expect(op.calls[0]).toMatchObject({ host: "api.getcortexapp.com", path: "/api/v1/catalog/definitions" });

      await s.client.testConnector({
        provider: "cortex",
        draftValues: { "cortex.api_key": "k" },
        draftSettings: { api_host: "api.eu.cortex.io" },
      });
      expect(op.calls[1]).toMatchObject({ host: "api.eu.cortex.io" });

      await s.client.setConnectorSettings({ provider: "cortex", settings: { api_host: "cortex-api.example.com" } });
      await s.client.testConnector({ provider: "cortex", draftValues: {} });
      expect(op.calls[2]).toMatchObject({ host: "cortex-api.example.com" });

      // A bad draft never reaches the coordinator: it is reported, not probed.
      const bad = await s.client.testConnector({
        provider: "cortex",
        draftValues: {},
        draftSettings: { api_host: "https://nope" },
      });
      expect(bad.ok).toBe(false);
      expect(bad.message).toMatch(/API host/);
      expect(op.calls).toHaveLength(3);
    } finally {
      await s.close();
    }
  });
});

describe("federated connectors: Test and the trust setup", () => {
  const TENANT = "11111111-1111-4111-8111-111111111111";
  const CLIENT = "22222222-2222-4222-8222-222222222222";
  const settings = { tenant_id: TENANT, client_id: CLIENT };
  const entraRow = (config: unknown = entraGraph): ConnectorRow => ({
    provider: "entra_graph",
    config,
    createdAt: new Date("2026-01-02T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
  });
  const profileScoped = {
    ...entraGraph,
    credential: {
      ...entraGraph.credential,
      federated: { ...entraGraph.credential.federated, subjectScope: "profile" },
    },
  };
  /** Profiles by id, each with the connection ids it grants. */
  const profilesGranting = (byId: Record<string, string[]>) => ({
    async list() {
      return [];
    },
    async get(id: string) {
      const granted = byId[id];
      return granted
        ? { id, integrationGrants: granted.map((connectionId) => ({ connectionId, operation: "users:read" })) }
        : null;
    },
  }) as unknown as ProfileStore;

  async function harness(over: Partial<IntegrationDeps> = {}, config: unknown = entraGraph) {
    // The merged registry is cached for the process; each harness has its own connector rows.
    invalidateRegistry();
    const minted: Array<{ connection: FederatedConnection; identity: MintIdentity }> = [];
    const probes: GuardedRequest[] = [];
    const connections = fakeConnectionStore();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore([entraRow(config)]).store,
      connections,
      baseUrl: "https://tenant.example",
      deploymentId: "tenant.example",
      federated: {
        async mint(connection, identity) {
          minted.push({ connection, identity });
          return { token: "access-1", expiresAt: new Date("2026-07-31T12:30:00Z") };
        },
      },
      https: async (request) => {
        probes.push(request);
        return { status: 200, body: "{}" };
      },
      ...over,
    });
    return { s, minted, probes, connections };
  }

  test("Test runs one exchange as the connection, then the probe with the token", async () => {
    const { s, minted, probes } = await harness();
    try {
      const r = await s.client.testConnector({ provider: "entra_graph", draftValues: {}, draftSettings: settings });
      expect(r).toMatchObject({ ok: true });
      expect(minted).toHaveLength(1);
      expect(minted[0]?.connection.federated).toMatchObject({
        tokenUrl: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
        clientId: CLIENT,
        subjectScope: "connection",
      });
      expect(minted[0]?.identity).toMatchObject({
        connectionId: "default-entra_graph",
        provider: "entra_graph",
        profileId: null,
      });
      // The session id of a test mint is a fresh UUID.
      expect(minted[0]?.identity.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(probes).toEqual([{
        url: "https://graph.microsoft.com/v1.0/organization",
        method: "GET",
        headers: { Authorization: "Bearer access-1" },
      }]);
    } finally {
      await s.close();
    }
  });

  test("Test reports a refused probe and a failed exchange as a failed test", async () => {
    const refused = await harness({ https: async () => ({ status: 403, body: "no" }) });
    try {
      const r = await refused.s.client.testConnector({ provider: "entra_graph", draftValues: {}, draftSettings: settings });
      expect(r.ok).toBe(false);
    } finally {
      await refused.s.close();
    }
    const failed = await harness({
      federated: {
        async mint() {
          throw new Error("the token endpoint refused the assertion");
        },
      },
    });
    try {
      const r = await failed.s.client.testConnector({ provider: "entra_graph", draftValues: {}, draftSettings: settings });
      expect(r).toMatchObject({ ok: false, message: "the token endpoint refused the assertion" });
      expect(failed.probes).toHaveLength(0);
    } finally {
      await failed.s.close();
    }
  });

  test("Test mints nothing when a setting is absent", async () => {
    const { s, minted } = await harness();
    try {
      const r = await s.client.testConnector({ provider: "entra_graph", draftValues: {}, draftSettings: {} });
      expect(r.ok).toBe(false);
      expect(minted).toHaveLength(0);
    } finally {
      await s.close();
    }
  });

  test("Test mints nothing when the deployment URL is not one an identity provider can reach", async () => {
    const { s, minted } = await harness({ baseUrl: "http://localhost:8080" });
    try {
      const r = await s.client.testConnector({ provider: "entra_graph", draftValues: {}, draftSettings: settings });
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/^An identity provider cannot trust this deployment/);
      expect(minted).toHaveLength(0);
    } finally {
      await s.close();
    }
  });

  test("a profile subject needs a profile that exists and grants the connection", async () => {
    const { s, minted } = await harness(
      { profiles: profilesGranting({ "p-grants": ["default-entra_graph"], "p-other": ["connection-9"] }) },
      profileScoped,
    );
    try {
      const test = (profileId: string) =>
        s.client.testConnector({ provider: "entra_graph", draftValues: {}, draftSettings: settings, profileId });
      expect((await test("")).message).toMatch(/^Select a profile/);
      expect((await test("p-absent")).ok).toBe(false);
      expect((await test("p-other")).ok).toBe(false);
      expect(minted).toHaveLength(0);
      expect((await test("p-grants")).ok).toBe(true);
      expect(minted[0]?.identity.profileId).toBe("p-grants");
    } finally {
      await s.close();
    }
  });

  test("a profile given for a connection subject must also grant the connection", async () => {
    const { s, minted } = await harness({ profiles: profilesGranting({ "p-other": ["connection-9"] }) });
    try {
      const r = await s.client.testConnector({
        provider: "entra_graph",
        draftValues: {},
        draftSettings: settings,
        profileId: "p-other",
      });
      expect(r.ok).toBe(false);
      expect(minted).toHaveLength(0);
    } finally {
      await s.close();
    }
  });

  test("GetConnectionSetup gives the values the identity provider must trust", async () => {
    const { s, connections } = await harness();
    try {
      await s.client.setConnectorSettings({ provider: "entra_graph", settings });
      const row = await connections.getDefault("entra_graph");
      const setup = await s.client.getConnectionSetup({ id: row!.id });
      expect(setup).toMatchObject({
        issuer: "https://tenant.example/api/v1/oidc",
        jwksUri: "https://tenant.example/api/v1/oidc/jwks",
        audience: "api://AzureADTokenExchange",
        subjectScope: "connection",
        subject: `connection:${row!.id}`,
        subjectFormat: `connection:${row!.id}`,
      });
    } finally {
      await s.close();
    }
  });

  test("GetConnectionSetup gives an exact profile subject only when a profile is named", async () => {
    const { s, connections } = await harness(
      { profiles: profilesGranting({ "p-1": [] }) },
      profileScoped,
    );
    try {
      const row = await connections.ensureDefault("entra_graph", "Microsoft Graph");
      const open = await s.client.getConnectionSetup({ id: row.id });
      expect(open.subject).toBe("");
      expect(open.subjectFormat).toBe(`profile:<profile-id>:connection:${row.id}`);
      const exact = await s.client.getConnectionSetup({ id: row.id, profileId: "p-1" });
      expect(exact.subject).toBe(`profile:p-1:connection:${row.id}`);
      await expectErr(s.client.getConnectionSetup({ id: row.id, profileId: "p-absent" }), Code.NotFound);
    } finally {
      await s.close();
    }
  });

  test("a custom named connector has no default connection, and its connections carry their own settings", async () => {
    invalidateRegistry();
    const minted: FederatedConnection[] = [];
    const connections = fakeConnectionStore();
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      connectors: fakeStore().store,
      connections,
      baseUrl: "https://tenant.example",
      federated: {
        async mint(connection) {
          minted.push(connection);
          return { token: "access-1", expiresAt: new Date("2026-07-31T12:30:00Z") };
        },
      },
    });
    try {
      await s.client.upsertConnector({
        configJson: JSON.stringify({ ...entraGraph, provider: "entra_named", connectionModel: "named" }),
      });
      expect(await connections.list()).toEqual([]);
      // Settings belong to each connection, not to the connector.
      await expectErr(s.client.setConnectorSettings({ provider: "entra_named", settings }), Code.InvalidArgument);

      const { connection } = await s.client.createConnection({
        alias: "tenant-one",
        provider: "entra_named",
        displayName: "Tenant one",
        configJson: JSON.stringify({ settings }),
      });
      expect((await connections.get(connection!.id))?.config).toEqual({ settings });
      expect(JSON.parse(connection!.configJson)).toEqual({ settings });
      expect(connection!.googleCloud).toBeUndefined();
      // The legacy Google Cloud message is not a config for this provider.
      await expectErr(
        s.client.createConnection({
          alias: "tenant-two",
          provider: "entra_named",
          displayName: "Tenant two",
          googleCloud: {
            workloadIdentityProvider:
              "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/prod",
            serviceAccountEmail: "reader@customer.iam.gserviceaccount.com",
            endpoints: ["compute.googleapis.com"],
            cloudSqlPostgresInstance: "",
          },
        }),
        Code.InvalidArgument,
      );

      expect((await s.client.testConnection({ id: connection!.id })).ok).toBe(true);
      expect(minted[0]?.federated).toMatchObject({
        tokenUrl: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
        clientId: CLIENT,
      });
    } finally {
      await s.close();
      invalidateRegistry();
    }
  });

  test("a custom connector cannot take the key of a named-connection provider", async () => {
    const { s } = await harness();
    try {
      await expectErr(
        s.client.upsertConnector({ configJson: JSON.stringify({ ...entraGraph, provider: "gcp" }) }),
        Code.InvalidArgument,
      );
    } finally {
      await s.close();
    }
  });

  test("GetConnectionSetup refuses a connection with another credential source", async () => {
    const { s, connections } = await harness();
    try {
      const row = await connections.ensureDefault("datadog", "Datadog");
      await expectErr(s.client.getConnectionSetup({ id: row.id }), Code.FailedPrecondition);
      await expectErr(s.client.getConnectionSetup({ id: "absent" }), Code.NotFound);
    } finally {
      await s.close();
    }
  });
});
