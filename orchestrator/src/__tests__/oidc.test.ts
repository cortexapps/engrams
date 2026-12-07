import { describe, expect, test } from "bun:test";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";

import type { IntegrationOidcKeyStore } from "../db/integration-oidc-keys.ts";
import {
  OIDC_CLAIMS_SUPPORTED,
  assertionSubject,
  connectionIssuer,
  legacyGoogleOidcIssuer,
  makeOidcSigner,
  oidcIssuer,
  type MintIdentity,
} from "../integrations/oidc.ts";
import { makeOidcRoute } from "../routes/oidc.ts";

const GENERIC = "https://tenant.example/api/v1/oidc";
const LEGACY = "https://tenant.example/api/v1/integrations/google-cloud/oidc";

const SESSION_IDENTITY: MintIdentity = {
  sessionId: "11111111-1111-4111-8111-111111111111",
  organizationId: "tenant-1",
  connectionId: "22222222-2222-4222-8222-222222222222",
  provider: "entra_graph",
  userId: "user-1",
  profileId: "33333333-3333-4333-8333-333333333333",
  profileSnapshotId: "sha256:abc",
};

function signingKeys() {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keys: IntegrationOidcKeyStore = {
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
  return { keys, publicJwk: pair.publicKey.export({ format: "jwk" }) };
}

function decodePart(token: string, index: number): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[index]!, "base64url").toString("utf8"));
}

describe("deployment OIDC issuer", () => {
  test("issuer URLs use the public origin and a fixed path", () => {
    const base = "https://tenant.example/ignored?unsafe=value#fragment";
    expect(oidcIssuer(base)).toBe(GENERIC);
    expect(legacyGoogleOidcIssuer(base)).toBe(LEGACY);
  });

  test("only a Google Cloud connection without the flag uses the legacy issuer", () => {
    const base = "https://tenant.example";
    expect(connectionIssuer({ provider: "gcp" }, base)).toBe(LEGACY);
    expect(connectionIssuer({ provider: "gcp", genericOidcIssuer: false }, base)).toBe(LEGACY);
    expect(connectionIssuer({ provider: "gcp", genericOidcIssuer: true }, base)).toBe(GENERIC);
    // No other provider can mint with the legacy issuer, flag or no flag.
    for (const genericOidcIssuer of [undefined, false, true]) {
      expect(connectionIssuer({ provider: "entra_graph", genericOidcIssuer }, base)).toBe(GENERIC);
    }
  });

  test("each issuer path publishes its own discovery document and the same keys", async () => {
    const keys: IntegrationOidcKeyStore = {
      // The public GET is read-only: the startup rotation driver owns key
      // creation, so this store method must never run here.
      async getOrCreateActive() { throw new Error("JWKS GET must not write"); },
      async rotate() { throw new Error("unused"); },
      async listPublished(now) {
        expect(now).toEqual(new Date("2026-07-31T12:00:00Z"));
        return [
          { kid: "new", publicJwk: { kty: "RSA", kid: "new" }, state: "active", createdAt: new Date(1), publishUntil: null },
          { kid: "old", publicJwk: { kty: "RSA", kid: "old" }, state: "retiring", createdAt: new Date(0), publishUntil: new Date(2) },
        ];
      },
    };
    const app = makeOidcRoute({
      keys,
      now: () => new Date("2026-07-31T12:00:00Z"),
      baseUrl: "https://tenant.example/",
    });

    for (const issuer of [GENERIC, LEGACY]) {
      const path = new URL(issuer).pathname;
      const discovery = await app.request(`${path}/.well-known/openid-configuration`);
      expect(await discovery.json()).toMatchObject({
        issuer,
        jwks_uri: `${issuer}/jwks`,
        id_token_signing_alg_values_supported: ["RS256"],
        claims_supported: [...OIDC_CLAIMS_SUPPORTED],
      });
      expect(discovery.headers.get("cache-control")).toBe("public, max-age=300");

      const jwks = await app.request(`${path}/jwks`);
      expect(await jwks.json()).toEqual({
        keys: [{ kty: "RSA", kid: "new" }, { kty: "RSA", kid: "old" }],
      });
      expect(jwks.headers.get("cache-control")).toBe("public, max-age=300");
    }
  });
});

