/**
 * Google Cloud's connector extension: what `gcp.json` cannot state. It holds
 * the stored config shape, the operation table and its policy compilation,
 * service-account impersonation after the token exchange, the Cloud SQL
 * tunnel, the metadata service of the guest, and the setup script.
 */

import { ConnectError, Code } from "@connectrpc/connect";

import { isDeniedGoogleHost } from "../integrations/google-credential-denylist.ts";
import type { HttpsClient } from "../integrations/guarded-https.ts";
import type { ConnectorExtension, ExtensionGrant, ExtensionPolicySink } from "./extensions.ts";
import type { IntegrationInjectJson } from "./registry.ts";

export const CLOUD_SQL_POSTGRES_CONNECT = "cloudsql.postgres.connect";
export const CLOUD_SQL_TUNNEL_CONNECTOR = "gcp.cloud_sql";

/**
 * The egress surface of one curated operation. The proxy matches `methods`
 * and `path_globs` independently inside one inject entry, so the REST paths
 * and the gRPC paths never share an entry: a `["GET","POST"]` entry allows
 * `POST` on a REST resource path, which is a write (`timeSeries.create`).
 */
export interface GoogleOperationPolicy {
  host: string;
  /** The name an operator sees. The integration catalog serves it to the web. */
  label: string;
  /** Whether granting this lets a session CHANGE something. Derived from the
   * REST verbs below and asserted against them by the catalog-sync test. */
  access: "read" | "write";
  /** REST surface: these methods bind to these path globs only. Resource
   * constraints narrow these paths. */
  rest: { methods: string[]; paths: string[] };
  /** gRPC full-method paths. Always POST-only, in their own inject entry.
   * A resource constraint cannot scope a gRPC request body, so a constrained
   * grant drops the gRPC surface. */
  grpcPaths: string[];
  /** Resource-constraint rule:
   *  - a RegExp: a constraint must be an API path this expression accepts;
   *  - "none": the operation takes no resource constraints, because the HTTP
   *    path boundary cannot enforce them. */
  constraint: RegExp | "none";
}

