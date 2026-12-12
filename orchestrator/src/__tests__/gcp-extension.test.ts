/** The Google Cloud connector extension: stored config, operation policy, and its place in policy compile. */

import { describe, expect, test } from "bun:test";
import { Code } from "@connectrpc/connect";

import { connectorExtension, type ExtensionGrant } from "../connectors/extensions.ts";
import {
  CLOUD_SQL_POSTGRES_CONNECT,
  CURATED_GOOGLE_OPERATIONS,
  FORBIDDEN_GOOGLE_OPERATIONS,
  GOOGLE_PASSTHROUGH_OPERATIONS,
  assertGoogleCloudConfig,
  compileGooglePolicy,
  googleCloudExtension,
  googleSetupDoc,
  validateGoogleGrants,
} from "../connectors/gcp-extension.ts";
import {
  buildRegistry,
  compileIntegrationPolicy,
  connectionSettings,
  connectorRegistry,
  grantsCapability,
  parseConnector,
  type Connector,
  type IntegrationGrantSelection,
  type IntegrationPolicyJson,
  type SessionTunnelJson,
} from "../connectors/registry.ts";
import type { IntegrationConnectionStore } from "../db/integration-connections.ts";
import { deniedGoogleHosts } from "../integrations/google-credential-denylist.ts";
import {
  extensionGrants,
  resolveIntegrationGrants,
  validateExtensionGrants,
  type ResolvedIntegrationGrant,
} from "../integrations/grants.ts";

const PROVIDER =
  "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/oidc-dev";
const SERVICE_ACCOUNT = "reader@customer.iam.gserviceaccount.com";

function gcpConnector(): Connector {
  const connector = connectorRegistry().get("gcp");
  if (!connector) throw new Error("the built-in gcp connector is missing");
  return connector;
}

