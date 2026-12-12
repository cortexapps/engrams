/** Mints an access token for a federated connection: sign an assertion, then exchange it. */

import { connectorExtension } from "../connectors/extensions.ts";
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
  /** The stored config. The provider's extension reads it; the exchange does not. */
  config?: Readonly<Record<string, unknown>>;
}

export interface FederatedToken {
  token: string;
  expiresAt: Date;
}

export interface FederatedMinter {
  /**
   * Rejects when the subject scope needs a profile the identity does not
   * have, and when `purpose` is not `api` for a provider with no extension.
   */
  mint(connection: FederatedConnection, identity: MintIdentity, purpose?: string): Promise<FederatedToken>;
}

export function makeFederatedMinter(deps: {
  signer?: OidcSigner;
  /** Replaces the client of every provider. */
  https?: HttpsClient;
  now?: () => Date;
  /** The deployment's public URL. Defaults to the configured one. */
  baseUrl?: string;
} = {}): FederatedMinter {
  const now = deps.now ?? (() => new Date());
  // Built on first use: the default signer opens the database.
  let signer = deps.signer;
  let guarded: HttpsClient | undefined;
  return {
    async mint(connection, identity, purpose = "api") {
      const extension = connectorExtension(connection.provider);
      if (!extension && purpose !== "api") {
        throw new Error(`"${connection.provider}" has no credential purpose "${purpose}"`);
      }
      const config = connection.config ?? {};
      extension?.checkMint({ config, purpose });
      signer ??= deploymentOidcSigner();
      const https = deps.https ?? extension?.tokenClient ?? (guarded ??= makeGuardedHttps());
      const spec = connection.federated;
      const assertion = await signer.signAssertion({
        issuer: connectionIssuer(connection, deps.baseUrl),
        audience: spec.audience,
        subjectScope: spec.subjectScope,
        identity,
      });
      const requestedAt = now();
      const token = await exchangeFederated(https, spec, assertion, now);
      if (extension) {
        return extension.finishMint({ https, config, token, purpose });
      }
      return {
        token: token.accessToken,
        expiresAt: token.expiresAt ?? new Date(requestedAt.getTime() + UNSTATED_TOKEN_LIFETIME_MS),
      };
    },
  };
}
