/** The deployment's OIDC issuer: issuer URLs, subjects, and assertion signing (ADR 0127). */

import { createPrivateKey, createSign, type KeyObject } from "node:crypto";

import { config } from "../config.ts";
import { getDb } from "../db/client.ts";
import {
  makeIntegrationOidcKeyStore,
  type IntegrationOidcKeyStore,
} from "../db/integration-oidc-keys.ts";

export const OIDC_ISSUER_PATH = "/api/v1/oidc";
/** Google Cloud WIF pools created before ADR 0127 pin this issuer. */
export const LEGACY_GOOGLE_OIDC_ISSUER_PATH = "/api/v1/integrations/google-cloud/oidc";

export const OIDC_DISCOVERY_SUFFIX = "/.well-known/openid-configuration";
export const OIDC_JWKS_SUFFIX = "/jwks";

/** Every path a relying party fetches without credentials. */
export const OIDC_PUBLIC_PATHS: readonly string[] = [
  OIDC_ISSUER_PATH,
  LEGACY_GOOGLE_OIDC_ISSUER_PATH,
].flatMap((path) => [`${path}${OIDC_DISCOVERY_SUFFIX}`, `${path}${OIDC_JWKS_SUFFIX}`]);

function issuerAt(path: string, baseUrl: string): string {
  const issuer = new URL(baseUrl);
  issuer.pathname = path;
  issuer.search = "";
  issuer.hash = "";
  return issuer.toString();
}

export function oidcIssuer(baseUrl: string = config.baseUrl): string {
  return issuerAt(OIDC_ISSUER_PATH, baseUrl);
}

export function legacyGoogleOidcIssuer(baseUrl: string = config.baseUrl): string {
  return issuerAt(LEGACY_GOOGLE_OIDC_ISSUER_PATH, baseUrl);
}

/**
 * The `iss` a connection's assertions carry. Only a Google Cloud connection
 * without the flag uses the legacy issuer: its WIF pool pins that URL. The
 * argument is a connection row or a session's snapshot of one; a snapshot from
 * an earlier build has no flag.
 */
export function connectionIssuer(
  connection: { provider: string; genericOidcIssuer?: boolean },
  baseUrl: string = config.baseUrl,
): string {
  return connection.provider === "gcp" && !connection.genericOidcIssuer
    ? legacyGoogleOidcIssuer(baseUrl)
    : oidcIssuer(baseUrl);
}

/**
 * Why an identity provider cannot fetch this issuer's discovery and JWKS
 * documents, or null. A relying party fetches them itself, so the issuer must
 * be an HTTPS URL with no credentials.
 */
export function issuerProblem(issuer: string): string | null {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return "the deployment has no valid public URL";
  }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname) {
    return "the deployment's public URL must use https and carry no credentials";
  }
  return null;
}

/** Who an assertion is minted for. Every field comes from a server record. */
export interface MintIdentity {
  /** The session UUID. A test mint has no session and uses a fresh UUID. */
  sessionId: string;
  organizationId: string;
  connectionId: string;
  provider: string;
  userId: string;
  profileId: string | null;
  /**
   * Content hash of the compiled profile snapshot the session booted with.
   * Null for a test mint, which has no session.
   */
  profileSnapshotId: string | null;
}

export const SUBJECT_SCOPES = ["connection", "profile", "session"] as const;
export type SubjectScope = (typeof SUBJECT_SCOPES)[number];

/**
 * The `sub` claim. The scope is a closed set and the value holds server ids
 * only, so no connector can mint the subject of another connection or profile.
 */
export function assertionSubject(scope: SubjectScope, identity: MintIdentity): string {
  switch (scope) {
    case "connection":
      return `connection:${identity.connectionId}`;
    case "profile":
      if (!identity.profileId) {
        throw new Error("a profile-scoped subject requires a profile");
      }
      return `profile:${identity.profileId}:connection:${identity.connectionId}`;
    case "session":
      return identity.sessionId;
  }
}

/** The form of a scope's `sub`, with placeholders for the ids a mint supplies. */
export function subjectFormat(scope: SubjectScope, connectionId: string): string {
  return assertionSubject(scope, {
    sessionId: "<session-id>",
    organizationId: "",
    connectionId,
    provider: "",
    userId: "",
    profileId: "<profile-id>",
    profileSnapshotId: null,
  });
}

export const OIDC_CLAIMS_SUPPORTED = [
  "iss",
  "sub",
  "aud",
  "iat",
  "nbf",
  "exp",
  "jti",
  "engrams_organization",
  "engrams_connection",
  "engrams_provider",
  "engrams_user",
  "engrams_session",
  "engrams_profile",
  "engrams_profile_snapshot",
] as const;

const ASSERTION_LIFETIME_SECONDS = 300;

export interface AssertionRequest {
  issuer: string;
  audience: string;
  subjectScope: SubjectScope;
  identity: MintIdentity;
}

export interface OidcSigner {
  signAssertion(request: AssertionRequest): Promise<string>;
}

function base64Url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

export function makeOidcSigner(deps: {
  keys: IntegrationOidcKeyStore;
  now?: () => Date;
  randomId?: () => string;
}): OidcSigner {
  const now = deps.now ?? (() => new Date());
  const randomId = deps.randomId ?? (() => crypto.randomUUID());
  // A deployment publishes a handful of kids (active + retiring), so the
  // parsed-key cache resets when it grows past that.
  const keyObjects = new Map<string, KeyObject>();
  function keyObjectFor(kid: string, privateKeyPem: string): KeyObject {
    let cached = keyObjects.get(kid);
    if (!cached) {
      if (keyObjects.size >= 8) keyObjects.clear();
      cached = createPrivateKey(privateKeyPem);
      keyObjects.set(kid, cached);
    }
    return cached;
  }

  return {
    async signAssertion({ issuer, audience, subjectScope, identity }) {
      const sub = assertionSubject(subjectScope, identity);
      const issuedAt = Math.floor(now().getTime() / 1000);
      const key = await deps.keys.getOrCreateActive(new Date(issuedAt * 1000));
      const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid }));
      const payload = base64Url(JSON.stringify({
        iss: issuer,
        sub,
        aud: audience,
        iat: issuedAt,
        nbf: issuedAt - 5,
        exp: issuedAt + ASSERTION_LIFETIME_SECONDS,
        jti: randomId(),
        engrams_organization: identity.organizationId,
        engrams_connection: identity.connectionId,
        engrams_provider: identity.provider,
        engrams_user: identity.userId,
        ...(identity.profileId ? { engrams_profile: identity.profileId } : {}),
        ...(identity.profileSnapshotId
          ? {
              engrams_session: identity.sessionId,
              engrams_profile_snapshot: identity.profileSnapshotId,
            }
          : {}),
      }));
      const input = `${header}.${payload}`;
      const signer = createSign("RSA-SHA256");
      signer.update(input);
      signer.end();
      return `${input}.${signer.sign(keyObjectFor(key.kid, key.privateKeyPem), "base64url")}`;
    },
  };
}

let deploymentSigner: OidcSigner | undefined;

/** The process-wide signer over the deployment's key store. */
export function deploymentOidcSigner(): OidcSigner {
  deploymentSigner ??= makeOidcSigner({ keys: makeIntegrationOidcKeyStore(getDb()) });
  return deploymentSigner;
}