/** The curated operations: host, REST and gRPC surfaces, and the constraint rule. */
export const CURATED_GOOGLE_OPERATIONS: Record<string, GoogleOperationPolicy> = {
  "compute.instances.get": {
    host: "compute.googleapis.com",
    label: "Describe Compute Engine instances",
    access: "read",
    rest: { methods: ["GET"], paths: ["/compute/v1/projects/*/zones/*/instances/*"] },
    grpcPaths: [],
    constraint: /^\/compute\/v1\/projects\/[^/]+\/zones\/[^/]+\/instances\/[^/]+$/,
  },
  "compute.instances.start": {
    host: "compute.googleapis.com",
    label: "Start Compute Engine instances",
    access: "write",
    rest: { methods: ["POST"], paths: ["/compute/v1/projects/*/zones/*/instances/*/start"] },
    grpcPaths: [],
    constraint: /^\/compute\/v1\/projects\/[^/]+\/zones\/[^/]+\/instances\/[^/]+\/start$/,
  },
  "compute.instances.stop": {
    host: "compute.googleapis.com",
    label: "Stop Compute Engine instances",
    access: "write",
    rest: { methods: ["POST"], paths: ["/compute/v1/projects/*/zones/*/instances/*/stop"] },
    grpcPaths: [],
    constraint: /^\/compute\/v1\/projects\/[^/]+\/zones\/[^/]+\/instances\/[^/]+\/stop$/,
  },
  "logging.entries.list": {
    host: "logging.googleapis.com",
    label: "Read Cloud Logging entries",
    access: "read",
    // The Logging REST list endpoint is POST by API design.
    rest: { methods: ["POST"], paths: ["/v2/entries:list"] },
    grpcPaths: ["/google.logging.v2.LoggingServiceV2/ListLogEntries"],
    // The resource filter rides in the request body, not the path.
    constraint: "none",
  },
  "trace.traces.list": {
    host: "cloudtrace.googleapis.com",
    label: "List Cloud Trace traces",
    access: "read",
    rest: { methods: ["GET"], paths: ["/v1/projects/*/traces"] },
    grpcPaths: [],
    constraint: /^\/v1\/projects\/[^/]+\/traces$/,
  },
  "trace.traces.get": {
    host: "cloudtrace.googleapis.com",
    label: "Read Cloud Trace details",
    access: "read",
    rest: { methods: ["GET"], paths: ["/v1/projects/*/traces/*"] },
    grpcPaths: [],
    constraint: /^\/v1\/projects\/[^/]+\/traces\/[^/]+$/,
  },
  "monitoring.metricdescriptors.list": {
    host: "monitoring.googleapis.com",
    label: "List Cloud Monitoring metric descriptors",
    access: "read",
    rest: { methods: ["GET"], paths: ["/v3/projects/*/metricDescriptors"] },
    grpcPaths: ["/google.monitoring.v3.MetricService/ListMetricDescriptors"],
    constraint: /^\/v3\/projects\/[^/]+\/metricDescriptors$/,
  },
  "monitoring.timeseries.list": {
    host: "monitoring.googleapis.com",
    label: "Read Cloud Monitoring time series",
    access: "read",
    rest: { methods: ["GET"], paths: ["/v3/projects/*/timeSeries"] },
    grpcPaths: ["/google.monitoring.v3.MetricService/ListTimeSeries"],
    constraint: /^\/v3\/projects\/[^/]+\/timeSeries$/,
  },
  "container.clusters.get": {
    host: "container.googleapis.com",
    label: "Get GKE cluster credentials",
    access: "read",
    rest: { methods: ["GET"], paths: ["/v1/projects/*/locations/*/clusters/*"] },
    grpcPaths: [],
    constraint: /^\/v1\/projects\/[^/]+\/locations\/[^/]+\/clusters\/[^/]+$/,
  },
  "iap.tunnel": {
    host: "tunnel.cloudproxy.app",
    label: "Open IAP tunnels",
    access: "write",
    // The IAP tunnel endpoint upgrades a GET and accepts POST control frames.
    // Both verbs address the same non-REST endpoint, so one entry is correct.
    rest: { methods: ["GET", "POST"], paths: ["/v4/connect*"] },
    grpcPaths: [],
    constraint: /^\/v4\/connect$/,
  },
};

/**
 * Operations that produce credentials. A grant of one is refused. The egress
 * proxy refuses the same surfaces at request time from its own table
 * (`crates/engram-egress-proxy/policy/`), so a grant that reaches a session
 * still cannot use them.
 */
export const FORBIDDEN_GOOGLE_OPERATIONS: ReadonlySet<string> = new Set([
  "iam.serviceaccountkeys.create",
  "iam.generateaccesstoken",
  "iam.generateidtoken",
  "iam.signblob",
  "iam.signjwt",
]);

/** The pass-through operations. They take free-form path constraints. */
export const GOOGLE_PASSTHROUGH_OPERATIONS = ["api.call", "gke.api.call"] as const;

/**
 * A pass-through operation has no fixed host: it reaches the endpoints of the
 * connection. `endpoint` is the kind of endpoint it applies to, and the
 * editor offers the operation only when the connection has one.
 */
export const GOOGLE_PASSTHROUGH_CATALOG: Record<
  (typeof GOOGLE_PASSTHROUGH_OPERATIONS)[number],
  { label: string; access: "read" | "write"; endpoint: "google-api" | "non-google-api" }
> = {
  "api.call": {
    label: "Call configured Google APIs",
    access: "write",
    endpoint: "google-api",
  },
  "gke.api.call": {
    label: "Call the configured GKE API server",
    access: "write",
    endpoint: "non-google-api",
  },
};

function isPassthroughOperation(operation: string): boolean {
  return (GOOGLE_PASSTHROUGH_OPERATIONS as readonly string[]).includes(operation);
}

