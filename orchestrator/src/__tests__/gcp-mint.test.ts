/** Minting a Google Cloud credential: the STS token exchange, then service account impersonation. */

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { GOOGLE_OAUTH_SCOPES, googleOAuthScope } from "../connectors/gcp-extension.ts";
import {
  connectionSettings,
  connectorRegistry,
  parseConnector,
  resolveConnectorFederated,
  type Connector,
} from "../connectors/registry.ts";
import type { IntegrationOidcKeyStore } from "../db/integration-oidc-keys.ts";
import type { FederatedSpec } from "../integrations/federated-exchange.ts";
import { makeFederatedMinter, type FederatedConnection } from "../integrations/federated-mint.ts";
import type { GuardedRequest, GuardedResponse } from "../integrations/guarded-https.ts";
import { makeOidcSigner, type MintIdentity } from "../integrations/oidc.ts";

const PROVIDER =
  "//iam.googleapis.com/projects/123456/locations/global/" +
  "workloadIdentityPools/engrams/providers/engrams-oidc";
const SERVICE_ACCOUNT = "engram-reader@customer.iam.gserviceaccount.com";
const IAM_URL =
  "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" +
  "engram-reader%40customer.iam.gserviceaccount.com:generateAccessToken";
const NOW = new Date("2026-07-31T12:00:00.000Z");

const IDENTITY: MintIdentity = {
  sessionId: "11111111-1111-4111-8111-111111111111",
  organizationId: "tenant-1",
  connectionId: "connection-1",
  provider: "gcp",
  userId: "user-1",
  profileId: "profile-1",
  profileSnapshotId: "profile-snapshot-1",
};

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

const signer = makeOidcSigner({ keys: signingKeys(), now: () => NOW, randomId: () => "jti-1" });

function decodePart(token: string, index: number): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[index]!, "base64url").toString("utf8"));
}

function googleConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workloadIdentityProvider: PROVIDER,
    serviceAccountEmail: SERVICE_ACCOUNT,
    endpoints: ["compute.googleapis.com"],
    ...over,
  };
}

/** A Google Cloud connection with its exchange resolved from the built-in connector. */
function googleConnection(
  config: Record<string, unknown> = googleConfig(),
  genericOidcIssuer?: boolean,
): FederatedConnection {
  const connector = connectorRegistry().get("gcp");
  if (!connector) throw new Error("the built-in gcp connector is missing");
  return {
    provider: "gcp",
    ...(genericOidcIssuer === undefined ? {} : { genericOidcIssuer }),
    federated: resolved(connector, connectionSettings({ provider: "gcp", config })),
    config,
  };
}

/** The exchange a connector resolves from `settings`; the test needs one. */
function resolved(connector: Connector, settings: Record<string, string>): FederatedSpec {
  const spec = resolveConnectorFederated(connector, settings);
  if (!spec) throw new Error(`"${connector.provider}" resolves no exchange`);
  return spec;
}

/** A fake Google: STS answers first, then IAM Credentials. */
function fakeGoogle(
  sts: GuardedResponse = {
    status: 200,
    body: JSON.stringify({ access_token: "federated-token", expires_in: 3600, token_type: "Bearer" }),
  },
  iam: GuardedResponse = {
    status: 200,
    body: JSON.stringify({ accessToken: "service-account-token", expireTime: "2026-07-31T12:15:00.000Z" }),
  },
) {
  const calls: GuardedRequest[] = [];
  const https = async (request: GuardedRequest): Promise<GuardedResponse> => {
    calls.push(request);
    return request.url === "https://sts.googleapis.com/v1/token" ? sts : iam;
  };
  return { calls, https };
}

describe("the gcp connector's exchange", () => {
  test("resolves the STS token exchange from a connection's settings", () => {
    const expected: FederatedSpec = {
      exchange: "token_exchange",
      tokenUrl: "https://sts.googleapis.com/v1/token",
      audience: PROVIDER,
      scopes: [GOOGLE_OAUTH_SCOPES.api],
      subjectScope: "session",
    };
    expect(googleConnection().federated).toEqual(expected);
  });

  test("an incomplete connection resolves no exchange", () => {
    const connector = connectorRegistry().get("gcp");
    if (!connector) throw new Error("the built-in gcp connector is missing");
    expect(() =>
      resolveConnectorFederated(connector, connectionSettings({
        provider: "gcp",
        config: { serviceAccountEmail: SERVICE_ACCOUNT, endpoints: [] },
      })),
    ).toThrow();
  });
});

