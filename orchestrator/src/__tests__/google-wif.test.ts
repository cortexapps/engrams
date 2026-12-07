import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import type { IntegrationOidcKeyStore } from "../db/integration-oidc-keys.ts";
import {
  assertGoogleCloudConfig,
  googleOidcAudience,
  googleSetupDoc,
  makeGoogleWifBroker,
} from "../integrations/google-wif.ts";
import { deniedGoogleHosts } from "../integrations/google-credential-denylist.ts";
import type { GuardedRequest } from "../integrations/guarded-https.ts";
import { makeOidcSigner } from "../integrations/oidc.ts";

const PROVIDER =
  "//iam.googleapis.com/projects/123456/locations/global/" +
  "workloadIdentityPools/engrams/providers/engrams-oidc";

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

describe("Google WIF broker", () => {
  test("Cloud SQL setup limits IAM roles to the configured instance", () => {
    const setup = googleSetupDoc({
      id: "connection-1",
      config: {
        workloadIdentityProvider: PROVIDER,
        serviceAccountEmail: "engram-reader@customer.iam.gserviceaccount.com",
        endpoints: [],
        cloudSqlPostgresInstance: "customer:us-central1:prod",
      },
    }, "https://tenant.example/oidc", "tenant-1");

    for (const role of ["roles/cloudsql.client", "roles/cloudsql.instanceUser"]) {
      expect(setup.gcloudScript).toContain(role);
      expect(setup.terraform).toContain(role);
    }
    expect(setup.gcloudScript).toContain(
      "resource.name == 'projects/customer/instances/prod'",
    );
    expect(setup.gcloudScript).toContain(
      "gcloud sql users create engram-reader@customer.iam",
    );
    expect(setup.terraform).toContain('type     = "CLOUD_IAM_SERVICE_ACCOUNT"');
  });

  test("exchanges only through fixed Google STS and IAM Credentials endpoints", async () => {
    const calls: GuardedRequest[] = [];
    const broker = makeGoogleWifBroker({
      signer: makeOidcSigner({
        keys: signingKeys(),
        now: () => new Date("2026-07-31T12:00:00.000Z"),
        randomId: () => "jti-1",
      }),
      now: () => new Date("2026-07-31T12:00:00.000Z"),
      https: async (request) => {
        calls.push(request);
        return calls.length === 1
          ? { status: 200, body: JSON.stringify({ access_token: "federated-token", expires_in: 3600 }) }
          : {
              status: 200,
              body: JSON.stringify({
                accessToken: "service-account-token",
                expireTime: "2026-07-31T12:05:00.000Z",
              }),
            };
      },
    });
    const token = await broker.exchange({
      workloadIdentityProvider: PROVIDER,
      serviceAccountEmail: "engram-reader@customer.iam.gserviceaccount.com",
      endpoints: ["compute.googleapis.com"],
    }, {
      sessionId: "11111111-1111-4111-8111-111111111111",
      organizationId: "tenant-1",
      connectionId: "connection-1",
      provider: "gcp",
      userId: "user-1",
      profileId: "profile-1",
      profileSnapshotId: "profile-snapshot-1",
    }, {
      issuer: "https://tenant.example/oidc",
      scopes: ["https://www.googleapis.com/auth/sqlservice.login"],
    });

    expect(calls.map((call) => call.url)).toEqual([
      "https://sts.googleapis.com/v1/token",
      "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" +
        "engram-reader%40customer.iam.gserviceaccount.com:generateAccessToken",
    ]);
    const stsBody = new URLSearchParams(calls[0]!.body);
    expect(stsBody.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
    expect(stsBody.get("audience")).toBe(PROVIDER);
    expect(stsBody.get("subject_token_type")).toBe("urn:ietf:params:oauth:token-type:jwt");
    expect(stsBody.get("requested_token_type")).toBe("urn:ietf:params:oauth:token-type:access_token");
    // The STS scope is fixed; the requested purpose scopes the IAM call only.
    expect(stsBody.get("scope")).toBe("https://www.googleapis.com/auth/cloud-platform");

    // The provider's attribute mapping and condition read these claims.
    expect(decodePart(stsBody.get("subject_token")!, 1)).toMatchObject({
      iss: "https://tenant.example/oidc",
      sub: "11111111-1111-4111-8111-111111111111",
      aud: PROVIDER,
      engrams_organization: "tenant-1",
      engrams_connection: "connection-1",
    });

    expect(calls[1]!.headers?.authorization).toBe("Bearer federated-token");
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      scope: ["https://www.googleapis.com/auth/sqlservice.login"],
      lifetime: "900s",
    });
    expect(token).toEqual({
      accessToken: "service-account-token",
      expiresAt: new Date("2026-07-31T12:05:00.000Z"),
    });
  });

  test("a failed exchange step reports its status and stops", async () => {
    const identity = {
      sessionId: "11111111-1111-4111-8111-111111111111",
      organizationId: "tenant-1",
      connectionId: "connection-1",
      provider: "gcp",
      userId: "user-1",
      profileId: null,
      profileSnapshotId: null,
    };
    const config = {
      workloadIdentityProvider: PROVIDER,
      serviceAccountEmail: "engram-reader@customer.iam.gserviceaccount.com",
      endpoints: [],
    };
    const options = { issuer: "https://tenant.example/oidc", scopes: [] };
    const signer = makeOidcSigner({ keys: signingKeys() });

    let calls = 0;
    const stsDenied = makeGoogleWifBroker({
      signer,
      https: async () => {
        calls += 1;
        return { status: 400, body: JSON.stringify({ error: "invalid_grant" }) };
      },
    });
    await expect(stsDenied.exchange(config, identity, options)).rejects.toThrow(
      "token endpoint sts.googleapis.com returned status 400 (invalid_grant)",
    );
    expect(calls).toBe(1);

    const iamDenied = makeGoogleWifBroker({
      signer,
      https: async (request) =>
        request.url.startsWith("https://sts.")
          ? { status: 200, body: JSON.stringify({ access_token: "federated-token" }) }
          : { status: 403, body: "{}" },
    });
    await expect(iamDenied.exchange(config, identity, options)).rejects.toThrow(
      "Google service account impersonation failed with status 403",
    );
  });

  test("applies Google's own rules to pool and provider ids", () => {
    const resource = (pool: string, provider: string) =>
      `//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/${pool}/providers/${provider}`;
    const assertConfig = (workloadIdentityProvider: string) =>
      assertGoogleCloudConfig({
        workloadIdentityProvider,
        serviceAccountEmail: "engram-reader@customer.iam.gserviceaccount.com",
        endpoints: ["compute.googleapis.com"],
      });

    expect(() => assertConfig(resource("engrams", "engrams-dev"))).not.toThrow();

    // 4-32 characters, starting with a letter. The old `[a-z0-9-]+` accepted
    // ids Google rejects, so a connection stored cleanly and only failed later,
    // during the operator's `gcloud` run.
    for (const [pool, provider] of [
      ["dev", "engrams-dev"],
      ["engrams", "dev"],
      ["1engrams", "engrams-dev"],
      ["-engrams", "engrams-dev"],
      ["engrams", "e".repeat(33)],
    ] as const) {
      expect(() => assertConfig(resource(pool, provider))).toThrow(/full Google provider resource/);
    }

    // Google reserves the `gcp-` prefix on both ids.
    expect(() => assertConfig(resource("gcp-engrams", "engrams-dev"))).toThrow(/reserves/);
    expect(() => assertConfig(resource("engrams", "gcp-dev"))).toThrow(/reserves/);
  });

  test("accepts only non-secret WIF configuration", () => {
    expect(() => assertGoogleCloudConfig({
      workloadIdentityProvider: PROVIDER,
      serviceAccountEmail: "engram-reader@customer.iam.gserviceaccount.com",
      endpoints: ["compute.googleapis.com"],
      private_key: "must-not-be-accepted",
    })).toThrow(/unsupported fields/);
    expect(googleOidcAudience(PROVIDER)).toBe(PROVIDER);
    expect(assertGoogleCloudConfig({
      workloadIdentityProvider: PROVIDER,
      serviceAccountEmail: "engram-reader@customer.iam.gserviceaccount.com",
      endpoints: [],
      cloudSqlPostgresInstance: "customer:us-central1:prod",
    }).cloudSqlPostgresInstance).toBe("customer:us-central1:prod");
    expect(() => assertGoogleCloudConfig({
      workloadIdentityProvider: PROVIDER,
      serviceAccountEmail: "engram-reader@customer.iam.gserviceaccount.com",
      endpoints: [],
      cloudSqlPostgresInstance: "https://sqladmin.googleapis.com",
    })).toThrow(/project:region:instance/);
  });

  test("refuses every credential exchange endpoint, mutual-TLS twins included", () => {
    const reject = (endpoint: string) =>
      expect(() => assertGoogleCloudConfig({
        workloadIdentityProvider: PROVIDER,
        serviceAccountEmail: "engram-reader@customer.iam.gserviceaccount.com",
        endpoints: [endpoint],
      })).toThrow(/cannot be guest-accessible/);

    for (const host of deniedGoogleHosts) {
      reject(host);
      // Google serves every one of these at a mutual-TLS twin. The old
      // exact-host list did not know the twins, which made it a complete
      // bypass.
      reject(host.replace(".", ".mtls."));
      reject(host.toUpperCase());
    }
    // The proxy owns the table; this validator must read the same one.
    expect(deniedGoogleHosts).toContain("iamcredentials.googleapis.com");

    expect(() => assertGoogleCloudConfig({
      workloadIdentityProvider: PROVIDER,
      serviceAccountEmail: "engram-reader@customer.iam.gserviceaccount.com",
      endpoints: ["compute.googleapis.com"],
    })).not.toThrow();
  });
});
