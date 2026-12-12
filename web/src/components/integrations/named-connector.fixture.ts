// A named federated connector shaped like the built-in Google Cloud connector,
// as ListConnectors and GetIntegrationCatalog serve it, plus a connection of it.

import { create } from "@bufbuild/protobuf";

import {
  ConnectorSchema,
  IntegrationConnectionSchema,
  type IntegrationConnection,
} from "../../gen/engram/app/v1/integration_pb";

export const WIF_PROVIDER =
  "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/oidc";
export const SERVICE_ACCOUNT = "reader@customer.iam.gserviceaccount.com";

export const NAMED_CONNECTOR_JSON = {
  provider: "gcp",
  protocol: "http",
  connectionModel: "named",
  display: { name: "Google Cloud", category: "cloud", blurb: "Call Google Cloud APIs." },
  hosts: [],
  credential: {
    source: "federated",
    federated: {
      exchange: "token_exchange",
      tokenUrl: "https://sts.googleapis.com/v1/token",
      audience: "{settings.workload_identity_provider}",
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
      subjectScope: "session",
    },
    injects: [{ header: "Authorization", template: "Bearer {}" }],
  },
  settings: [
    {
      name: "workload_identity_provider",
      label: "Workload identity provider",
      kind: "string",
      pattern:
        "^//iam\\.googleapis\\.com/projects/[0-9]+/locations/global/workloadIdentityPools/[a-z][a-z0-9-]{3,31}/providers/[a-z][a-z0-9-]{3,31}$",
    },
    {
      name: "service_account_email",
      label: "Service account email",
      kind: "string",
      pattern: "^[a-z0-9][a-z0-9-]{2,62}@[a-z0-9-]{1,63}\\.iam\\.gserviceaccount\\.com$",
    },
    { name: "endpoints", label: "Endpoints", kind: "hosts" },
    {
      name: "cloud_sql_postgres_instance",
      label: "Cloud SQL PostgreSQL instance",
      kind: "string",
      required: false,
    },
  ],
  operations: [],
};

export const NAMED_CONNECTOR_ROW = create(ConnectorSchema, {
  provider: "gcp",
  configJson: JSON.stringify(NAMED_CONNECTOR_JSON),
  builtin: true,
  status: "available",
});

export const NAMED_CATALOG_ENTRY = {
  provider: "gcp",
  credentialSource: "federated",
  connectionModel: "named",
  defaultConnectionId: "",
  hosts: ["compute.googleapis.com"],
  display: {
    name: "Google Cloud",
    category: "cloud",
    blurb: "Call Google Cloud APIs.",
    icon: { mono: "GC", color: "#4285f4", logo: "" },
  },
  capabilities: [
    {
      action: "compute.instances.get",
      access: "read",
      asset: "",
      label: "Describe Compute Engine instances",
      host: "compute.googleapis.com",
    },
  ],
};

export function namedConnection(
  overrides: Partial<Omit<IntegrationConnection, "$typeName">> = {},
  settings: Record<string, string> = {},
): IntegrationConnection {
  return create(IntegrationConnectionSchema, {
    id: "connection-1",
    alias: "prod-readonly",
    provider: "gcp",
    displayName: "Production read only",
    genericOidcIssuer: true,
    configJson: JSON.stringify({
      settings: {
        workload_identity_provider: WIF_PROVIDER,
        service_account_email: SERVICE_ACCOUNT,
        endpoints: "logging.googleapis.com",
        ...settings,
      },
    }),
    ...overrides,
  });
}