describe("Google Cloud mint", () => {
  test("exchanges only through fixed Google STS and IAM Credentials endpoints", async () => {
    const google = fakeGoogle();
    const minter = makeFederatedMinter({
      signer,
      https: google.https,
      now: () => NOW,
      baseUrl: "https://tenant.example",
    });
    const token = await minter.mint(
      googleConnection(googleConfig({ cloudSqlPostgresInstance: "customer:us-central1:prod" }), true),
      IDENTITY,
      "cloud_sql_login",
    );

    expect(google.calls.map((call) => call.url)).toEqual([
      "https://sts.googleapis.com/v1/token",
      IAM_URL,
    ]);
    expect(google.calls.map((call) => call.method)).toEqual(["POST", "POST"]);
    const stsBody = new URLSearchParams(google.calls[0]!.body);
    expect(stsBody.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
    expect(stsBody.get("audience")).toBe(PROVIDER);
    expect(stsBody.get("subject_token_type")).toBe("urn:ietf:params:oauth:token-type:jwt");
    expect(stsBody.get("requested_token_type")).toBe("urn:ietf:params:oauth:token-type:access_token");
    // The STS scope is fixed; the purpose sets the scope of the IAM call only.
    expect(stsBody.get("scope")).toBe("https://www.googleapis.com/auth/cloud-platform");

    // The provider's attribute mapping and condition read these claims.
    expect(decodePart(stsBody.get("subject_token")!, 1)).toMatchObject({
      iss: "https://tenant.example/api/v1/oidc",
      sub: "11111111-1111-4111-8111-111111111111",
      aud: PROVIDER,
      engrams_organization: "tenant-1",
      engrams_connection: "connection-1",
    });

    expect(google.calls[1]!.headers?.authorization).toBe("Bearer federated-token");
    expect(JSON.parse(google.calls[1]!.body!)).toEqual({
      scope: ["https://www.googleapis.com/auth/sqlservice.login"],
      lifetime: "900s",
    });
    // The credential is the impersonated token, not the federated one.
    expect(token).toEqual({
      token: "service-account-token",
      expiresAt: new Date("2026-07-31T12:15:00.000Z"),
    });
  });

  test("each purpose asks IAM for its own scope", async () => {
    const config = googleConfig({ cloudSqlPostgresInstance: "customer:us-central1:prod" });
    const scopes: unknown[] = [];
    for (const purpose of ["api", "cloud_sql_admin", "cloud_sql_login"]) {
      const google = fakeGoogle();
      const minter = makeFederatedMinter({ signer, https: google.https, now: () => NOW });
      await minter.mint(googleConnection(config, true), IDENTITY, purpose);
      scopes.push(JSON.parse(google.calls[1]!.body!).scope);
      expect(googleOAuthScope(purpose)).toBe(GOOGLE_OAUTH_SCOPES[purpose as keyof typeof GOOGLE_OAUTH_SCOPES]);
    }
    expect(scopes).toEqual([
      ["https://www.googleapis.com/auth/cloud-platform"],
      ["https://www.googleapis.com/auth/sqlservice.admin"],
      ["https://www.googleapis.com/auth/sqlservice.login"],
    ]);
  });

  test("an unknown purpose and a Cloud SQL purpose with no instance mint nothing", async () => {
    const google = fakeGoogle();
    const minter = makeFederatedMinter({ signer, https: google.https, now: () => NOW });
    await expect(minter.mint(googleConnection(googleConfig(), true), IDENTITY, "cloud_sql_login"))
      .rejects.toThrow("Cloud SQL credential requested without a configured instance");
    const withInstance = googleConfig({ cloudSqlPostgresInstance: "customer:us-central1:prod" });
    await expect(minter.mint(googleConnection(withInstance, true), IDENTITY, "storage"))
      .rejects.toThrow('unsupported Google credential purpose "storage"');
    // Each is refused before a request leaves.
    expect(google.calls).toEqual([]);
    expect(() => googleOAuthScope("storage")).toThrow(/unsupported Google credential purpose/);
  });

  test("the issuer follows the connection's flag", async () => {
    const issuerOf = async (genericOidcIssuer?: boolean) => {
      const google = fakeGoogle();
      const minter = makeFederatedMinter({
        signer,
        https: google.https,
        now: () => NOW,
        baseUrl: "https://tenant.example",
      });
      await minter.mint(googleConnection(googleConfig(), genericOidcIssuer), IDENTITY);
      return decodePart(new URLSearchParams(google.calls[0]!.body).get("subject_token")!, 1).iss;
    };
    // A connection from an earlier build has no flag: its pool trusts the
    // Google-only issuer.
    expect(await issuerOf(undefined)).toBe("https://tenant.example/api/v1/integrations/google-cloud/oidc");
    expect(await issuerOf(false)).toBe("https://tenant.example/api/v1/integrations/google-cloud/oidc");
    expect(await issuerOf(true)).toBe("https://tenant.example/api/v1/oidc");
  });

  test("a failed exchange step reports its status and stops", async () => {
    const stsDenied = fakeGoogle({ status: 400, body: JSON.stringify({ error: "invalid_grant" }) });
    await expect(
      makeFederatedMinter({ signer, https: stsDenied.https }).mint(googleConnection(), IDENTITY),
    ).rejects.toThrow("token endpoint sts.googleapis.com returned status 400 (invalid_grant)");
    expect(stsDenied.calls).toHaveLength(1);

    const iamDenied = fakeGoogle(undefined, { status: 403, body: "{}" });
    await expect(
      makeFederatedMinter({ signer, https: iamDenied.https }).mint(googleConnection(), IDENTITY),
    ).rejects.toThrow("Google service account impersonation failed with status 403");

    const iamIncomplete = fakeGoogle(undefined, { status: 200, body: "not json ya29.secret" });
    const failure = await makeFederatedMinter({ signer, https: iamIncomplete.https })
      .mint(googleConnection(), IDENTITY)
      .then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    // The error never quotes the response body.
    expect(String(failure)).toBe("Error: Google IAM Credentials response was incomplete");
  });

  test("a stored config that no longer validates mints nothing", async () => {
    const google = fakeGoogle();
    const connection = googleConnection();
    await expect(
      makeFederatedMinter({ signer, https: google.https }).mint(
        { ...connection, config: { ...connection.config, endpoints: ["iamcredentials.googleapis.com"] } },
        IDENTITY,
      ),
    ).rejects.toThrow(/cannot be guest-accessible/);
    expect(google.calls.filter((call) => call.url === IAM_URL)).toEqual([]);
  });

  test("a provider with no extension has the api purpose only and returns the exchanged token", async () => {
    const connector = parseConnector(
      {
        provider: "acme",
        protocol: "http",
        hosts: ["api.acme.example"],
        credential: {
          source: "federated",
          federated: {
            exchange: "token_exchange",
            tokenUrl: "https://sts.acme.example/token",
            audience: "acme",
            scopes: [],
          },
          injects: [{ header: "Authorization", template: "Bearer {}" }],
        },
        operations: [],
      },
      "acme",
    );
    const federated = resolved(connector, {});
    const calls: GuardedRequest[] = [];
    const minter = makeFederatedMinter({
      signer,
      now: () => NOW,
      https: async (request) => {
        calls.push(request);
        return { status: 200, body: JSON.stringify({ access_token: "acme-token", expires_in: 60 }) };
      },
    });
    await expect(minter.mint({ provider: "acme", federated }, IDENTITY, "cloud_sql_login"))
      .rejects.toThrow('"acme" has no credential purpose "cloud_sql_login"');
    expect(calls).toHaveLength(0);
    expect(await minter.mint({ provider: "acme", federated }, IDENTITY)).toEqual({
      token: "acme-token",
      expiresAt: new Date(NOW.getTime() + 60_000),
    });
    expect(calls.map((call) => call.url)).toEqual(["https://sts.acme.example/token"]);
  });
});