describe("assertion subject", () => {
  test("derives each scope from server ids", () => {
    expect(assertionSubject("session", SESSION_IDENTITY)).toBe(SESSION_IDENTITY.sessionId);
    expect(assertionSubject("connection", SESSION_IDENTITY)).toBe(
      "connection:22222222-2222-4222-8222-222222222222",
    );
    expect(assertionSubject("profile", SESSION_IDENTITY)).toBe(
      "profile:33333333-3333-4333-8333-333333333333:connection:22222222-2222-4222-8222-222222222222",
    );
  });

  test("subjects fit the 120-character limit of an exact-match provider", () => {
    for (const scope of ["session", "connection", "profile"] as const) {
      expect(assertionSubject(scope, SESSION_IDENTITY).length).toBeLessThanOrEqual(120);
    }
  });

  test("a profile-scoped subject fails without a profile", () => {
    expect(() => assertionSubject("profile", { ...SESSION_IDENTITY, profileId: null }))
      .toThrow(/requires a profile/);
  });
});

describe("assertion signing", () => {
  test("a session mint carries every claim and verifies against the published key", async () => {
    const { keys, publicJwk } = signingKeys();
    const signer = makeOidcSigner({
      keys,
      now: () => new Date("2026-07-31T12:00:00.000Z"),
      randomId: () => "jti-1",
    });
    const token = await signer.signAssertion({
      issuer: GENERIC,
      audience: "api://AzureADTokenExchange",
      subjectScope: "connection",
      identity: SESSION_IDENTITY,
    });

    expect(decodePart(token, 0)).toEqual({ alg: "RS256", typ: "JWT", kid: "key-1" });
    const claims = decodePart(token, 1);
    expect(claims).toEqual({
      iss: GENERIC,
      sub: "connection:22222222-2222-4222-8222-222222222222",
      aud: "api://AzureADTokenExchange",
      iat: 1785499200,
      nbf: 1785499195,
      exp: 1785499500,
      jti: "jti-1",
      engrams_organization: "tenant-1",
      engrams_connection: "22222222-2222-4222-8222-222222222222",
      engrams_provider: "entra_graph",
      engrams_user: "user-1",
      engrams_profile: "33333333-3333-4333-8333-333333333333",
      engrams_session: "11111111-1111-4111-8111-111111111111",
      engrams_profile_snapshot: "sha256:abc",
    });
    // The discovery document advertises exactly the claims a token can carry.
    expect(Object.keys(claims).sort()).toEqual([...OIDC_CLAIMS_SUPPORTED].sort());

    const [header, payload, signature] = token.split(".");
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${header}.${payload}`);
    expect(verifier.verify(createPublicKey({ key: publicJwk, format: "jwk" }), signature!, "base64url"))
      .toBe(true);
  });

  test("a test mint claims no session, profile or snapshot", async () => {
    const signer = makeOidcSigner({ keys: signingKeys().keys });
    const claims = decodePart(await signer.signAssertion({
      issuer: LEGACY,
      audience: "aud",
      subjectScope: "session",
      identity: { ...SESSION_IDENTITY, profileId: null, profileSnapshotId: null },
    }), 1);
    expect(claims.sub).toBe(SESSION_IDENTITY.sessionId);
    expect(claims.iss).toBe(LEGACY);
    for (const absent of ["engrams_session", "engrams_profile", "engrams_profile_snapshot"]) {
      expect(claims).not.toHaveProperty(absent);
    }
  });

  test("a profile-scoped mint without a profile signs nothing", async () => {
    const signer = makeOidcSigner({
      keys: {
        async getOrCreateActive() { throw new Error("must not load a key"); },
        async listPublished() { return []; },
        async rotate() { throw new Error("unused"); },
      },
    });
    await expect(signer.signAssertion({
      issuer: GENERIC,
      audience: "aud",
      subjectScope: "profile",
      identity: { ...SESSION_IDENTITY, profileId: null },
    })).rejects.toThrow(/requires a profile/);
  });
});
