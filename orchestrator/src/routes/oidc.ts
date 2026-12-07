/** Public OIDC discovery and JWKS endpoints of the deployment issuer (ADR 0127). */

import { Hono } from "hono";

import { config } from "../config.ts";
import {
  makeIntegrationOidcKeyStore,
  type IntegrationOidcKeyStore,
} from "../db/integration-oidc-keys.ts";
import {
  OIDC_CLAIMS_SUPPORTED,
  OIDC_DISCOVERY_SUFFIX,
  OIDC_JWKS_SUFFIX,
  legacyGoogleOidcIssuer,
  oidcIssuer,
} from "../integrations/oidc.ts";

export function makeOidcRoute(deps: {
  keys?: IntegrationOidcKeyStore;
  now?: () => Date;
  baseUrl?: string;
} = {}): Hono {
  const app = new Hono();
  const keys = deps.keys ?? makeIntegrationOidcKeyStore();
  const now = deps.now ?? (() => new Date());
  const baseUrl = deps.baseUrl ?? config.baseUrl;

  // Each issuer path serves its own discovery document: a relying party
  // requires the document's `issuer` to equal the URL it fetched it from.
  // Both paths publish the same keys.
  for (const issuer of [oidcIssuer(baseUrl), legacyGoogleOidcIssuer(baseUrl)]) {
    const path = new URL(issuer).pathname;

    app.get(`${path}${OIDC_DISCOVERY_SUFFIX}`, (c) => {
      c.header("cache-control", "public, max-age=300");
      return c.json({
        issuer,
        jwks_uri: `${issuer}${OIDC_JWKS_SUFFIX}`,
        response_types_supported: ["id_token"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        claims_supported: OIDC_CLAIMS_SUPPORTED,
      });
    });

    // A public GET never writes. The startup key rotation driver creates the
    // active key before the server accepts traffic.
    app.get(`${path}${OIDC_JWKS_SUFFIX}`, async (c) => {
      const published = await keys.listPublished(now());
      c.header("cache-control", "public, max-age=300");
      return c.json({ keys: published.map((key) => key.publicJwk) });
    });
  }

  return app;
}
