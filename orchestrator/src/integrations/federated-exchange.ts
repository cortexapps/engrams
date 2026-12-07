/**
 * The two OAuth 2.0 exchanges that turn a deployment-signed assertion into an
 * access token (ADR 0127). Assertions, tokens and response bodies never reach
 * a log or an error message.
 */

import type { HttpsClient } from "./guarded-https.ts";
import type { SubjectScope } from "./oidc.ts";

/**
 * How one connection turns an assertion into an access token. A connector
 * declares it with `{settings.<name>}` placeholders; a session snapshot holds
 * it with the placeholders resolved.
 */
export interface FederatedSpec {
  exchange: "client_assertion" | "token_exchange";
  tokenUrl: string;
  /** The assertion's `aud`; also the `audience` parameter of a token exchange. */
  audience: string;
  /** Present for `client_assertion`. */
  clientId?: string;
  scopes: string[];
  subjectScope: SubjectScope;
  /** `token_exchange` only. Defaults to the access-token type. */
  requestedTokenType?: string;
}

export interface FederatedToken {
  accessToken: string;
  /** Null when the token endpoint sends no `expires_in`. */
  expiresAt: Date | null;
}

const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

/** An OAuth `error` code is a short ASCII token (RFC 6749 §5.2); anything else is dropped. */
function oauthErrorCode(body: string): string | undefined {
  try {
    const code = (JSON.parse(body) as { error?: unknown }).error;
    return typeof code === "string" && /^[a-z0-9_.-]{1,64}$/i.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

async function requestToken(
  https: HttpsClient,
  tokenUrl: string,
  params: Record<string, string>,
  now: () => Date,
): Promise<FederatedToken> {
  const requestedAt = now();
  const response = await https({
    url: tokenUrl,
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const host = new URL(tokenUrl).host;
  if (response.status < 200 || response.status > 299) {
    const code = oauthErrorCode(response.body);
    throw new Error(
      `token endpoint ${host} returned status ${response.status}${code ? ` (${code})` : ""}`,
    );
  }
  let parsed: { access_token?: unknown; expires_in?: unknown; token_type?: unknown };
  try {
    parsed = JSON.parse(response.body);
  } catch {
    throw new Error(`token endpoint ${host} returned a response that is not JSON`);
  }
  if (typeof parsed.access_token !== "string" || parsed.access_token === "") {
    throw new Error(`token endpoint ${host} returned no access token`);
  }
  // RFC 8693 §2.2.1 allows "N_A" for a token that is not used as a bearer.
  if (
    parsed.token_type != null &&
    (typeof parsed.token_type !== "string" ||
      !["bearer", "n_a"].includes(parsed.token_type.toLowerCase()))
  ) {
    throw new Error(`token endpoint ${host} returned an unsupported token type`);
  }
  const lifetime = lifetimeSeconds(parsed.expires_in);
  return {
    accessToken: parsed.access_token,
    expiresAt: lifetime === null ? null : new Date(requestedAt.getTime() + lifetime * 1000),
  };
}

const MAX_LIFETIME_SECONDS = 365 * 24 * 60 * 60;

/** `expires_in` as seconds: a positive number, or a string of digits. Null for another value. */
function lifetimeSeconds(value: unknown): number | null {
  const seconds =
    typeof value === "number" ? value : typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : NaN;
  return seconds > 0 && seconds <= MAX_LIFETIME_SECONDS ? seconds : null;
}

function scopeParam(scopes: readonly string[]): Record<string, string> {
  return scopes.length > 0 ? { scope: scopes.join(" ") } : {};
}

/** RFC 7523 §2.2: `client_credentials` with a JWT client assertion. */
export function exchangeClientAssertion(
  https: HttpsClient,
  request: { tokenUrl: string; clientId: string; assertion: string; scopes: readonly string[] },
  now: () => Date = () => new Date(),
): Promise<FederatedToken> {
  return requestToken(https, request.tokenUrl, {
    grant_type: "client_credentials",
    client_id: request.clientId,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: request.assertion,
    ...scopeParam(request.scopes),
  }, now);
}

/** RFC 8693 token exchange with the assertion as the subject token. */
export function exchangeTokenExchange(
  https: HttpsClient,
  request: {
    tokenUrl: string;
    audience: string;
    assertion: string;
    scopes: readonly string[];
    requestedTokenType?: string;
  },
  now: () => Date = () => new Date(),
): Promise<FederatedToken> {
  return requestToken(https, request.tokenUrl, {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    audience: request.audience,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    subject_token: request.assertion,
    requested_token_type: request.requestedTokenType ?? ACCESS_TOKEN_TYPE,
    ...scopeParam(request.scopes),
  }, now);
}

/** Run the exchange a resolved spec declares. */
export function exchangeFederated(
  https: HttpsClient,
  spec: FederatedSpec,
  assertion: string,
  now: () => Date = () => new Date(),
): Promise<FederatedToken> {
  switch (spec.exchange) {
    case "client_assertion":
      if (spec.clientId === undefined) throw new Error("a client assertion exchange requires a client id");
      return exchangeClientAssertion(
        https,
        { tokenUrl: spec.tokenUrl, clientId: spec.clientId, assertion, scopes: spec.scopes },
        now,
      );
    case "token_exchange":
      return exchangeTokenExchange(
        https,
        {
          tokenUrl: spec.tokenUrl,
          audience: spec.audience,
          assertion,
          scopes: spec.scopes,
          ...(spec.requestedTokenType !== undefined
            ? { requestedTokenType: spec.requestedTokenType }
            : {}),
        },
        now,
      );
  }
}
