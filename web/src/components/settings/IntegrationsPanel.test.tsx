import { CustomConnectorModal } from "../integrations/CustomConnectorModal";
// Contract tests for the integrations marketplace (redesign).
//
//   - the catalog renders Configured vs Available provider cards (Connect /
//     Manage affordances);
//   - the Connect sheet for a mint provider calls SetMintCredential
//     (provider + kind + field values) — the orchestrator seals the org secrets;
//   - the custom-connector modal sends UpsertConnector + PutSecret for the
//     write-only credential.
// A custom router transport captures the proto-shaped requests; no fetch mocks.

import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRouterTransport } from "@connectrpc/connect";
import { renderWithProviders } from "../../test-utils";
import { IntegrationsPanel } from "./IntegrationsPanel";
import {
  IntegrationService,
  type Connector,
  type IntegrationConnection,
} from "../../gen/engram/app/v1/integration_pb";
import {
  NAMED_CATALOG_ENTRY,
  NAMED_CONNECTOR_ROW,
  SERVICE_ACCOUNT,
  WIF_PROVIDER,
  namedConnection,
} from "../integrations/named-connector.fixture";
import { MintService } from "../../gen/engram/app/v1/mint_pb";
import { OrgSecretService } from "../../gen/engram/app/v1/org_secret_pb";
import { ProfileService } from "../../gen/engram/app/v1/profile_pb";

interface Caps {
  transport: ReturnType<typeof createRouterTransport>;
  puts: Array<{ name: string; value: string }>;
  upserts: string[];
  expected: string[];
  /** TestConnector requests: the provider + the draft settings it probed with. */
  tests: Array<{ provider: string; draftSettings: Record<string, string> }>;
  /** SetConnectorSettings writes. */
  settingsWrites: Array<{ provider: string; settings: Record<string, string> }>;
  mints: Array<{ provider: string; kind: string; values: Record<string, string> }>;
  connectionCreates: Array<{
    provider: string;
    alias: string;
    displayName: string;
    configJson: string;
  }>;
}

const CATALOG = [
  // The first-party connector: featured, reached on an administrator-chosen
  // host (US / EU / self-hosted), so it heads the Available section.
  {
    provider: "cortex",
    credentialSource: "inject",
    hosts: ["api.getcortexapp.com"],
    display: {
      name: "Cortex",
      category: "Engineering Operations",
      blurb: "Work with your Cortex catalog.",
      icon: { mono: "CX", color: "#7458DB", logo: "" },
      featured: true,
    },
    capabilities: [{ action: "catalog:read", access: "read", asset: "" }],
  },
  {
    provider: "github",
    credentialSource: "mint",
    hosts: ["api.github.com"],
    display: {
      name: "GitHub",
      category: "Source control",
      blurb: "Read code, open pull requests.",
      icon: { mono: "GH", color: "#1f2328", logo: "" },
    },
    capabilities: [
      { action: "contents:read", access: "read", asset: "" },
      { action: "pulls:write", access: "write", asset: "pull_request" },
    ],
  },
  {
    provider: "datadog",
    credentialSource: "inject",
    hosts: ["api.datadoghq.com"],
    display: {
      name: "Datadog",
      category: "Observability",
      blurb: "Query logs and metrics.",
      icon: { mono: "DD", color: "#632ca6", logo: "" },
    },
    capabilities: [{ action: "logs:read", access: "read", asset: "query_result" }],
  },
  // A named connector comes from the catalog like any other.
  NAMED_CATALOG_ENTRY,
];

// github + cortex available (need connecting), datadog connected.
const CONNECTORS: Connector[] = [
  {
    provider: "cortex",
    configJson: JSON.stringify({
      credential: {
        source: "inject",
        injects: [{ header: "Authorization", secretRef: "cortex.api_key", template: "Bearer {}" }],
      },
      settings: [
        {
          name: "api_host",
          label: "API host",
          kind: "host",
          options: [
            { value: "api.getcortexapp.com", label: "Cortex Cloud, US (api.getcortexapp.com)" },
            { value: "api.eu.cortex.io", label: "Cortex Cloud, EU (api.eu.cortex.io)" },
          ],
          custom: { label: "Self-hosted", hint: "A bare hostname." },
          default: "api.getcortexapp.com",
        },
      ],
    }),
    builtin: true,
    createdAt: "",
    updatedAt: "",
    status: "available",
    settings: {},
  },
  {
    provider: "github",
    configJson: JSON.stringify({ credential: { source: "mint", mint: { kind: "github_app" } } }),
    builtin: true,
    createdAt: "",
    updatedAt: "",
    status: "available",
  },
  {
    provider: "datadog",
    configJson: JSON.stringify({
      credential: {
        source: "inject",
        injects: [{ header: "DD-API-KEY", secretRef: "datadog-api-key", template: "{}" }],
      },
    }),
    builtin: true,
    createdAt: "",
    updatedAt: "",
    status: "connected",
  },
  // A named connector is also a ListConnectors row; it must not show twice.
  NAMED_CONNECTOR_ROW,
] as Connector[];