function grant(
  operation: string,
  resourceConstraints: string[] = [],
  endpoints = ["compute.googleapis.com", "logging.googleapis.com"],
): ResolvedIntegrationGrant {
  return {
    grant: { connectionId: "connection-1", operation, resourceConstraints },
    connection: {
      id: "connection-1",
      alias: "prod-readonly",
      provider: "gcp",
      displayName: "Production read only",
      isDefault: false,
      genericOidcIssuer: true,
      config: {
        workloadIdentityProvider: PROVIDER,
        serviceAccountEmail: SERVICE_ACCOUNT,
        endpoints,
      },
      enabled: true,
      testedAt: new Date(0),
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
  };
}

/** A grant on a second connection of the same provider. */
function onSecondConnection(resolved: ResolvedIntegrationGrant, alias: string): ResolvedIntegrationGrant {
  return {
    grant: { ...resolved.grant, connectionId: "connection-2" },
    connection: { ...resolved.connection, id: "connection-2", alias },
  };
}

/** The grant selection that session create gives to policy compile. */
function selection({ grant: g, connection }: ResolvedIntegrationGrant): IntegrationGrantSelection {
  return {
    connectionId: g.connectionId,
    provider: connection.provider,
    operation: g.operation,
    resourceConstraints: g.resourceConstraints,
    settings: connectionSettings(connection),
    connection,
  };
}

function compile(
  resolved: readonly ResolvedIntegrationGrant[],
  registry: Map<string, Connector> = buildRegistry([gcpConnector()]),
): IntegrationPolicyJson {
  return compileIntegrationPolicy(resolved.map(selection), registry);
}

function extensionGrant({ grant: g, connection }: ResolvedIntegrationGrant): ExtensionGrant {
  return { operation: g.operation, resourceConstraints: g.resourceConstraints, connection };
}

const FEDERATED_SOURCE = { federated: { connection_id: "connection-1", provider: "gcp" } };

describe("Google egress policy", () => {
  test("compiles one exact Cloud SQL tunnel without a credential value", () => {
    const resolved = grant(CLOUD_SQL_POSTGRES_CONNECT, [], []);
    resolved.connection.config.cloudSqlPostgresInstance = "customer:us-central1:prod";

    const output = compile([resolved]);

    expect(output.injects).toEqual([]);
    expect(output.tunnels).toEqual([{
      id: "prod-readonly",
      connector: "gcp.cloud_sql",
      config_json: JSON.stringify({
        instance: "customer:us-central1:prod",
        database_user: "reader@customer.iam",
      }),
      mint_source: FEDERATED_SOURCE,
    }]);
    expect(JSON.stringify(output)).not.toContain("ya29");
  });

  test("two Cloud SQL grants on one alias compile one tunnel, and a different tunnel on that alias is refused", () => {
    const first = grant(CLOUD_SQL_POSTGRES_CONNECT, [], []);
    first.connection.config.cloudSqlPostgresInstance = "customer:us-central1:prod";
    expect(compile([first, structuredClone(first)]).tunnels).toHaveLength(1);

    const tunnels: SessionTunnelJson[] = [{
      id: "prod-readonly",
      connector: "gcp.cloud_sql",
      config_json: JSON.stringify({ instance: "customer:us-central1:other", database_user: "reader@customer.iam" }),
      mint_source: FEDERATED_SOURCE,
    }];
    expect(() => compileGooglePolicy({ inject: () => {}, tunnels }, [extensionGrant(first)])).toThrow(
      /conflicting tunnel "prod-readonly"/,
    );
  });

  test("Cloud SQL requires a configured instance and rejects grant constraints", () => {
    expect(() => compile([grant(CLOUD_SQL_POSTGRES_CONNECT, [], [])]))
      .toThrow(/has no Cloud SQL PostgreSQL instance/);
    expect(() => validateGoogleGrants([extensionGrant(grant(
      CLOUD_SQL_POSTGRES_CONNECT,
      ["projects/customer/instances/prod"],
      [],
    ))])).toThrow(/does not accept resource constraints/);
  });

  test("credential-producing operations cannot be granted", async () => {
    const connection = grant("compute.instances.get").connection;
    const store: IntegrationConnectionStore = {
      async list() {
        return [connection];
      },
      async get() {
        return connection;
      },
      async getMany(ids) {
        return ids.map(() => connection);
      },
      async getDefault() {
        return null;
      },
      async create() {
        return connection;
      },
      async update() {
        return connection;
      },
      async delete() {
        return true;
      },
      async markTested() {
        return connection;
      },
      async setEnabled() {
        return connection;
      },
      async setConfig() {
        return connection;
      },
      async ensureDefault() {
        return connection;
      },
    };
    for (const operation of FORBIDDEN_GOOGLE_OPERATIONS) {
      await expect(resolveIntegrationGrants(
        [{ connectionId: connection.id, operation, resourceConstraints: [] }],
        store,
      )).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage: `operation "${operation}" can produce credentials and is not allowed`,
      });
    }

    const observerReads = await resolveIntegrationGrants(
      [
        {
          connectionId: connection.id,
          operation: "monitoring.metricdescriptors.list",
          resourceConstraints: [],
        },
        {
          connectionId: connection.id,
          operation: "monitoring.timeseries.list",
          resourceConstraints: [],
        },
      ],
      store,
    );
    expect(observerReads.map(({ grant: resolved }) => resolved.operation)).toEqual([
      "monitoring.metricdescriptors.list",
      "monitoring.timeseries.list",
    ]);
  });

  test("compiles an exact operation and constrained API path", () => {
    const output = compile([grant("compute.instances.start", [
      "/compute/v1/projects/prod/zones/us-central1-a/instances/engram-dev/start",
    ])]);
    // The host is reachable through the inject entry only. It never enters the
    // network allow list, so a failed mint at boot leaves the host closed.
    expect(output.network.allow_hosts).toEqual([]);
    expect(output.injects).toEqual([{
      hosts: ["compute.googleapis.com"],
      header_name: "Authorization",
      header_template: "Bearer {}",
      secret_ref: "",
      mint_source: FEDERATED_SOURCE,
      methods: ["POST"],
      path_globs: [
        "segment-path:/compute/v1/projects/prod/zones/us-central1-a/instances/engram-dev/start",
      ],
      graphql_operation: "",
      graphql_field: "",
    }]);
  });

  test("rejects constraints that cannot be enforced at the proxy boundary", () => {
    expect(() => compile([
      grant("logging.entries.list", ["/projects/prod"]),
    ])).toThrow(/cannot be enforced/);
    expect(() => compile([
      grant("compute.instances.stop", ["/compute/v1/projects/other"]),
    ])).toThrow(/not a valid/);
    expect(() => compile([
      grant("monitoring.timeseries.list", [
        "/v3/projects/prod/timeSeries?filter=metric.type%3Dx",
      ], ["monitoring.googleapis.com"]),
    ])).toThrow(/not a valid/);
  });

  test("curates the Logging REST and gRPC methods as separate entries", () => {
    const output = compile([grant("logging.entries.list")]);
    expect(output.injects).toEqual([
      expect.objectContaining({
        hosts: ["logging.googleapis.com"],
        methods: ["POST"],
        path_globs: ["segment-path:/v2/entries:list"],
      }),
      expect.objectContaining({
        hosts: ["logging.googleapis.com"],
        methods: ["POST"],
        path_globs: ["segment-path:/google.logging.v2.LoggingServiceV2/ListLogEntries"],
      }),
    ]);
  });

  test("curates Monitoring reads to GET-only REST entries and POST-only gRPC entries", () => {
    const descriptors = grant(
      "monitoring.metricdescriptors.list",
      [],
      ["monitoring.googleapis.com"],
    );
    const timeSeries = grant("monitoring.timeseries.list", [], ["monitoring.googleapis.com"]);

    const output = compile([descriptors, timeSeries]);

    expect(output.injects).toEqual([
      expect.objectContaining({
        hosts: ["monitoring.googleapis.com"],
        methods: ["GET"],
        path_globs: ["segment-path:/v3/projects/*/metricDescriptors"],
      }),
      expect.objectContaining({
        hosts: ["monitoring.googleapis.com"],
        methods: ["POST"],
        path_globs: ["segment-path:/google.monitoring.v3.MetricService/ListMetricDescriptors"],
      }),
      expect.objectContaining({
        hosts: ["monitoring.googleapis.com"],
        methods: ["GET"],
        path_globs: ["segment-path:/v3/projects/*/timeSeries"],
      }),
      expect.objectContaining({
        hosts: ["monitoring.googleapis.com"],
        methods: ["POST"],
        path_globs: ["segment-path:/google.monitoring.v3.MetricService/ListTimeSeries"],
      }),
    ]);
  });

  test("a curated read grant never allows the write verb on a REST resource path", () => {
    // The proxy matches methods and paths independently inside one entry.
    // `POST /v3/projects/*/timeSeries` is `timeSeries.create`, a write. No
    // entry compiled from a read grant can pair POST with a REST resource path.
    const output = compile([
      grant("monitoring.timeseries.list", [], ["monitoring.googleapis.com"]),
    ]);
    const restPath = "segment-path:/v3/projects/*/timeSeries";
    for (const entry of output.injects) {
      const allowsPost = entry.methods.length === 0 || entry.methods.includes("POST");
      const matchesRestPath = entry.path_globs.includes(restPath);
      expect(allowsPost && matchesRestPath).toBe(false);
    }
    // The read stays reachable: GET on the REST path, POST on the gRPC path only.
    expect(output.injects.some((entry) =>
      entry.methods.length === 1 && entry.methods[0] === "GET" &&
      entry.path_globs.includes(restPath)
    )).toBe(true);
    expect(output.injects.some((entry) =>
      entry.methods.length === 1 && entry.methods[0] === "POST" &&
      entry.path_globs.length === 1 &&
      entry.path_globs[0] === "segment-path:/google.monitoring.v3.MetricService/ListTimeSeries"
    )).toBe(true);
  });

  test("a resource constraint narrows the REST paths and drops the gRPC surface", () => {
    // A path constraint cannot scope a gRPC request body, so a constrained
    // grant compiles the REST entry only.
    const output = compile([grant(
      "monitoring.timeseries.list",
      ["/v3/projects/prod/timeSeries"],
      ["monitoring.googleapis.com"],
    )]);
    expect(output.injects).toEqual([
      expect.objectContaining({
        methods: ["GET"],
        path_globs: ["segment-path:/v3/projects/prod/timeSeries"],
      }),
    ]);
  });

  test("separates Trace list and detail paths", () => {
    const list = grant("trace.traces.list", [], ["cloudtrace.googleapis.com"]);
    const get = grant("trace.traces.get", [], ["cloudtrace.googleapis.com"]);

    const output = compile([list, get]);

    expect(output.injects.map((entry) => entry.path_globs)).toEqual([
      ["segment-path:/v1/projects/*/traces"],
      ["segment-path:/v1/projects/*/traces/*"],
    ]);
  });

  test("validates project-scoped observer constraints", () => {
    const monitoring = grant(
      "monitoring.timeseries.list",
      ["/v3/projects/example-project/timeSeries"],
      ["monitoring.googleapis.com"],
    );
    expect(() => compile([monitoring])).not.toThrow();

    const trace = grant(
      "trace.traces.get",
      ["/v1/projects/example-project/traces/trace-1"],
      ["cloudtrace.googleapis.com"],
    );
    expect(() => compile([trace])).not.toThrow();

    const invalid = grant(
      "monitoring.timeseries.list",
      ["/v3/projects/example-project/timeSeries/credential-producing-action"],
      ["monitoring.googleapis.com"],
    );
    expect(() => compile([invalid])).toThrow(/not a valid/);
  });

  test("broad API access remains limited to configured googleapis hosts", () => {
    const resolved = grant("api.call", ["/v1/projects/prod/*"]);
    resolved.connection.config.endpoints = ["compute.googleapis.com", "cluster.example.com"];
    const output = compile([resolved]);
    expect(output.network.allow_hosts).toEqual([]);
    expect(output.injects).toHaveLength(1);
    expect(output.injects[0]!.hosts).toEqual(["compute.googleapis.com"]);
  });

  test("GKE access uses only explicit non-Google API endpoints", () => {
    const resolved = grant("gke.api.call", ["/api/v1/namespaces/default/pods"]);
    resolved.connection.config.endpoints = ["container.googleapis.com", "cluster.example.com"];
    const output = compile([resolved]);
    expect(output.network.allow_hosts).toEqual([]);
    expect(output.injects[0]).toMatchObject({
      hosts: ["cluster.example.com"],
      path_globs: ["segment-path:/api/v1/namespaces/default/pods"],
    });
  });

  test("curated operations require their exact connection endpoint", () => {
    const resolved = grant("iap.tunnel");
    expect(() => compile([resolved])).toThrow(
      /does not enable tunnel\.cloudproxy\.app/,
    );
  });

  // Matcher overlap is structural, not string equality. A glob and a
  // constrained exact path match the same request, and the proxy would send
  // the credential of whichever connection's entry it finds first.
  test("rejects two connections whose matchers can select the same request", () => {
    const broad = grant("monitoring.timeseries.list", [], ["monitoring.googleapis.com"]);
    const scoped = onSecondConnection(
      grant("monitoring.timeseries.list", ["/v3/projects/prod/timeSeries"], ["monitoring.googleapis.com"]),
      "prod-scoped",
    );

    expect(() => compile([broad, scoped])).toThrow(
      /select different credentials for the same requests to monitoring\.googleapis\.com/,
    );
  });

  test("allows two connections with disjoint constrained paths on one host", () => {
    const alpha = grant(
      "monitoring.timeseries.list",
      ["/v3/projects/alpha/timeSeries"],
      ["monitoring.googleapis.com"],
    );
    const beta = onSecondConnection(
      grant("monitoring.timeseries.list", ["/v3/projects/beta/timeSeries"], ["monitoring.googleapis.com"]),
      "beta-scoped",
    );

    const output = compile([alpha, beta]);
    expect(output.injects).toHaveLength(2);
  });

  // Profile save checks the shape only; the connection state gates session create.
  test("validateGoogleGrants accepts a disabled connection that session create rejects", () => {
    const resolved = grant("compute.instances.get");
    resolved.connection.enabled = false;

    expect(() => validateGoogleGrants([extensionGrant(resolved)])).not.toThrow();
    expect(() => validateExtensionGrants([resolved])).not.toThrow();
    expect(() => compile([resolved])).toThrow(/is disabled/);
  });

  test("validateGoogleGrants ignores endpoint membership (connection state)", () => {
    // `iap.tunnel` needs tunnel.cloudproxy.app, which this connection does not
    // enable. An edit of the endpoints disables a connection; a profile that
    // grants it must still save.
    const resolved = grant("iap.tunnel");
    expect(() => validateGoogleGrants([extensionGrant(resolved)])).not.toThrow();
  });

  test("validateGoogleGrants rejects unknown operations and invalid constraints", () => {
    expect(() => validateGoogleGrants([extensionGrant(grant("monitoring.timeseries.write"))])).toThrow(
      /unknown Google Cloud operation/,
    );
    expect(() => validateGoogleGrants([
      extensionGrant(grant("compute.instances.stop", ["/compute/v1/projects/other"])),
    ])).toThrow(/not a valid/);
    expect(() => validateGoogleGrants([
      extensionGrant(grant("logging.entries.list", ["/projects/prod"])),
    ])).toThrow(/cannot be enforced/);
    // Profile save reaches the same check through the extension.
    expect(() => validateExtensionGrants([grant("monitoring.timeseries.write")])).toThrow(
      /unknown Google Cloud operation/,
    );
  });
});