function constrainedPaths(operation: string, defaults: string[], constraints: readonly string[]): string[] {
  if (constraints.length === 0) return defaults;
  const curated = CURATED_GOOGLE_OPERATIONS[operation];
  if (curated?.constraint === "none") {
    throw new ConnectError(
      `${operation} resource constraints cannot be enforced at the HTTP path boundary`,
      Code.InvalidArgument,
    );
  }
  const validator = curated?.constraint;
  for (const constraint of constraints) {
    if (
      constraint.length > 2048 ||
      !constraint.startsWith("/") ||
      constraint.includes("://") ||
      constraint.includes("?") ||
      constraint.includes("..") ||
      (validator !== undefined && !validator.test(constraint))
    ) {
      throw new ConnectError(
        `resource constraint "${constraint}" is not a valid ${operation} API path`,
        Code.InvalidArgument,
      );
    }
  }
  return [...new Set(constraints)];
}

/**
 * Check the shape of Google grants: a known operation with valid resource
 * constraints. It reads no connection state. `compileGooglePolicy` applies
 * the state (enabled, host membership, config validity) at session create.
 */
export function validateGoogleGrants(grants: readonly ExtensionGrant[]): void {
  for (const grant of grants) {
    if (grant.operation === CLOUD_SQL_POSTGRES_CONNECT) {
      if (grant.resourceConstraints.length > 0) {
        throw new ConnectError(
          `${CLOUD_SQL_POSTGRES_CONNECT} does not accept resource constraints`,
          Code.InvalidArgument,
        );
      }
      continue;
    }
    const curated = CURATED_GOOGLE_OPERATIONS[grant.operation];
    if (!curated && !isPassthroughOperation(grant.operation)) {
      throw new ConnectError(
        `unknown Google Cloud operation "${grant.operation}"`,
        Code.InvalidArgument,
      );
    }
    // Validation only; the returned paths are recomputed at compile time.
    constrainedPaths(grant.operation, curated?.rest.paths ?? [], grant.resourceConstraints);
  }
}

/**
 * Compile Google grants to inject entries and tunnels.
 *
 * The hosts are not added to the network allow list: an inject entry makes its
 * host reachable. When the mint fails at boot, the coordinator drops the
 * entry, and nothing else allows the host.
 */