function installTransport(options: { connections?: IntegrationConnection[] } = {}): Caps {
  const puts: Caps["puts"] = [];
  const upserts: string[] = [];
  const expected: string[] = [];
  const tests: Caps["tests"] = [];
  const settingsWrites: Caps["settingsWrites"] = [];
  const mints: Caps["mints"] = [];
  const connectionCreates: Caps["connectionCreates"] = [];
  const transport = createRouterTransport((router) => {
    router.service(IntegrationService, {
      discoverMcpTools: () => ({
        tools: [
          { name: "list_items", description: "Browse items", readOnlyHint: true },
          { name: "remove_item", description: "Remove an item", readOnlyHint: false },
        ],
      }),
      listConnectors: () => ({ connectors: CONNECTORS }),
      getIntegrationCatalog: () => ({ providers: CATALOG }),
      upsertConnector: (req) => {
        upserts.push(req.configJson);
        expected.push(req.expectedConfigJson);
        return {
          connector: {
            provider: "x",
            configJson: req.configJson,
            builtin: false,
            createdAt: "",
            updatedAt: "",
            status: "available",
          },
        };
      },
      deleteConnector: () => ({ deleted: true }),
      setMintCredential: (req) => {
        mints.push({ provider: req.provider, kind: req.kind, values: { ...req.values } });
        return { secretNames: Object.keys(req.values).map((k) => `${req.kind}.${k}`) };
      },
      uploadConnectorLogo: () => ({ logoUrl: "" }),
      testConnector: (req) => {
        tests.push({ provider: req.provider, draftSettings: { ...req.draftSettings } });
        return {
          ok: true,
          message: "Reached api.github.com · HTTP 200 · credential accepted",
        };
      },
      setConnectorSettings: (req) => {
        settingsWrites.push({ provider: req.provider, settings: { ...req.settings } });
        return {
          connector: {
            provider: req.provider,
            configJson: "{}",
            builtin: true,
            createdAt: "",
            updatedAt: "",
            status: "available",
            settings: { ...req.settings },
          },
        };
      },
      listConnections: () => ({ connections: options.connections ?? [] }),
      createConnection: (req) => {
        connectionCreates.push({
          provider: req.provider,
          alias: req.alias,
          displayName: req.displayName,
          configJson: req.configJson,
        });
        return {
          connection: namedConnection({
            alias: req.alias,
            displayName: req.displayName,
            configJson: req.configJson,
          }),
        };
      },
      deleteConnection: () => ({ deleted: true }),
      testConnection: () => ({ ok: true, message: "the identity provider issued a credential" }),
      setConnectionEnabled: () => ({ connection: undefined }),
    });
    router.service(MintService, {
      listMintKinds: () => ({
        mintKinds: [
          {
            kind: "github_app",
            provider: "github",
            displayName: "GitHub App",
            fields: [
              { name: "app_id", label: "App ID", fieldKind: 1, required: true },
              { name: "private_key_pem", label: "Private key (PEM)", fieldKind: 2, required: true },
            ],
          },
        ],
      }),
    });
    router.service(OrgSecretService, {
      listSecrets: () => ({ secrets: [] }),
      putSecret: (req) => {
        puts.push({ name: req.name, value: req.value });
        return { secret: { name: req.name, keyId: "k", createdAt: "", updatedAt: "" } };
      },
      deleteSecret: () => ({ deleted: true }),
    });
    router.service(ProfileService, {
      listProfiles: () => ({ profiles: [] }),
      getProfile: () => ({ profile: undefined }),
      createProfile: () => ({ profile: undefined }),
      updateProfile: () => ({ profile: undefined }),
      deleteProfile: () => ({}),
    });
  });
  return {
    transport,
    puts,
    expected,
    upserts,
    tests,
    settingsWrites,
    mints,
    connectionCreates,
  };
}

