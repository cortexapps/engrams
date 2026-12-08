/** Mints an access token for a federated connection: sign an assertion, then exchange it. */

import { exchangeFederated, type FederatedSpec } from "./federated-exchange.ts";
import { makeGuardedHttps, type HttpsClient } from "./guarded-https.ts";
import { connectionIssuer, deploymentOidcSigner, type MintIdentity, type OidcSigner } from "./oidc.ts";

/**
 * The lifetime given to a token whose endpoint sends no `expires_in`. It is
 * longer than the five minutes before expiry at which the egress proxy asks
 * for a new token, and short enough that a revoked trust stops soon.
 */
const UNSTATED_TOKEN_LIFETIME_MS = 10 * 60_000;

/** A connection row or snapshot that holds a resolved exchange. */
export interface FederatedConnection {
  provider: string;
  genericOidcIssuer?: boolean;
  federated: FederatedSpec;
}

export interface FederatedToken {
  token: string;
  expiresAt: Date;
}

export interface FederatedMinter {
  /** Rejects when the subject scope needs a profile the identity does not have. */
  mint(connection: FederatedConnection, identity: MintIdentity): Promise<FederatedToken>;
}

export function makeFederatedMinter(deps: {
  signer?: OidcSigner;
  https?: HttpsClient;
  now?: () => Date;
  /** The deployment's public URL. Defaults to the configured one. */
  baseUrl?: string;
} = {}): FederatedMinter {
  const now = deps.now ?? (() => new Date());
  // Built on first use: the default signer opens the database.
  let signer = deps.signer;
  let https = deps.https;
  return {
    async mint(connection, identity) {
      signer ??= deploymentOidcSigner();
      https ??= makeGuardedHttps();
      const spec = connection.federated;
      const assertion = await signer.signAssertion({
        issuer: connectionIssuer(connection, deps.baseUrl),
        audience: spec.audience,
        subjectScope: spec.subjectScope,
        identity,
      });
      const requestedAt = now();
      const token = await exchangeFederated(https, spec, assertion, now);
      return {
        token: token.accessToken,
        expiresAt: token.expiresAt ?? new Date(requestedAt.getTime() + UNSTATED_TOKEN_LIFETIME_MS),
      };
    },
  };
}