describe("curated Google operation table", () => {
  // The surfaces and the constraint validator of an operation are in one
  // record. This checks that the two halves of each entry agree.
  test("every entry is complete and its validator accepts its own paths", () => {
    const names = Object.keys(CURATED_GOOGLE_OPERATIONS);
    expect(names.length).toBeGreaterThan(0);
    for (const [name, operation] of Object.entries(CURATED_GOOGLE_OPERATIONS)) {
      expect(name).toMatch(/^[a-z][a-z0-9_.-]*$/);
      expect(FORBIDDEN_GOOGLE_OPERATIONS.has(name)).toBe(false);
      expect((GOOGLE_PASSTHROUGH_OPERATIONS as readonly string[]).includes(name)).toBe(false);
      expect(operation.host.length).toBeGreaterThan(0);
      expect(operation.rest.methods.length).toBeGreaterThan(0);
      expect(operation.rest.paths.length).toBeGreaterThan(0);
      for (const path of [...operation.rest.paths, ...operation.grpcPaths]) {
        expect(path.startsWith("/")).toBe(true);
      }
      const constraint = operation.constraint;
      if (constraint === "none") continue;
      for (const glob of operation.rest.paths) {
        // A constraint is a concrete instance of the operation's own glob:
        // the validator must accept the glob with segments filled in, and
        // must reject a path that escapes below it.
        const samples = [glob.replaceAll("*", "example"), glob.replaceAll("*", "")];
        expect(samples.some((sample) => constraint.test(sample))).toBe(true);
        expect(constraint.test(`${glob.replaceAll("*", "example")}/escape`)).toBe(false);
      }
    }
  });
});

