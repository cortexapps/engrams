/**
 * The `federated` credential source of a connector: the declared exchange,
 * its `{settings.<name>}` placeholders, and their resolution. Errors are plain
 * clauses; the connector parser adds the location.
 */

import type { FederatedSpec } from "../integrations/federated-exchange.ts";
import { assertGuardedUrl } from "../integrations/guarded-https.ts";
import { SUBJECT_SCOPES, type SubjectScope } from "../integrations/oidc.ts";
import { hostPatternsOverlap } from "./matchers.ts";
import type { ConnectorSetting } from "./registry.ts";

const PLACEHOLDER_RE = /\{settings\.([a-z][a-z0-9_]*)\}/g;
const MAX_TOKEN_URL = 2048;
const MAX_VALUE = 512;
const MAX_SCOPES = 50;
/** The fields that accept placeholders. */
const TEMPLATE_FIELDS = ["tokenUrl", "audience", "clientId"] as const;

function plainString(field: string, value: unknown, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new Error(`"${field}" must be a string of 1..${max} characters`);
  }
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`"${field}" must not contain whitespace or control characters`);
  }
  return value;
}

/** Validate the shape of a raw `credential.federated` object. */
export function parseFederatedSpec(raw: unknown): FederatedSpec {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("must be an object");
  }
  const o = raw as Record<string, unknown>;
  if (o.exchange !== "client_assertion" && o.exchange !== "token_exchange") {
    throw new Error('"exchange" must be "client_assertion" or "token_exchange"');
  }
  const tokenUrl = plainString("tokenUrl", o.tokenUrl, MAX_TOKEN_URL);
  const audience = plainString("audience", o.audience, MAX_VALUE);
  let clientId: string | undefined;
  if (o.exchange === "client_assertion") {
    clientId = plainString("clientId", o.clientId, MAX_VALUE);
  } else if (o.clientId !== undefined) {
    throw new Error('"clientId" applies to the "client_assertion" exchange only');
  }
  let scopes: string[] = [];
  if (o.scopes !== undefined) {
    if (!Array.isArray(o.scopes) || o.scopes.length > MAX_SCOPES) {
      throw new Error(`"scopes" must be an array of at most ${MAX_SCOPES} strings`);
    }
    scopes = o.scopes.map((scope, i) => plainString(`scopes[${i}]`, scope, MAX_VALUE));
  }
  const subjectScope = o.subjectScope ?? "connection";
  if (!SUBJECT_SCOPES.includes(subjectScope as SubjectScope)) {
    throw new Error(`"subjectScope" must be one of ${SUBJECT_SCOPES.join(", ")}`);
  }
  let requestedTokenType: string | undefined;
  if (o.requestedTokenType !== undefined) {
    if (o.exchange !== "token_exchange") {
      throw new Error('"requestedTokenType" applies to the "token_exchange" exchange only');
    }
    requestedTokenType = plainString("requestedTokenType", o.requestedTokenType, MAX_VALUE);
  }
  return {
    exchange: o.exchange,
    tokenUrl,
    audience,
    ...(clientId !== undefined ? { clientId } : {}),
    scopes,
    subjectScope: subjectScope as SubjectScope,
    ...(requestedTokenType !== undefined ? { requestedTokenType } : {}),
  };
}

