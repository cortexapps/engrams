import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const identityField = z.string().min(1);
const connection = z.strictObject({
  connection_id: identityField,
  provider: identityField,
});

// The coordinator and host use bincode, which requires an externally tagged source.
const mintSource = z.union([
  z.strictObject({
    oauth_binding: z.strictObject({
      revision: identityField,
      provider: identityField,
      endpoint: identityField,
    }),
  }),
  z.strictObject({ connection }),
  // The connection ID identifies the OAuth credential in the sealed store.
  z.strictObject({ oauth_connector: connection }),
  // The compiler records the launching user for each later credential lookup.
  z.strictObject({ oauth_user: connection.extend({ user_id: identityField }) }),
  // The broker exchanges a signed assertion. The entry keeps its header template.
  z.strictObject({ federated: connection }),
]);

const gate = z.strictObject({
  hosts: z.array(z.string()),
  methods: z.array(z.string()),
  path_globs: z.array(z.string()),
  // Both selectors are empty for REST requests.
  graphql_operation: z.string(),
  graphql_field: z.string(),
  mcp_tool: z.string().exactOptional(),
});

const inject = gate
  .extend({
    header_name: z.string(),
    header_template: z.string(),
    secret_ref: z.string(),
    mint_source: mintSource.nullable(),
  })
  .refine(({ secret_ref, mint_source }) =>
    mint_source === null ? secret_ref.length > 0 && !/\s/.test(secret_ref) : secret_ref === "",
  );

const fieldPairs = z.array(z.tuple([z.string(), z.string()]));
const observe = gate.extend({
  provider: z.string(),
  asset_kind: z.string(),
  surface: z.string(),
  success_status_class: z.string().nullable(),
  // A 2xx response without GraphQL errors takes precedence over the status class.
  success_no_graphql_errors: z.boolean(),
  success_no_mcp_error: z.boolean().exactOptional(),
  // Extractor paths can read the response or the GraphQL request variables.
  data: fieldPairs,
  fetchable: z.string().nullable(),
  url_fallback: z.strictObject({ pattern: z.string(), fields: fieldPairs }).nullable(),
});

const allowlist = {
  allow_hosts: z.array(z.string()),
  allow_host_patterns: z.array(z.string()),
};
const network = z.strictObject({
  default: z.enum(["deny", "allow"]),
  ...allowlist,
});
const secret = z.strictObject({
  secret_ref: z.string().min(1),
  env_var: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  // An omitted mode can select literal delivery in the host reader.
  mode: z.enum(["literal", "broker"]),
  ...allowlist,
});

const guestService = z.string();
const tunnel = z.strictObject({
  // A session-local policy name. The connector determines the destination.
  id: z.string(),
  connector: z.string(),
  // The host connector validates the contents of this string.
  config_json: z.string(),
  mint_source: mintSource.nullable(),
});

const policy = z.strictObject({
  gates: z.array(gate).exactOptional(),
  mcp_injects: z.array(inject).exactOptional(),
  injects: z.array(inject),
  observes: z.array(observe),
  network,
  secrets: z
    .array(secret)
    .refine((entries) => new Set(entries.map((s) => s.env_var)).size === entries.length),
  guest_services: z.array(guestService),
  tunnels: z.array(tunnel),
});

export type CredentialMintSourceJson = z.infer<typeof mintSource>;
export type IntegrationGateJson = z.infer<typeof gate>;
export type IntegrationInjectJson = z.infer<typeof inject>;
export type IntegrationObserveJson = z.infer<typeof observe>;
export type IntegrationNetworkJson = z.infer<typeof network>;
export type IntegrationSecretJson = z.infer<typeof secret>;
export type GuestService = z.infer<typeof guestService>;
export type SessionTunnelJson = z.infer<typeof tunnel>;
export type IntegrationPolicyJson = z.infer<typeof policy>;

/** Check the saved format only. The caller must verify authority separately. */
export function decodeCompiledPolicy(value: unknown): IntegrationPolicyJson {
  const result = policy.safeParse(value);
  // Even a strict Zod object can drop an own __proto__ key from parsed JSON.
  if (!result.success || !isDeepStrictEqual(result.data, value)) {
    throw new Error("Saved integration policy is invalid");
  }
  return result.data;
}