describe("the gcp connector and its place in policy compile", () => {
  test("the built-in gcp connector is a named federated connector with an extension", () => {
    const connector = gcpConnector();
    expect(connector.connectionModel).toBe("named");
    expect(connector.credential.source).toBe("federated");
    expect(connectorExtension("gcp")).toBe(googleCloudExtension);
    // A connector with no extension has none.
    expect(connectorExtension("entra_graph")).toBeUndefined();
  });

  test("an extension operation is a capability of its connector", () => {
    for (const operation of googleCloudExtension.operations) {
      expect(grantsCapability("gcp", operation.action)).toBe(true);
    }
    expect(grantsCapability("gcp", CLOUD_SQL_POSTGRES_CONNECT)).toBe(true);
    expect(grantsCapability("gcp", "monitoring.timeseries.write")).toBe(false);
    for (const operation of FORBIDDEN_GOOGLE_OPERATIONS) {
      expect(grantsCapability("gcp", operation)).toBe(false);
    }
  });

  test("a Google Cloud grant compiles federated entries with the Authorization header and the metadata service", () => {
    const policy = compile([grant("compute.instances.get")]);
    expect(policy.injects).toEqual([{
      hosts: ["compute.googleapis.com"],
      header_name: "Authorization",
      header_template: "Bearer {}",
      secret_ref: "",
      mint_source: FEDERATED_SOURCE,
      methods: ["GET"],
      path_globs: ["segment-path:/compute/v1/projects/*/zones/*/instances/*"],
      graphql_operation: "",
      graphql_field: "",
    }]);
    expect(policy.guest_services).toEqual(["gcp.gce_metadata"]);
    // The token endpoints are never session hosts.
    expect(JSON.stringify(policy)).not.toContain("sts.googleapis.com");
    expect(JSON.stringify(policy)).not.toContain("iamcredentials.googleapis.com");
  });

  test("a policy with no Google Cloud grant has no metadata service", () => {
    const acme = parseConnector(
      {
        provider: "acme",
        protocol: "http",
        hosts: ["api.acme.example"],
        credential: { source: "inject", injects: [{ header: "Authorization", secretRef: "acme.token" }] },
        operations: [{ grants: ["widgets:read"], match: { method: "GET", path: "/v1/widgets" } }],
      },
      "acme",
    );
    const policy = compileIntegrationPolicy(
      [{ connectionId: "acme-1", provider: "acme", operation: "widgets:read", resourceConstraints: [] }],
      buildRegistry([gcpConnector(), acme]),
    );
    expect(policy.injects).toHaveLength(1);
    expect(policy.guest_services).toEqual([]);
    expect(policy.tunnels).toEqual([]);
  });

  test("a Google Cloud grant without its connection row cannot compile", () => {
    const { connection: _row, ...withoutRow } = selection(grant("compute.instances.get"));
    expect(() => compileIntegrationPolicy([withoutRow], buildRegistry([gcpConnector()]))).toThrow(
      /needs its connection to compile/,
    );
  });

  test("a federated custom connector that shares a request with a Google Cloud entry is refused", () => {
    const custom = parseConnector(
      {
        provider: "compute_mirror",
        protocol: "http",
        hosts: ["compute.googleapis.com"],
        display: { name: "Compute mirror", category: "cloud" },
        credential: {
          source: "federated",
          federated: {
            exchange: "token_exchange",
            tokenUrl: "https://sts.example.com/v1/token",
            audience: "compute-mirror",
            scopes: [],
          },
          injects: [{ header: "Authorization", template: "Bearer {}" }],
        },
        operations: [{
          grants: ["instances:read"],
          match: { method: "GET", path: "/compute/v1/projects/prod/zones/a/instances/vm-1" },
        }],
      },
      "compute_mirror",
    );
    const registry = buildRegistry([gcpConnector(), custom]);
    const customGrant: IntegrationGrantSelection = {
      connectionId: "mirror-1",
      provider: "compute_mirror",
      operation: "instances:read",
      resourceConstraints: [],
      settings: {},
    };
    // Each compiles alone.
    expect(compileIntegrationPolicy([customGrant], registry).injects).toHaveLength(1);
    expect(compile([grant("compute.instances.get")], registry).injects).toHaveLength(1);

    expect(() =>
      compileIntegrationPolicy([selection(grant("compute.instances.get")), customGrant], registry),
    ).toThrow(/select different credentials for the same requests to compute\.googleapis\.com/);
  });

  test("a Google Cloud entry can share a request with an entry that injects a stored secret", () => {
    const stored = parseConnector(
      {
        provider: "compute_static",
        protocol: "http",
        hosts: ["compute.googleapis.com"],
        credential: { source: "inject", injects: [{ header: "X-Api-Key", secretRef: "compute.key" }] },
        operations: [{
          grants: ["instances:read"],
          match: { method: "GET", path: "/compute/v1/projects/prod/zones/a/instances/vm-1" },
        }],
      },
      "compute_static",
    );
    const policy = compileIntegrationPolicy(
      [
        selection(grant("compute.instances.get")),
        {
          connectionId: "static-1",
          provider: "compute_static",
          operation: "instances:read",
          resourceConstraints: [],
          settings: {},
        },
      ],
      buildRegistry([gcpConnector(), stored]),
    );
    expect(policy.injects).toHaveLength(2);
  });

  test("extensionGrants routes each extension only the grants of its own provider", () => {
    const other: ResolvedIntegrationGrant = {
      grant: { connectionId: "acme-1", operation: "widgets:read", resourceConstraints: [] },
      connection: { ...grant("x").connection, id: "acme-1", provider: "acme", config: {} },
    };
    const routed = extensionGrants([other, grant("logging.entries.list")]);
    expect(routed).toHaveLength(1);
    expect(routed[0]!.provider).toBe("gcp");
    expect(routed[0]!.extension).toBe(googleCloudExtension);
    expect(routed[0]!.grants.map((entry) => entry.operation)).toEqual(["logging.entries.list"]);
    // A provider with no extension has no shape check here.
    expect(() => validateExtensionGrants([other])).not.toThrow();
  });

  test("the extension names the guest surface of a Google Cloud session", () => {
    expect(googleCloudExtension.cli).toEqual({
      displayName: "Google Cloud",
      bins: ["gcloud", "engram-tunnel"],
      doc: expect.any(String),
    });
    expect(googleCloudExtension.guestEnv).toMatchObject({
      GCE_METADATA_HOST: "169.254.169.254",
      GCE_METADATA_ROOT: "169.254.169.254",
    });
    expect(googleCloudExtension.guestBundles).toEqual(["integrations-cli"]);
    expect(googleCloudExtension.guestServices).toEqual(["gcp.gce_metadata"]);
    // The audit record names the service account the credential acts as.
    expect(googleCloudExtension.auditIdentity(grant("x").connection.config)).toBe(SERVICE_ACCOUNT);
  });

  test("only the Cloud SQL operation authorizes the Cloud SQL credential purposes", () => {
    expect(googleCloudExtension.credentialPurposes).toEqual({
      cloud_sql_admin: [CLOUD_SQL_POSTGRES_CONNECT],
      cloud_sql_login: [CLOUD_SQL_POSTGRES_CONNECT],
    });
  });
});