describe("IntegrationsPanel (marketplace)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  test("renders Configured and Available provider cards", async () => {
    const { transport } = installTransport();
    renderWithProviders(<IntegrationsPanel />, { transport });

    await screen.findByText("GitHub");
    expect(screen.getByText("Datadog")).toBeTruthy();
    expect(screen.getByText("Configured")).toBeTruthy();
    expect(screen.getByText("Available")).toBeTruthy();
    const github = screen.getByRole("group", { name: "GitHub integration" });
    const datadog = screen.getByRole("group", { name: "Datadog integration" });
    const googleCloud = screen.getByRole("group", { name: "Google Cloud integration" });
    expect(within(github).getByRole("button", { name: /^connect$/i })).toBeTruthy();
    expect(within(datadog).getByRole("link", { name: /manage/i })).toBeTruthy();
    expect(within(googleCloud).getByRole("button", { name: /^connect$/i })).toBeTruthy();
    // The catalog entry and the ListConnectors row are one connector.
    expect(screen.getAllByRole("group", { name: "Google Cloud integration" })).toHaveLength(1);
  });

  test("a featured provider heads its section and carries the badge", async () => {
    const { transport } = installTransport();
    renderWithProviders(<IntegrationsPanel />, { transport });

    await screen.findByText("Cortex");
    // Connected (Datadog) renders first; Available opens with the featured card.
    const groups = screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"));
    expect(groups[0]).toBe("Datadog integration");
    expect(groups[1]).toBe("Cortex integration");
    const cortex = screen.getByRole("group", { name: "Cortex integration" });
    expect(within(cortex).getByText("Featured")).toBeTruthy();
    expect(
      within(screen.getByRole("group", { name: "GitHub integration" })).queryByText("Featured"),
    ).toBeNull();
  });

  test("Connect (inject + settings) probes and stores the chosen host", async () => {
    const { transport, tests, settingsWrites, puts } = installTransport();
    renderWithProviders(<IntegrationsPanel />, { transport });
    const user = userEvent.setup();

    const cortex = await screen.findByRole("group", { name: "Cortex integration" });
    await user.click(within(cortex).getByRole("button", { name: /^connect$/i }));
    // The default (US) is preselected; switch to the EU cloud.
    await user.click(await screen.findByLabelText(/Cortex Cloud, EU/));
    await user.type(screen.getByLabelText(/authorization/i), "ck_live_123");
    await user.click(screen.getByRole("button", { name: /continue/i }));
    // The test step names the host the probe will reach.
    expect(await screen.findByText("api.eu.cortex.io")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /test connection/i }));
    await screen.findByText(/connection verified/i);
    expect(tests).toEqual([
      { provider: "cortex", draftSettings: { api_host: "api.eu.cortex.io" } },
    ]);
    await user.click(screen.getByRole("button", { name: /continue/i }));
    await user.click(await screen.findByRole("button", { name: /add cortex/i }));

    await waitFor(() => expect(settingsWrites.length).toBe(1));
    expect(settingsWrites[0]).toEqual({
      provider: "cortex",
      settings: { api_host: "api.eu.cortex.io" },
    });
    expect(puts).toContainEqual({ name: "cortex.api_key", value: "ck_live_123" });
  });

  test("Connect (inject + settings) accepts a self-hosted host", async () => {
    const { transport, tests } = installTransport();
    renderWithProviders(<IntegrationsPanel />, { transport });
    const user = userEvent.setup();

    const cortex = await screen.findByRole("group", { name: "Cortex integration" });
    await user.click(within(cortex).getByRole("button", { name: /^connect$/i }));
    await user.click(await screen.findByLabelText(/self-hosted/i));
    // Until a host is typed, the credential alone cannot continue.
    await user.type(screen.getByLabelText(/authorization/i), "ck_live_123");
    expect((screen.getByRole("button", { name: /continue/i }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.type(screen.getByLabelText("API host: Self-hosted"), "cortex-api.example.com");
    await user.click(screen.getByRole("button", { name: /continue/i }));
    await user.click(await screen.findByRole("button", { name: /test connection/i }));
    await screen.findByText(/connection verified/i);
    expect(tests).toEqual([
      { provider: "cortex", draftSettings: { api_host: "cortex-api.example.com" } },
    ]);
  });

  test("Connect (mint) calls SetMintCredential with the kind + field values", async () => {
    const { transport, mints } = installTransport();
    renderWithProviders(<IntegrationsPanel />, { transport });
    const user = userEvent.setup();

    const github = await screen.findByRole("group", { name: "GitHub integration" });
    await user.click(within(github).getByRole("button", { name: /^connect$/i }));
    await user.type(await screen.findByLabelText(/app id/i), "1357924");
    await user.type(screen.getByLabelText(/private key/i), "-----BEGIN KEY-----");
    // Authenticate → Test → Review → Add.
    await user.click(screen.getByRole("button", { name: /continue/i }));
    await user.click(await screen.findByRole("button", { name: /test connection/i }));
    await screen.findByText(/connection verified/i);
    await user.click(screen.getByRole("button", { name: /continue/i }));
    await user.click(await screen.findByRole("button", { name: /add github/i }));

    await waitFor(() => expect(mints.length).toBe(1));
    expect(mints[0]).toEqual({
      provider: "github",
      kind: "github_app",
      values: { app_id: "1357924", private_key_pem: "-----BEGIN KEY-----" },
    });
  });

  test("Custom integration sends UpsertConnector + PutSecret for the credential", async () => {
    const { transport, puts, upserts } = installTransport();
    renderWithProviders(<IntegrationsPanel />, { transport });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: /custom integration/i }));
    await user.type(await screen.findByLabelText(/^provider$/i), "sentry");
    await user.type(screen.getByLabelText(/hosts/i), "sentry.io");
    await user.type(screen.getByLabelText(/org-secret name/i), "sentry-token");
    await user.type(screen.getByLabelText(/credential value/i), "sk-live-abc");
    await user.type(screen.getByLabelText("Power name"), "issues:read");
    await user.type(screen.getByLabelText("path"), "/api/0/projects/*/issues/");
    await user.click(screen.getByRole("button", { name: /add integration/i }));

    await waitFor(() => expect(upserts.length).toBe(1));
    const cfg = JSON.parse(upserts[0]!);
    expect(cfg.provider).toBe("sentry");
    expect(cfg.hosts).toEqual(["sentry.io"]);
    expect(cfg.credential.source).toBe("inject");
    expect(cfg.credential.injects[0].secretRef).toBe("sentry-token");
    expect(cfg.operations[0].grants).toEqual(["issues:read"]);
    expect(puts).toContainEqual({ name: "sentry-token", value: "sk-live-abc" });
  });

  test("creates a named connection from the integration's settings", async () => {
    const { transport, connectionCreates } = installTransport();
    renderWithProviders(<IntegrationsPanel />, { transport });
    const user = userEvent.setup();

    const googleCloud = await screen.findByRole("group", { name: "Google Cloud integration" });
    await user.click(within(googleCloud).getByRole("button", { name: /^connect$/i }));
    expect(screen.getByRole("heading", { name: "Connect Google Cloud" })).toBeTruthy();
    await user.type(screen.getByLabelText("Connection name"), "Production read only");
    // The alias follows the name.
    expect((screen.getByLabelText("Connection alias") as HTMLInputElement).value).toBe(
      "production-read-only",
    );
    const create = screen.getByRole("button", { name: /create and continue/i });
    await user.type(screen.getByLabelText("Workload identity provider"), WIF_PROVIDER);
    await user.type(screen.getByLabelText("Service account email"), SERVICE_ACCOUNT);
    expect((create as HTMLButtonElement).disabled).toBe(true);
    // A `hosts` setting takes hostnames separated by commas or spaces.
    await user.type(
      screen.getByLabelText("Endpoints"),
      "Logging.googleapis.com cloudtrace.googleapis.com",
    );
    await user.click(create);

    await waitFor(() => expect(connectionCreates).toHaveLength(1));
    const request = connectionCreates[0]!;
    expect(request).toMatchObject({
      provider: "gcp",
      alias: "production-read-only",
      displayName: "Production read only",
    });
    // The optional setting the administrator left empty is not sent.
    expect(JSON.parse(request.configJson)).toEqual({
      settings: {
        workload_identity_provider: WIF_PROVIDER,
        service_account_email: SERVICE_ACCOUNT,
        endpoints: "logging.googleapis.com,cloudtrace.googleapis.com",
      },
    });
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Connect Google Cloud" })).toBeNull(),
    );
  });

  test("a hosts setting with a value that is not a hostname blocks the create", async () => {
    const { transport } = installTransport();
    renderWithProviders(<IntegrationsPanel />, { transport });
    const user = userEvent.setup();

    const googleCloud = await screen.findByRole("group", { name: "Google Cloud integration" });
    await user.click(within(googleCloud).getByRole("button", { name: /^connect$/i }));
    await user.type(screen.getByLabelText("Connection name"), "Production");
    await user.type(screen.getByLabelText("Workload identity provider"), WIF_PROVIDER);
    await user.type(screen.getByLabelText("Service account email"), SERVICE_ACCOUNT);
    await user.type(screen.getByLabelText("Endpoints"), "https://logging.googleapis.com/v2");
    expect(screen.getByRole("alert").textContent).toMatch(/not an exact hostname/);
    expect(
      (screen.getByRole("button", { name: /create and continue/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("shows configured Google Cloud as a connected provider card", async () => {
    const { transport } = installTransport({ connections: [namedConnection()] });
    renderWithProviders(<IntegrationsPanel />, { transport });

    const googleCloud = await screen.findByRole("group", { name: "Google Cloud integration" });
    expect(within(googleCloud).getByText("connected", { exact: false })).toBeTruthy();
    expect(within(googleCloud).getByText("1 connection")).toBeTruthy();
    expect(screen.getAllByRole("group", { name: "Google Cloud integration" })).toHaveLength(1);
    expect(
      within(googleCloud)
        .getByRole("link", { name: /manage/i })
        .getAttribute("href"),
    ).toBe("/settings/integrations/gcp");
  });
});

test("remote MCP derives the host and saves only explicitly selected tools", async () => {
  const { transport, upserts, puts } = installTransport();
  renderWithProviders(<IntegrationsPanel />, { transport });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /custom integration/i }));
  await user.selectOptions(screen.getByLabelText(/Integration type/), "http");
  await user.type(screen.getByLabelText(/Server URL/), "https://tools.example.test/mcp?tenant=one");
  await user.type(screen.getByLabelText(/^provider$/i), "example");
  await user.selectOptions(screen.getByLabelText(/Authentication/), "none");
  await user.click(screen.getByRole("button", { name: "Discover tools" }));
  const read = await screen.findByRole("checkbox", { name: /list_items/ });
  expect(screen.getByText(/Select tools and add them/)).toBeTruthy();
  expect(screen.queryByText(/Add an MCP tool or discover tools/)).toBeNull();
  expect(read).toHaveProperty("checked", false);
  await user.click(read);
  await user.click(screen.getByRole("button", { name: "Discover tools" }));
  const refreshed = await screen.findByRole("checkbox", { name: /list_items/ });
  expect(refreshed).toHaveProperty("checked", false);
  await user.click(refreshed);
  await user.type(screen.getByLabelText("Search tools"), "remove");
  expect(screen.queryByRole("checkbox", { name: /list_items/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Add reviewed tools (1)" }));
  await user.click(screen.getByLabelText(/I reviewed/));
  await user.click(screen.getByRole("button", { name: "Add integration" }));
  await waitFor(() => expect(upserts).toHaveLength(1));
  const cfg = JSON.parse(upserts[0]!);
  expect(cfg.mcp).toEqual({
    transport: "http",
    host: "tools.example.test",
    endpoint: "/mcp?tenant=one",
  });
  expect(cfg.display.category).toBe("Other");
  expect(cfg.hosts).toEqual(["tools.example.test"]);
  expect(cfg.operations).toEqual([
    { grants: ["tools:read"], match: { mcpTool: "list_items", access: "read" } },
  ]);
  expect(puts).toEqual([]);
});

test("editing a saved MCP provider keeps its identity and checks the original revision", async () => {
  const { transport, upserts, expected, puts } = installTransport();
  const original = {
    provider: "docs",
    protocol: "http",
    hosts: ["docs.example.test"],
    display: { name: "Docs" },
    credential: { source: "none" },
    mcp: {
      transport: "http",
      host: "docs.example.test",
      endpoint: "/mcp",
      authorization: { issuer: "https://login.example.test", scopes: ["read"], clientId: "public" },
    },
    operations: [{ grants: ["docs:read"], match: { mcpTool: "list", access: "read" } }],
  };
  const initialJson = JSON.stringify(original);
  renderWithProviders(<CustomConnectorModal initialJson={initialJson} onClose={() => {}} />, {
    transport,
  });
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText(/Display name/), " team");
  await user.click(screen.getByLabelText(/I reviewed/));
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(upserts).toHaveLength(1));
  expect(expected).toEqual([initialJson]);
  expect(JSON.parse(upserts[0]!)).toMatchObject({ ...original, display: { name: "Docs team" } });
  expect(puts).toEqual([]);
});