/** `https://authority/rest` split at the end of the authority. */
function splitTokenUrl(tokenUrl: string): { authority: string; rest: string } {
  const scheme = "https://";
  if (!tokenUrl.startsWith(scheme)) throw new Error('"tokenUrl" must use https');
  const afterScheme = tokenUrl.slice(scheme.length);
  const end = afterScheme.search(/[/?#]/);
  return end === -1
    ? { authority: afterScheme, rest: "" }
    : { authority: afterScheme.slice(0, end), rest: afterScheme.slice(end) };
}

function assertNotACredentialTarget(tokenHost: string, credentialHosts: readonly string[]): void {
  if (credentialHosts.some((host) => hostPatternsOverlap(host, tokenHost))) {
    throw new Error(
      `the token endpoint host "${tokenHost}" must not be a host of the connector: the connector must not add its credential to requests for the token endpoint`,
    );
  }
}

const WHOLE_PLACEHOLDER_RE = /^\{settings\.([a-z][a-z0-9_]*)\}$/;

/**
 * The setting that is the whole host of the token URL, if one is. Its value
 * names the token endpoint. It is not a host the connector injects onto.
 */
export function tokenHostSetting(spec: FederatedSpec): string | undefined {
  return WHOLE_PLACEHOLDER_RE.exec(splitTokenUrl(spec.tokenUrl).authority)?.[1];
}

/**
 * Check a spec's placeholders against the connector's settings, and the token
 * URL as far as it is literal. A placeholder may stand for a whole host (a
 * `host` setting) or sit after the host (a `host` or `string` setting).
 */
export function checkFederatedTemplates(
  spec: FederatedSpec,
  settings: readonly ConnectorSetting[],
  staticHosts: readonly string[],
): void {
  const declared = new Map(settings.map((setting) => [setting.name, setting]));
  for (const field of TEMPLATE_FIELDS) {
    const value = spec[field];
    if (value === undefined) continue;
    if (/[{}]/.test(value.replace(PLACEHOLDER_RE, ""))) {
      throw new Error(`"${field}" may use "{" and "}" only in a {settings.<name>} placeholder`);
    }
    for (const [, name] of value.matchAll(PLACEHOLDER_RE)) {
      const setting = declared.get(name!);
      if (!setting) throw new Error(`"${field}" refers to {settings.${name}}, which is not a declared setting`);
      if (setting.kind === "hosts") {
        throw new Error(`"${field}" refers to {settings.${name}}, which holds more than one value`);
      }
    }
  }
  const { authority, rest } = splitTokenUrl(spec.tokenUrl);
  if (authority.includes("{")) {
    const whole = WHOLE_PLACEHOLDER_RE.exec(authority);
    if (!whole || declared.get(whole[1]!)?.kind !== "host") {
      throw new Error('the host of "tokenUrl" must be literal or exactly one {settings.<name>} of kind "host"');
    }
    return;
  }
  const literal = assertGuardedUrl(`https://${authority}${rest.replace(PLACEHOLDER_RE, "x")}`);
  assertNotACredentialTarget(literal.hostname, staticHosts);
}

/**
 * Resolve a spec's placeholders with the connection's setting values. Throws
 * when a value is missing, when the token URL is not one the exchange may
 * call, or when its host is a host the connector injects onto.
 */
export function resolveFederatedSpec(
  spec: FederatedSpec,
  values: Readonly<Record<string, string>>,
  credentialHosts: readonly string[],
): FederatedSpec {
  const fill = (template: string, encode: (value: string) => string): string =>
    template.replace(PLACEHOLDER_RE, (_match, name: string) => {
      const value = values[name];
      if (value === undefined) throw new Error(`the setting "${name}" has no value`);
      return encode(value);
    });
  const raw = (value: string) => value;
  // A value of dots only would move the path up a level when the URL is parsed.
  const pathPart = (value: string): string => {
    if (/^\.+$/.test(value)) throw new Error(`the value "${value}" cannot be a part of the token URL`);
    return encodeURIComponent(value);
  };
  const { authority, rest } = splitTokenUrl(spec.tokenUrl);
  const filledRest = fill(rest, pathPart);
  const tokenUrl = assertGuardedUrl(`https://${fill(authority, raw)}${filledRest}`);
  // A parser removes dot segments, also those that a value completes
  // (`%` + `2e`). The path that is called must be the path that was written.
  if (tokenUrl.pathname + tokenUrl.search !== (filledRest || "/")) {
    throw new Error("the setting values change the path of the token URL");
  }
  assertNotACredentialTarget(tokenUrl.hostname, credentialHosts);
  return {
    ...spec,
    tokenUrl: tokenUrl.toString(),
    audience: fill(spec.audience, raw),
    ...(spec.clientId !== undefined ? { clientId: fill(spec.clientId, raw) } : {}),
  };
}