export function compileGooglePolicy(
  sink: ExtensionPolicySink,
  grants: readonly ExtensionGrant[],
): void {
  validateGoogleGrants(grants);
  for (const grant of grants) {
    const connection = grant.connection;
    const mintSource = {
      federated: { connection_id: connection.id, provider: connection.provider },
    };
    if (!connection.enabled) {
      throw new ConnectError(
        `Google Cloud connection "${connection.alias}" is disabled`,
        Code.FailedPrecondition,
      );
    }
    const config = assertGoogleCloudConfig({ ...connection.config });
    if (grant.operation === CLOUD_SQL_POSTGRES_CONNECT) {
      if (!config.cloudSqlPostgresInstance) {
        throw new ConnectError(
          `Google Cloud connection "${connection.alias}" has no Cloud SQL PostgreSQL instance`,
          Code.FailedPrecondition,
        );
      }
      const tunnelConfig = JSON.stringify({
        instance: config.cloudSqlPostgresInstance,
        database_user: config.serviceAccountEmail.replace(/\.gserviceaccount\.com$/, ""),
      });
      const existing = sink.tunnels.find((entry) => entry.id === connection.alias);
      if (
        existing &&
        (existing.connector !== CLOUD_SQL_TUNNEL_CONNECTOR ||
          existing.config_json !== tunnelConfig ||
          JSON.stringify(existing.mint_source) !== JSON.stringify(mintSource))
      ) {
        throw new ConnectError(
          `integration grants define conflicting tunnel "${connection.alias}"`,
          Code.InvalidArgument,
        );
      }
      if (!existing) {
        sink.tunnels.push({
          id: connection.alias,
          connector: CLOUD_SQL_TUNNEL_CONNECTOR,
          config_json: tunnelConfig,
          mint_source: mintSource,
        });
      }
      continue;
    }
    const curated = CURATED_GOOGLE_OPERATIONS[grant.operation];
    const hosts = curated ? [curated.host] : config.endpoints;
    if (curated && !config.endpoints.includes(curated.host)) {
      throw new ConnectError(
        `Google Cloud connection "${connection.alias}" does not enable ${curated.host}`,
        Code.FailedPrecondition,
      );
    }
    // One inject entry per {methods, paths} surface. The proxy matches methods
    // and paths independently inside one entry, so a curated read operation
    // must keep its GET-only REST paths and its POST-only gRPC paths apart.
    const surfaces: Array<{ methods: string[]; paths: string[] }> = curated
      ? [
          {
            methods: curated.rest.methods,
            paths: constrainedPaths(grant.operation, curated.rest.paths, grant.resourceConstraints),
          },
          ...(curated.grpcPaths.length > 0 && grant.resourceConstraints.length === 0
            ? [{ methods: ["POST"], paths: curated.grpcPaths }]
            : []),
        ]
      : [{
          methods: [],
          paths: constrainedPaths(grant.operation, [], grant.resourceConstraints),
        }];
    for (const host of hosts) {
      const isGoogleApi = host.endsWith(".googleapis.com");
      if (grant.operation === "api.call" && !isGoogleApi) continue;
      if (grant.operation === "gke.api.call" && isGoogleApi) continue;
      for (const surface of surfaces) {
        const entry: IntegrationInjectJson = {
          hosts: [host],
          header_name: "Authorization",
          header_template: "Bearer {}",
          secret_ref: "",
          mint_source: mintSource,
          methods: surface.methods,
          path_globs: surface.paths.map((path) => `segment-path:${path}`),
          graphql_operation: "",
          graphql_field: "",
        };
        sink.inject(entry, connection.id);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Stored config
// ---------------------------------------------------------------------------

/**
 * A full workload-identity provider resource. Google's rule for a pool id and
 * a provider id: 4-32 lowercase letters, digits and hyphens, starting with a
 * letter.
 */
const WIF_PROVIDER_RESOURCE =
  /^\/\/iam\.googleapis\.com\/projects\/[0-9]+\/locations\/global\/workloadIdentityPools\/[a-z][a-z0-9-]{3,31}\/providers\/[a-z][a-z0-9-]{3,31}$/;

/** The stored config of a Google Cloud connection. */
export interface GoogleCloudConnectionConfig {
  workloadIdentityProvider: string;
  serviceAccountEmail: string;
  endpoints: string[];
  /** Exact public-IP PostgreSQL instance exposed through the host tunnel. */
  cloudSqlPostgresInstance?: string;
}

export function assertGoogleCloudConfig(value: Record<string, unknown>): GoogleCloudConnectionConfig {
  const allowedKeys = new Set([
    "workloadIdentityProvider",
    "serviceAccountEmail",
    "endpoints",
    "cloudSqlPostgresInstance",
  ]);
  const unknownKeys = Object.keys(value).filter((key) => !allowedKeys.has(key));
  if (unknownKeys.length > 0) {
    throw new Error(`Google Cloud config contains unsupported fields: ${unknownKeys.join(", ")}`);
  }
  const workloadIdentityProvider = value.workloadIdentityProvider;
  const serviceAccountEmail = value.serviceAccountEmail;
  const endpoints = value.endpoints;
  const cloudSqlPostgresInstance = value.cloudSqlPostgresInstance;
  if (
    typeof workloadIdentityProvider !== "string" ||
    !WIF_PROVIDER_RESOURCE.test(workloadIdentityProvider)
  ) {
    throw new Error("workload identity provider must be a full Google provider resource");
  }
  // Google reserves the `gcp-` prefix on both ids: such a resource cannot exist.
  const reserved = workloadIdentityProvider
    .split("/")
    .some((segment) => segment.startsWith("gcp-"));
  if (reserved) {
    throw new Error("Google reserves the `gcp-` prefix for pool and provider ids");
  }
  if (
    typeof serviceAccountEmail !== "string" ||
    !/^[a-z0-9][a-z0-9-]{2,62}@[a-z0-9-]{1,63}\.iam\.gserviceaccount\.com$/.test(serviceAccountEmail)
  ) {
    throw new Error("service account email is invalid");
  }
  if (!Array.isArray(endpoints) || !endpoints.every((entry) => typeof entry === "string")) {
    throw new Error("endpoints must be a list of exact hostnames");
  }
  const normalized = [...new Set(endpoints.map((entry) => entry.toLowerCase()))].sort();
  for (const endpoint of normalized) {
    if (
      endpoint.includes("*") || endpoint.includes(":") || endpoint.includes("/") ||
      !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(endpoint)
    ) {
      throw new Error(`endpoint "${endpoint}" must be an exact hostname`);
    }
    if (isDeniedGoogleHost(endpoint)) {
      throw new Error(`credential exchange endpoint "${endpoint}" cannot be guest-accessible`);
    }
  }
  if (
    cloudSqlPostgresInstance !== undefined &&
    (typeof cloudSqlPostgresInstance !== "string" ||
      !/^[a-z][a-z0-9-]{4,28}[a-z0-9]:[a-z0-9-]{1,64}:[a-z][a-z0-9-]{0,96}$/.test(
        cloudSqlPostgresInstance,
      ))
  ) {
    throw new Error("Cloud SQL PostgreSQL instance must be project:region:instance");
  }
  return {
    workloadIdentityProvider,
    serviceAccountEmail,
    endpoints: normalized,
    ...(cloudSqlPostgresInstance ? { cloudSqlPostgresInstance } : {}),
  };
}

/** The setting values of `gcp.json` that a stored config holds. */
function googleSettingsOf(config: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof config.workloadIdentityProvider === "string") {
    out.workload_identity_provider = config.workloadIdentityProvider;
  }
  if (typeof config.serviceAccountEmail === "string") {
    out.service_account_email = config.serviceAccountEmail;
  }
  if (
    Array.isArray(config.endpoints) && config.endpoints.length > 0 &&
    config.endpoints.every((entry) => typeof entry === "string")
  ) {
    out.endpoints = config.endpoints.join(",");
  }
  if (typeof config.cloudSqlPostgresInstance === "string" && config.cloudSqlPostgresInstance) {
    out.cloud_sql_postgres_instance = config.cloudSqlPostgresInstance;
  }
  return out;
}

/** The stored config for these setting values. Throws on an invalid value. */
function googleConfigOf(settings: Readonly<Record<string, string>>): Record<string, unknown> {
  return {
    ...assertGoogleCloudConfig({
      workloadIdentityProvider: settings.workload_identity_provider,
      serviceAccountEmail: settings.service_account_email,
      endpoints: (settings.endpoints ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ""),
      ...(settings.cloud_sql_postgres_instance
        ? { cloudSqlPostgresInstance: settings.cloud_sql_postgres_instance }
        : {}),
    }),
  };
}

// ---------------------------------------------------------------------------
// Mint: impersonation after the token exchange
// ---------------------------------------------------------------------------

const IAM_CREDENTIALS_ORIGIN = "https://iamcredentials.googleapis.com";
export const GOOGLE_OAUTH_SCOPES = {
  api: "https://www.googleapis.com/auth/cloud-platform",
  cloud_sql_admin: "https://www.googleapis.com/auth/sqlservice.admin",
  cloud_sql_login: "https://www.googleapis.com/auth/sqlservice.login",
} as const;

export function googleOAuthScope(purpose: string): string {
  switch (purpose) {
    case "api":
      return GOOGLE_OAUTH_SCOPES.api;
    case "cloud_sql_admin":
      return GOOGLE_OAUTH_SCOPES.cloud_sql_admin;
    case "cloud_sql_login":
      return GOOGLE_OAUTH_SCOPES.cloud_sql_login;
    default:
      throw new Error(`unsupported Google credential purpose "${purpose}"`);
  }
}
// Longer than the five minutes before expiry at which the host proxy
// refreshes, so that a request does not cause a mint each time.
const ACCESS_TOKEN_LIFETIME_SECONDS = 900;

const GOOGLE_REQUEST_TIMEOUT_MS = 10_000;

/**
 * The client for Google's fixed endpoints. It has no address check: a
 * deployment can resolve `googleapis.com` to a private endpoint.
 */
const googleHttps: HttpsClient = async ({ url, method, headers, body }) => {
  const response = await fetch(url, {
    method,
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(GOOGLE_REQUEST_TIMEOUT_MS),
  });
  return { status: response.status, body: await response.text() };
};

function checkGoogleMint(input: { config: Readonly<Record<string, unknown>>; purpose: string }): void {
  const config = assertGoogleCloudConfig({ ...input.config });
  googleOAuthScope(input.purpose);
  if (input.purpose !== "api" && !config.cloudSqlPostgresInstance) {
    throw new Error("Cloud SQL credential requested without a configured instance");
  }
}

/** Exchange the federated token for a token of the connection's service account. */
async function impersonate(input: {
  https: HttpsClient;
  config: Readonly<Record<string, unknown>>;
  token: { accessToken: string };
  purpose: string;
}): Promise<{ token: string; expiresAt: Date }> {
  const config = assertGoogleCloudConfig({ ...input.config });
  const response = await input.https({
    url: `${IAM_CREDENTIALS_ORIGIN}/v1/projects/-/serviceAccounts/` +
      `${encodeURIComponent(config.serviceAccountEmail)}:generateAccessToken`,
    method: "POST",
    headers: {
      authorization: `Bearer ${input.token.accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      scope: [googleOAuthScope(input.purpose)],
      lifetime: `${ACCESS_TOKEN_LIFETIME_SECONDS}s`,
    }),
  });
  if (response.status !== 200) {
    throw new Error(`Google service account impersonation failed with status ${response.status}`);
  }
  let iam: { accessToken?: string; expireTime?: string } = {};
  try {
    iam = JSON.parse(response.body);
  } catch {
    // A parse error can quote the body; the check below reports it instead.
  }
  if (!iam?.accessToken || !iam.expireTime) {
    throw new Error("Google IAM Credentials response was incomplete");
  }
  return { token: iam.accessToken, expiresAt: new Date(iam.expireTime) };
}

// ---------------------------------------------------------------------------
// Setup document
// ---------------------------------------------------------------------------

export function googleSetupDoc(
  row: { id: string; config: Readonly<Record<string, unknown>> },
  issuer: string,
  deploymentId: string,
): { audience: string; gcloudScript: string; terraform: string } {
  const google = assertGoogleCloudConfig({ ...row.config });
  const match = google.workloadIdentityProvider.match(
    /^\/\/iam\.googleapis\.com\/projects\/([0-9]+)\/locations\/global\/workloadIdentityPools\/([a-z0-9-]+)\/providers\/([a-z0-9-]+)$/,
  );
  if (!match) throw new Error("stored Google provider resource is invalid");
  const [, projectNumber, poolId, providerId] = match;
  // A Terraform resource name is an address, so it must differ between the
  // connections of one project. The provider id is unique per connection.
  const tfName = `engrams_${providerId!.replace(/-/g, "_")}`;
  // `engrams_organization` carries the deployment id.
  const condition =
    `assertion.engrams_organization == '${deploymentId}' && ` +
    `assertion.engrams_connection == '${row.id}'`;
  const mapping =
    "google.subject=assertion.sub," +
    "attribute.engrams_organization=assertion.engrams_organization," +
    "attribute.engrams_connection=assertion.engrams_connection";
  const principalSet =
    `principalSet://iam.googleapis.com/projects/${projectNumber}/locations/global/` +
    `workloadIdentityPools/${poolId}/attribute.engrams_connection/${row.id}`;
  const cloudSql = google.cloudSqlPostgresInstance?.split(":");
  const cloudSqlProject = cloudSql?.[0];
  const cloudSqlInstance = cloudSql?.[2];
  const cloudSqlCondition = cloudSqlProject && cloudSqlInstance
    ? `resource.name == 'projects/${cloudSqlProject}/instances/${cloudSqlInstance}' && resource.service == 'sqladmin.googleapis.com'`
    : undefined;
  const cloudSqlDatabaseUser = google.serviceAccountEmail.replace(/\.gserviceaccount\.com$/, "");
  const gcloudCloudSql = cloudSqlCondition
    ? [
        ``,
        `# Cloud SQL transport and automatic IAM database login, limited to one instance.`,
        `# First enable the cloudsql.iam_authentication database flag without replacing`,
        `# any existing flags on the instance. Restart it if Google requires one.`,
        `for role in roles/cloudsql.client roles/cloudsql.instanceUser; do`,
        `  gcloud projects add-iam-policy-binding ${cloudSqlProject} --member=serviceAccount:${google.serviceAccountEmail} --role="$role" --condition="expression=${cloudSqlCondition},title=engrams-${row.id}"`,
        `done`,
        ``,
        `gcloud sql users create ${cloudSqlDatabaseUser} --project=${cloudSqlProject} --instance=${cloudSqlInstance} --type=cloud_iam_service_account`,
        ``,
        `# Grant this database user only CONNECT, schema USAGE, and table SELECT.`,
        `# Set default_transaction_read_only=on and a statement_timeout as defense`,
        `# in depth. PostgreSQL grants enforce read-only access.`,
      ]
    : [];
  const terraformCloudSql = cloudSqlCondition
    ? [
        ``,
        `resource "google_project_iam_member" "${tfName}_cloud_sql_client" {`,
        `  project = "${cloudSqlProject}"`,
        `  role    = "roles/cloudsql.client"`,
        `  member  = "serviceAccount:${google.serviceAccountEmail}"`,
        `  condition {`,
        `    title      = "engrams-${row.id}"`,
        `    expression = "${cloudSqlCondition}"`,
        `  }`,
        `}`,
        ``,
        `resource "google_project_iam_member" "${tfName}_cloud_sql_instance_user" {`,
        `  project = "${cloudSqlProject}"`,
        `  role    = "roles/cloudsql.instanceUser"`,
        `  member  = "serviceAccount:${google.serviceAccountEmail}"`,
        `  condition {`,
        `    title      = "engrams-${row.id}"`,
        `    expression = "${cloudSqlCondition}"`,
        `  }`,
        `}`,
        ``,
        `resource "google_sql_user" "${tfName}_database_user" {`,
        `  project  = "${cloudSqlProject}"`,
        `  instance = "${cloudSqlInstance}"`,
        `  name     = "${cloudSqlDatabaseUser}"`,
        `  type     = "CLOUD_IAM_SERVICE_ACCOUNT"`,
        `}`,
      ]
    : [];
  return {
    audience: google.workloadIdentityProvider,
    // The script stops at the first failed command. The pool and the provider
    // are created only when absent, so an operator can run the script again.
    gcloudScript: [
      `#!/usr/bin/env bash`,
      `set -euo pipefail`,
      ``,
      `gcloud iam workload-identity-pools describe ${poolId} --location=global --project=${projectNumber} >/dev/null 2>&1 ||`,
      `  gcloud iam workload-identity-pools create ${poolId} --location=global --project=${projectNumber}`,
      ``,
      `gcloud iam workload-identity-pools providers describe ${providerId} --location=global --workload-identity-pool=${poolId} --project=${projectNumber} >/dev/null 2>&1 ||`,
      `  gcloud iam workload-identity-pools providers create-oidc ${providerId} --location=global --workload-identity-pool=${poolId} --project=${projectNumber} --issuer-uri=${issuer} --allowed-audiences=${google.workloadIdentityProvider} --attribute-mapping=${mapping} --attribute-condition=\"${condition}\"`,
      ``,
      `gcloud iam service-accounts add-iam-policy-binding ${google.serviceAccountEmail} --project=${projectNumber} --role=roles/iam.workloadIdentityUser --member=${principalSet}`,
      ...gcloudCloudSql,
    ].join("\n"),
    terraform: [
      `resource "google_iam_workload_identity_pool" "${tfName}" {`,
      `  project                   = "${projectNumber}"`,
      `  workload_identity_pool_id = "${poolId}"`,
      `}`,
      ``,
      `resource "google_iam_workload_identity_pool_provider" "${tfName}" {`,
      `  project                            = "${projectNumber}"`,
      `  workload_identity_pool_id          = google_iam_workload_identity_pool.${tfName}.workload_identity_pool_id`,
      `  workload_identity_pool_provider_id = "${providerId}"`,
      `  attribute_mapping = {`,
      `    "google.subject"                 = "assertion.sub"`,
      `    "attribute.engrams_organization" = "assertion.engrams_organization"`,
      `    "attribute.engrams_connection"   = "assertion.engrams_connection"`,
      `  }`,
      `  attribute_condition = "${condition}"`,
      `  oidc {`,
      `    issuer_uri        = "${issuer}"`,
      `    allowed_audiences = ["${google.workloadIdentityProvider}"]`,
      `  }`,
      `}`,
      ``,
      `resource "google_service_account_iam_member" "${tfName}" {`,
      `  service_account_id = "projects/${projectNumber}/serviceAccounts/${google.serviceAccountEmail}"`,
      `  role               = "roles/iam.workloadIdentityUser"`,
      `  member             = "${principalSet}"`,
      `}`,
      ...terraformCloudSql,
    ].join("\n"),
  };
}

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

export const googleCloudExtension: ConnectorExtension = {
  settingsOf: googleSettingsOf,
  configOf: googleConfigOf,
  operations: [
    {
      action: CLOUD_SQL_POSTGRES_CONNECT,
      label: "Connect to Cloud SQL PostgreSQL (database role controls access)",
      access: "write",
      host: null,
      endpointRule: null,
      requiresSetting: "cloud_sql_postgres_instance",
    },
    ...Object.entries(CURATED_GOOGLE_OPERATIONS).map(([action, policy]) => ({
      action,
      label: policy.label,
      access: policy.access,
      host: policy.host,
      endpointRule: null,
      requiresSetting: null,
    })),
    ...GOOGLE_PASSTHROUGH_OPERATIONS.map((action) => ({
      action,
      label: GOOGLE_PASSTHROUGH_CATALOG[action].label,
      access: GOOGLE_PASSTHROUGH_CATALOG[action].access,
      host: null,
      endpointRule: GOOGLE_PASSTHROUGH_CATALOG[action].endpoint,
      requiresSetting: null,
    })),
  ],
  forbiddenOperations: FORBIDDEN_GOOGLE_OPERATIONS,
  validateGrants: validateGoogleGrants,
  compilePolicy: compileGooglePolicy,
  credentialPurposes: {
    cloud_sql_admin: [CLOUD_SQL_POSTGRES_CONNECT],
    cloud_sql_login: [CLOUD_SQL_POSTGRES_CONNECT],
  },
  tokenClient: googleHttps,
  checkMint: checkGoogleMint,
  finishMint: impersonate,
  cli: {
    displayName: "Google Cloud",
    bins: ["gcloud", "engram-tunnel"],
    doc: "Use brokered metadata ADC. For Cloud SQL, start engram-tunnel. Do not log in or create credentials.",
  },
  // Google clients read their credential from a metadata service.
  guestServices: ["gcp.gce_metadata"],
  guestEnv: {
    // The Cloud SDK reads GCE_METADATA_ROOT; google-auth reads GCE_METADATA_HOST.
    GCE_METADATA_HOST: "169.254.169.254",
    GCE_METADATA_IP: "169.254.169.254",
    GCE_METADATA_ROOT: "169.254.169.254",
    CLOUDSDK_CORE_CHECK_GCE_METADATA: "true",
  },
  guestBundles: ["integrations-cli"],
  setupDoc(connection, context) {
    const doc = googleSetupDoc(connection, context.issuer, context.deploymentId);
    return { script: doc.gcloudScript, terraform: doc.terraform };
  },
  auditIdentity: (config) =>
    typeof config.serviceAccountEmail === "string" ? config.serviceAccountEmail : undefined,
};