describe("Google Cloud stored config", () => {
  const assertConfig = (over: Record<string, unknown>) =>
    assertGoogleCloudConfig({
      workloadIdentityProvider: PROVIDER,
      serviceAccountEmail: SERVICE_ACCOUNT,
      endpoints: ["compute.googleapis.com"],
      ...over,
    });

  test("applies Google's own rules to pool and provider ids", () => {
    const resource = (pool: string, provider: string) =>
      `//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/${pool}/providers/${provider}`;
    const withProvider = (workloadIdentityProvider: string) => assertConfig({ workloadIdentityProvider });

    expect(() => withProvider(resource("engrams", "engrams-dev"))).not.toThrow();

    // 4-32 characters, starting with a letter.
    for (const [pool, provider] of [
      ["dev", "engrams-dev"],
      ["engrams", "dev"],
      ["1engrams", "engrams-dev"],
      ["-engrams", "engrams-dev"],
      ["engrams", "e".repeat(33)],
    ] as const) {
      expect(() => withProvider(resource(pool, provider))).toThrow(/full Google provider resource/);
    }

    // Google reserves the `gcp-` prefix on both ids.
    expect(() => withProvider(resource("gcp-engrams", "engrams-dev"))).toThrow(/reserves/);
    expect(() => withProvider(resource("engrams", "gcp-dev"))).toThrow(/reserves/);
  });

  test("accepts only non-secret configuration", () => {
    expect(() => assertConfig({ private_key: "must-not-be-accepted" })).toThrow(/unsupported fields/);
    expect(assertConfig({
      endpoints: [],
      cloudSqlPostgresInstance: "customer:us-central1:prod",
    }).cloudSqlPostgresInstance).toBe("customer:us-central1:prod");
    expect(() => assertConfig({
      endpoints: [],
      cloudSqlPostgresInstance: "https://sqladmin.googleapis.com",
    })).toThrow(/project:region:instance/);
    expect(() => assertConfig({ serviceAccountEmail: "reader@gmail.com" })).toThrow(/service account email/);
  });

  test("endpoints are exact hostnames, lowercased, sorted and deduplicated", () => {
    expect(assertConfig({
      endpoints: ["Logging.googleapis.com", "compute.googleapis.com", "logging.googleapis.com"],
    }).endpoints).toEqual(["compute.googleapis.com", "logging.googleapis.com"]);
    for (const endpoint of ["*.googleapis.com", "compute.googleapis.com:443", "compute.googleapis.com/v1", "localhost"]) {
      expect(() => assertConfig({ endpoints: [endpoint] })).toThrow(/exact hostname/);
    }
  });

  test("refuses every credential exchange endpoint, mutual-TLS twins included", () => {
    const reject = (endpoint: string) =>
      expect(() => assertConfig({ endpoints: [endpoint] })).toThrow(/cannot be guest-accessible/);

    for (const host of deniedGoogleHosts) {
      reject(host);
      // Google serves each of these at a mutual-TLS twin too.
      reject(host.replace(".", ".mtls."));
      reject(host.toUpperCase());
    }
    // The proxy owns the table; this validator reads the same one.
    expect(deniedGoogleHosts).toContain("iamcredentials.googleapis.com");
    expect(deniedGoogleHosts).toContain("sts.googleapis.com");

    expect(() => assertConfig({})).not.toThrow();
  });

  test("settingsOf and configOf convert between the stored config and the connector settings", () => {
    const config: Record<string, unknown> = {
      ...assertConfig({
        endpoints: ["compute.googleapis.com", "cluster.example.com"],
        cloudSqlPostgresInstance: "customer:us-central1:prod",
      }),
    };
    const settings = googleCloudExtension.settingsOf(config);
    expect(settings).toEqual({
      workload_identity_provider: PROVIDER,
      service_account_email: SERVICE_ACCOUNT,
      endpoints: "cluster.example.com,compute.googleapis.com",
      cloud_sql_postgres_instance: "customer:us-central1:prod",
    });
    expect(googleCloudExtension.configOf(settings)).toEqual(config);
    expect(googleCloudExtension.settingsOf(googleCloudExtension.configOf(settings))).toEqual(settings);

    // With no Cloud SQL instance the setting is absent, not empty.
    const plain: Record<string, unknown> = { ...assertConfig({}) };
    expect(googleCloudExtension.settingsOf(plain)).toEqual({
      workload_identity_provider: PROVIDER,
      service_account_email: SERVICE_ACCOUNT,
      endpoints: "compute.googleapis.com",
    });
    expect(googleCloudExtension.configOf(googleCloudExtension.settingsOf(plain))).toEqual(plain);

    // A connection row gives these values to the connector.
    expect(connectionSettings({ provider: "gcp", config })).toEqual(settings);
  });

  test("configOf trims and normalizes the endpoint list", () => {
    expect(googleCloudExtension.configOf({
      workload_identity_provider: PROVIDER,
      service_account_email: SERVICE_ACCOUNT,
      endpoints: " Logging.googleapis.com , compute.googleapis.com,,",
    })).toEqual({
      workloadIdentityProvider: PROVIDER,
      serviceAccountEmail: SERVICE_ACCOUNT,
      endpoints: ["compute.googleapis.com", "logging.googleapis.com"],
    });
  });

  test("configOf rejects what assertGoogleCloudConfig rejects", () => {
    const base = {
      workload_identity_provider: PROVIDER,
      service_account_email: SERVICE_ACCOUNT,
      endpoints: "compute.googleapis.com",
    };
    const cases: Array<[Record<string, string>, Record<string, unknown>, RegExp]> = [
      [
        { workload_identity_provider: "projects/123/providers/x" },
        { workloadIdentityProvider: "projects/123/providers/x" },
        /full Google provider resource/,
      ],
      [
        { workload_identity_provider: PROVIDER.replace("workloadIdentityPools/engrams", "workloadIdentityPools/gcp-pool") },
        { workloadIdentityProvider: PROVIDER.replace("workloadIdentityPools/engrams", "workloadIdentityPools/gcp-pool") },
        /reserves/,
      ],
      [{ service_account_email: "reader@gmail.com" }, { serviceAccountEmail: "reader@gmail.com" }, /service account email/],
      [{ endpoints: "iamcredentials.googleapis.com" }, { endpoints: ["iamcredentials.googleapis.com"] }, /cannot be guest-accessible/],
      [{ endpoints: "sts.mtls.googleapis.com" }, { endpoints: ["sts.mtls.googleapis.com"] }, /cannot be guest-accessible/],
      [{ endpoints: "*.googleapis.com" }, { endpoints: ["*.googleapis.com"] }, /exact hostname/],
      [
        { cloud_sql_postgres_instance: "https://sqladmin.googleapis.com" },
        { cloudSqlPostgresInstance: "https://sqladmin.googleapis.com" },
        /project:region:instance/,
      ],
    ];
    for (const [settingsOver, configOver, message] of cases) {
      expect(() => assertConfig(configOver)).toThrow(message);
      expect(() => googleCloudExtension.configOf({ ...base, ...settingsOver })).toThrow(message);
    }
    // A missing required value is refused too.
    const { service_account_email: _dropped, ...withoutAccount } = base;
    expect(() => googleCloudExtension.configOf(withoutAccount)).toThrow(/service account email/);
  });
});

describe("Google Cloud setup document", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: "connection-1",
    config: {
      workloadIdentityProvider:
        "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/engrams/providers/engrams-oidc",
      serviceAccountEmail: "engram-reader@customer.iam.gserviceaccount.com",
      endpoints: [],
      ...over,
    },
  });

  test("trusts the given issuer for exactly this deployment and connection", () => {
    const setup = googleSetupDoc(row(), "https://tenant.example/api/v1/oidc", "tenant-1");
    expect(setup.audience).toBe(row().config.workloadIdentityProvider);
    expect(setup.gcloudScript.startsWith("#!/usr/bin/env bash\nset -euo pipefail\n")).toBe(true);
    for (const text of [setup.gcloudScript, setup.terraform]) {
      expect(text).toContain("https://tenant.example/api/v1/oidc");
      expect(text).toContain(
        "assertion.engrams_organization == 'tenant-1' && assertion.engrams_connection == 'connection-1'",
      );
      expect(text).toContain(
        "principalSet://iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/engrams/attribute.engrams_connection/connection-1",
      );
      expect(text).toContain("roles/iam.workloadIdentityUser");
    }
    // Terraform addresses come from the provider id, so two connections in one
    // project do not define the same resource.
    expect(setup.terraform).toContain('resource "google_iam_workload_identity_pool" "engrams_engrams_oidc"');
    // Without an instance there is no Cloud SQL part.
    expect(setup.gcloudScript).not.toContain("cloudsql");
    expect(setup.terraform).not.toContain("cloudsql");
  });

  test("Cloud SQL setup limits IAM roles to the configured instance", () => {
    const setup = googleSetupDoc(
      row({ cloudSqlPostgresInstance: "customer:us-central1:prod" }),
      "https://tenant.example/oidc",
      "tenant-1",
    );

    for (const role of ["roles/cloudsql.client", "roles/cloudsql.instanceUser"]) {
      expect(setup.gcloudScript).toContain(role);
      expect(setup.terraform).toContain(role);
    }
    expect(setup.gcloudScript).toContain(
      "resource.name == 'projects/customer/instances/prod'",
    );
    expect(setup.gcloudScript).toContain(
      "gcloud sql users create engram-reader@customer.iam",
    );
    expect(setup.terraform).toContain('type     = "CLOUD_IAM_SERVICE_ACCOUNT"');
  });

  test("the extension's setup document is the same script and Terraform", () => {
    const connection = row({ cloudSqlPostgresInstance: "customer:us-central1:prod" });
    const direct = googleSetupDoc(connection, "https://tenant.example/oidc", "tenant-1");
    expect(googleCloudExtension.setupDoc(connection, {
      issuer: "https://tenant.example/oidc",
      deploymentId: "tenant-1",
    })).toEqual({ script: direct.gcloudScript, terraform: direct.terraform });
  });
});
