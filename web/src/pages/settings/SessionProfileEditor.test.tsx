import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ConnectorView } from "../../components/integrations/useConnectorViews";
import { SessionProfileEditor } from "./SessionProfileEditor";

const profileHolder = vi.hoisted(() => ({ value: undefined as undefined | { profile: unknown } }));
const paramsHolder = vi.hoisted(() => ({ value: {} as { id?: string } }));
const create = vi.hoisted(() => vi.fn().mockResolvedValue({ profile: { id: "new" } }));
const update = vi.hoisted(() => vi.fn().mockResolvedValue({ profile: { id: "p1" } }));
const discover = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    repos: [
      {
        path: "/workspace/engrams",
        remotes: [{ name: "origin", url: "git@github.com:cortexapps/engrams.git" }],
      },
    ],
  }),
);
vi.mock("../../hooks/useProfiles", () => ({
  useProfile: () => ({ data: profileHolder.value, isPending: false }),
  useCreateProfile: () => ({ mutateAsync: create, isPending: false }),
  useUpdateProfile: () => ({ mutateAsync: update, isPending: false }),
  useDiscoverProfileRepos: () => ({ mutateAsync: discover, isPending: false }),
}));
vi.mock("../../hooks/useEnabledImages", () => ({
  useEnabledImages: () => ({
    data: [{ id: "i1", image_uri: "registry/api:latest" }],
    isLoading: false,
  }),
}));
// The harness/model/effort dropdowns read the catalog; mock the hook so the
// editor needs no QueryClient/transport (ADR 0062/0063).
vi.mock("../../hooks/useHarnessCatalog", () => ({
  useHarnessCatalog: () => ({
    data: [
      {
        name: "claude",
        descriptor: {
          label: "Claude Code",
          routerProtocols: ["anthropic_messages"],
          egress: { allowHosts: ["statsig.anthropic.com"], allowHostPatterns: [] },
          nativeEgress: { allowHosts: ["api.anthropic.com"], allowHostPatterns: [] },
          models: [
            { id: "opus", label: "Claude Opus 4.8", default: true, env: {} },
            { id: "sonnet", label: "Claude Sonnet 4.6", default: false, env: {} },
          ],
          effort: [{ id: "high", label: "High", default: false, env: {} }],
        },
      },
    ],
  }),
}));
const modelRoutersHolder = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock("../../hooks/useModelRouters", () => ({
  useModelRouters: () => ({ data: { routers: modelRoutersHolder.value } }),
  useRouterModels: () => ({ data: { models: [] } }),
}));
const uploadSkill = vi.hoisted(() => vi.fn().mockResolvedValue({ skill: { name: "x" } }));
vi.mock("../../hooks/useSkills", () => ({
  useSkills: () => ({
    data: [
      { name: "browser", label: "Browser", description: "browser", builtin: true },
      { name: "my-linter", label: "my-linter", description: "lint", builtin: false },
    ],
  }),
  useUploadSkill: () => ({ mutateAsync: uploadSkill, isPending: false }),
}));
const orgSecretNamesHolder = vi.hoisted(() => ({ value: [] as string[] }));
vi.mock("../../hooks/useOrgSecrets", () => ({
  useOrgSecretNames: () => ({ data: orgSecretNamesHolder.value }),
}));
const connectionsHolder = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock("../../hooks/useIntegrations", () => ({
  useIntegrationConnections: () => ({ data: { connections: connectionsHolder.value } }),
}));
// The app-variable hints resolve against the deployment's preview domain
// (ADR 0118). Mocked like the hooks above so the editor still needs no
// QueryClient; the real hook degrades to undefined, which the editor tolerates.
vi.mock("../../hooks/usePreviewBaseDomain", () => ({
  usePreviewBaseDomain: () => "preview.example.com",
}));
// The editor derives its policy rail, its connected-connector cards AND — since
// the provider seam — the named-connection blocks from the joined catalog. Mock
// only the hook, keeping the real helpers, and serve the Google entry the
// catalog now returns instead of the entry the web used to synthesize.
const GOOGLE_CATALOG_VIEW = {
  provider: "gcp",
  defaultConnectionId: "",
  name: "Google Cloud",
  category: "cloud",
  blurb: "Call Google Cloud APIs with a short-lived, policy-bound credential.",
  icon: { mono: "GC", color: "#4285f4" },
  credentialSource: "federated" as const,
  hosts: ["compute.googleapis.com", "logging.googleapis.com"],
  capabilities: [
    {
      action: "compute.instances.get",
      access: "read" as const,
      label: "Describe Compute Engine instances",
      host: "compute.googleapis.com",
    },
    {
      action: "compute.instances.start",
      access: "write" as const,
      label: "Start Compute Engine instances",
      host: "compute.googleapis.com",
    },
    {
      action: "logging.entries.list",
      access: "read" as const,
      label: "Read Cloud Logging entries",
      host: "logging.googleapis.com",
    },
    {
      action: "api.call",
      access: "write" as const,
      label: "Call configured Google APIs",
      endpointRule: "google-api" as const,
    },
    {
      action: "gke.api.call",
      access: "write" as const,
      label: "Call the configured GKE API server",
      endpointRule: "non-google-api" as const,
    },
  ],
  status: "connected" as const,
  builtin: true,
  usedBy: 0,
  usedByProfiles: [],
  connectionModel: "named" as const,
  settingDescriptors: [
    {
      name: "service_account_email",
      label: "Service account email",
      kind: "string" as const,
      options: [],
      required: true,
    },
    { name: "endpoints", label: "Endpoints", kind: "hosts" as const, options: [], required: true },
  ],
};
const incidentIoConnected = vi.hoisted(() => ({ value: false }));
const INCIDENT_IO_CATALOG_VIEW: ConnectorView = {
  provider: "incident_io",
  defaultConnectionId: "incident-io-1",
  name: "incident.io",
  category: "Incident management",
  blurb: "Read and manage incidents.",
  icon: { mono: "IN", color: "#f25533" },
  credentialSource: "inject",
  hosts: ["api.incident.io"],
  capabilities: [
    { action: "incidents:read", access: "read" },
    { action: "metadata:read", access: "read" },
    { action: "incidents:create", access: "write" },
    { action: "incidents:write", access: "write" },
    { action: "escalations:respond", access: "write" },
    { action: "oncall:read", access: "read" },
    { action: "catalog:read", access: "read" },
    { action: "incident_history:read", access: "read" },
  ],
  status: "connected",
  builtin: true,
  usedBy: 0,
  usedByProfiles: [],
};
vi.mock("../../components/integrations/useConnectorViews", async (orig) => ({
  ...(await orig<object>()),
  useConnectorViews: () => ({
    views: incidentIoConnected.value
      ? [GOOGLE_CATALOG_VIEW, INCIDENT_IO_CATALOG_VIEW]
      : [GOOGLE_CATALOG_VIEW],
    isLoading: false,
    error: null,
  }),
}));
vi.mock("@tanstack/react-router", async (orig) => ({
  ...(await orig()),
  useNavigate: () => vi.fn(),
  useParams: () => paramsHolder.value,
  Link: ({
    children,
    to: _to,
    params: _params,
    ...rest
  }: Record<string, unknown> & { children: React.ReactNode }) => <a {...rest}>{children}</a>,
}));

beforeEach(() => {
  profileHolder.value = undefined;
  paramsHolder.value = {};
  connectionsHolder.value = [];
  incidentIoConnected.value = false;
  modelRoutersHolder.value = [];
  create.mockClear();
  update.mockClear();
  discover.mockClear();
  uploadSkill.mockClear();
});

const openAdvanced = () => fireEvent.click(screen.getByRole("button", { name: /advanced/i }));

describe("SessionProfileEditor (create)", () => {
  it("defaults to user availability and can save a programmatic-only profile", async () => {
    render(<SessionProfileEditor mode="create" />);
    const toggle = screen.getByRole("switch", { name: "Programmatic only" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.change(screen.getByLabelText(/profile name/i), {
      target: { value: "Automation worker" },
    });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: /create profile/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0].programmaticOnly).toBe(true);
  });

  it("requires a name, then calls createProfile with the default image", async () => {
    render(<SessionProfileEditor mode="create" />);
    fireEvent.change(screen.getByLabelText(/profile name/i), {
      target: { value: "Backend Agent" },
    });
    fireEvent.click(screen.getByRole("button", { name: /create profile/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0]).toMatchObject({ name: "Backend Agent", imageId: "i1" });
  });

  // ADR 0063: a profile ALWAYS names a concrete harness (no "inherit deployment
  // default") — a new profile defaults to the first registered harness, so the
  // create payload carries it (and the Model/Effort selectors have a descriptor).
  it("defaults a new profile to the first registered harness (never null)", async () => {
    render(<SessionProfileEditor mode="create" />);
    fireEvent.change(screen.getByLabelText(/profile name/i), {
      target: { value: "Harnessed" },
    });
    fireEvent.click(screen.getByRole("button", { name: /create profile/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0]).toMatchObject({ harness: "claude" });
  });

  // Regression: the collection editors have no registered input behind them, so
  // they must ride useController. With a bare watch/setValue pair, react-hook-form
  // kept ADDING a row (the array's length changed) but silently dropped an
  // in-place edit — picking an org secret left `ref` empty, all the way to the
  // wire. This drives the real path: add a row, pick a ref, save.
  it("carries an org secret picked in a secret row through to the payload", async () => {
    orgSecretNamesHolder.value = ["OPENROUTER_API_KEY", "DATADOG_API_KEY"];
    const user = userEvent.setup();
    render(<SessionProfileEditor mode="create" />);
    fireEvent.change(screen.getByLabelText(/profile name/i), { target: { value: "Gateway" } });

    await user.click(screen.getByRole("button", { name: /advanced/i }));
    await user.click(screen.getByRole("button", { name: /add secret/i }));

    await user.click(screen.getByRole("combobox", { name: "" }));
    await user.click(await screen.findByText("OPENROUTER_API_KEY"));
    fireEvent.change(screen.getByLabelText(/env var name/i), {
      target: { value: "ANTHROPIC_AUTH_TOKEN" },
    });

    fireEvent.click(screen.getByRole("button", { name: /create profile/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0].secrets).toMatchObject([
      { ref: "OPENROUTER_API_KEY", envVar: "ANTHROPIC_AUTH_TOKEN", mode: "broker" },
    ]);
  });

  it("includes the deny-default network + extra allowed hosts in the payload (ADR 0057)", async () => {
    render(<SessionProfileEditor mode="create" />);
    fireEvent.change(screen.getByLabelText(/profile name/i), { target: { value: "Net Agent" } });
    fireEvent.click(screen.getByRole("button", { name: /add extra hosts/i }));
    fireEvent.change(screen.getByLabelText(/allowed hosts/i), {
      target: { value: "sentry.io\napi.github.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /create profile/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0].network).toMatchObject({
      default: "deny",
      allowHosts: ["sentry.io", "api.github.com"],
    });
  });

  it("shows always-needed egress plus only the selected model route", async () => {
    modelRoutersHolder.value = [
      {
        id: "openrouter",
        label: "OpenRouter",
        protocols: ["anthropic_messages"],
        egressHosts: ["openrouter.ai"],
        // The Route picker lists only CONNECTED routers (the key is
        // saved) — an unconfigured router is invisible product-wide.
        credentialConfigured: true,
      },
    ];
    const user = userEvent.setup();
    render(<SessionProfileEditor mode="create" />);

    expect(screen.getByText("statsig.anthropic.com")).toBeTruthy();
    expect(screen.getByText("api.anthropic.com")).toBeTruthy();
    await user.click(screen.getByLabelText("Route"));
    await user.click(await screen.findByRole("option", { name: "OpenRouter" }));

    expect(await screen.findByText("openrouter.ai")).toBeTruthy();
    expect(screen.getByText("statsig.anthropic.com")).toBeTruthy();
    expect(screen.queryByText("api.anthropic.com")).toBeNull();
  });

  it("toggling a skill includes it in the payload (ADR 0055)", async () => {
    render(<SessionProfileEditor mode="create" />);
    fireEvent.change(screen.getByLabelText(/profile name/i), {
      target: { value: "Browser Agent" },
    });
    openAdvanced();
    fireEvent.click(screen.getByTestId("skill-browser"));
    fireEvent.click(screen.getByRole("button", { name: /create profile/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0].skills).toEqual(["browser"]);
  });

  it("adding an app includes apps in the create payload (ADR 0118)", async () => {
    render(<SessionProfileEditor mode="create" />);
    fireEvent.change(screen.getByLabelText(/profile name/i), {
      target: { value: "Dev Server Agent" },
    });
    openAdvanced();
    fireEvent.change(screen.getByTestId("app-name-input"), { target: { value: "web" } });
    fireEvent.change(screen.getByTestId("port-add-input"), { target: { value: "3000" } });
    fireEvent.click(screen.getByTestId("port-add-btn"));
    expect(screen.getByTestId("port-chip-3000")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /create profile/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0].apps).toEqual([{ name: "web", port: 3000 }]);
  });

  it("offers a declared app's variables as insert chips, and inserts one (ADR 0118)", async () => {
    render(<SessionProfileEditor mode="create" />);
    openAdvanced();
    // No apps yet → nothing to advertise.
    expect(screen.queryByTestId("env-app-vars")).toBeNull();

    fireEvent.change(screen.getByTestId("app-name-input"), { target: { value: "web" } });
    fireEvent.change(screen.getByTestId("port-add-input"), { target: { value: "5173" } });
    fireEvent.click(screen.getByTestId("port-add-btn"));

    const chip = screen.getByTestId("env-var-chip-WEB_INGRESS_URL");
    expect(screen.getByTestId("env-var-chip-WEB_INGRESS_HOST")).toBeTruthy();

    // With no value focused the chip starts a row rather than doing nothing.
    fireEvent.click(chip);
    const value = screen.getByLabelText("Variable value") as HTMLInputElement;
    expect(value.value).toBe("${WEB_INGRESS_URL}");
    // ...and the admin can see what it will become.
    expect(screen.getByTestId("env-resolved-preview").textContent).toContain(
      "https://web-<session>.preview.example.com",
    );
  });

  it("flags an ingress reference that names no app (ADR 0118)", async () => {
    render(<SessionProfileEditor mode="create" />);
    openAdvanced();
    fireEvent.change(screen.getByTestId("app-name-input"), { target: { value: "web" } });
    fireEvent.change(screen.getByTestId("port-add-input"), { target: { value: "5173" } });
    fireEvent.click(screen.getByTestId("port-add-btn"));

    fireEvent.click(screen.getByTestId("env-var-chip-WEB_INGRESS_URL"));
    const value = screen.getByLabelText("Variable value") as HTMLInputElement;
    fireEvent.change(value, { target: { value: "${API_INGRESS_URL}" } });

    expect(screen.getByTestId("env-dangling").textContent).toContain("${API_INGRESS_URL}");
    // A declared app's reference is never flagged.
    fireEvent.change(value, { target: { value: "${WEB_INGRESS_URL}" } });
    expect(screen.queryByTestId("env-dangling")).toBeNull();
  });

  it("rejects a name that cannot be a DNS label (ADR 0118)", () => {
    render(<SessionProfileEditor mode="create" />);
    openAdvanced();
    fireEvent.change(screen.getByTestId("app-name-input"), { target: { value: "bad name" } });
    fireEvent.change(screen.getByTestId("port-add-input"), { target: { value: "3000" } });
    fireEvent.click(screen.getByTestId("port-add-btn"));
    expect(screen.getByTestId("port-add-error")).toBeTruthy();
    expect(screen.queryByTestId("port-chip-3000")).toBeNull();
  });

  it("rejects an out-of-range port without adding a chip (ADR 0118)", () => {
    render(<SessionProfileEditor mode="create" />);
    openAdvanced();
    fireEvent.change(screen.getByTestId("app-name-input"), { target: { value: "web" } });
    fireEvent.change(screen.getByTestId("port-add-input"), { target: { value: "0" } });
    fireEvent.click(screen.getByTestId("port-add-btn"));
    expect(screen.getByTestId("port-add-error")).toBeTruthy();
    expect(screen.queryByTestId("port-chip-0")).toBeNull();
  });

  it("renders an uploaded catalog skill as a selectable toggle (ADR 0055 P2)", () => {
    render(<SessionProfileEditor mode="create" />);
    openAdvanced();
    expect(screen.getByTestId("skill-my-linter")).toBeTruthy();
  });

  it("uploads a SKILL.md via the inline control (ADR 0055 P2)", async () => {
    render(<SessionProfileEditor mode="create" />);
    openAdvanced();
    fireEvent.change(screen.getByTestId("skill-upload-name"), { target: { value: "my-skill" } });
    const file = new File(["# Hi\n"], "SKILL.md", { type: "text/markdown" });
    fireEvent.change(screen.getByTestId("skill-upload-file"), { target: { files: [file] } });
    fireEvent.click(screen.getByTestId("skill-upload-submit"));
    await waitFor(() => expect(uploadSkill).toHaveBeenCalled());
    expect(uploadSkill.mock.calls[0][0]).toMatchObject({ name: "my-skill" });
  });

  it("opens the skill file chooser from the primary upload action", () => {
    render(<SessionProfileEditor mode="create" />);
    openAdvanced();
    const fileInput = screen.getByTestId("skill-upload-file") as HTMLInputElement;
    const openFileChooser = vi.spyOn(fileInput, "click");

    expect(screen.getByText(/archive with skill\.md at its root/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /choose skill file/i }));

    expect(openFileChooser).toHaveBeenCalledOnce();
    expect(uploadSkill).not.toHaveBeenCalled();
  });
});

describe("SessionProfileEditor (incident.io grants)", () => {
  const grant = (operation: string) => ({
    connectionId: "incident-io-1",
    operation,
    resourceConstraints: [],
  });

  function newProfile() {
    incidentIoConnected.value = true;
    render(<SessionProfileEditor mode="create" />);
    fireEvent.change(screen.getByLabelText(/profile name/i), {
      target: { value: "Incident responder" },
    });
  }

  it.each([
    ["incidents:read", /read incidents$/i],
    ["metadata:read", /severities and statuses/i],
    ["incidents:create", /create incidents, including invite-only incidents/i],
    ["incidents:write", /edit incidents, post updates, and resolve incidents/i],
    ["escalations:respond", /acknowledge or snooze escalations/i],
    ["oncall:read", /on-call schedules, escalations, escalation paths, and users/i],
    ["catalog:read", /catalog types and entries/i],
    ["incident_history:read", /alerts, timelines, updates, follow-ups, and postmortems/i],
  ] as const)("grants only %s and opens the host on selection", async (operation, label) => {
    newProfile();
    expect(screen.queryByText("api.incident.io")).toBeNull();
    expect(screen.queryByText("incident.io credential")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: label, pressed: false }));
    expect(screen.getAllByText("api.incident.io").length).toBeGreaterThan(0);
    expect(screen.getByText("incident.io credential")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /create profile/i }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0][0].integrationGrants).toEqual([grant(operation)]);
  });

  it("clears an existing profile's incident.io grants without changing other connections", async () => {
    incidentIoConnected.value = true;
    paramsHolder.value = { id: "p1" };
    const other = {
      connectionId: "connection-github",
      operation: "issues:read",
      resourceConstraints: ["org/repo"],
      credentialScope: "user",
    };
    profileHolder.value = {
      profile: {
        id: "p1",
        name: "Incident responder",
        description: "",
        icon: "Bot",
        imageId: "i1",
        harness: "claude",
        programmaticOnly: false,
        includeUserTokens: false,
        envVars: {},
        integrationGrants: [other, grant("incidents:read"), grant("incidents:write")],
      },
    };
    render(<SessionProfileEditor mode="edit" />);
    await screen.findByRole("button", { name: /resolve incidents/i, pressed: true });
    expect(
      screen.getByRole("button", { name: /severities and statuses/i, pressed: false }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0][0].integrationGrants).toEqual([other]);
  });

  it("adds all reads together and allows a new selection after clearing every power", async () => {
    newProfile();
    fireEvent.click(screen.getByRole("button", { name: /resolve incidents/i }));
    fireEvent.click(screen.getByRole("button", { name: "All reads" }));
    expect(screen.getByText("6 on")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByText("api.incident.io")).toBeNull();
    expect(screen.queryByText("incident.io credential")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /severities and statuses/i }));
    fireEvent.click(screen.getByRole("button", { name: /read incidents$/i }));
    fireEvent.click(
      screen.getByRole("button", { name: /severities and statuses/i, pressed: true }),
    );
    fireEvent.click(screen.getByRole("button", { name: /create profile/i }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0][0].integrationGrants).toEqual([grant("incidents:read")]);
  });
});

// A named connector gets one block per connection; each grants the operations
// that the connection's hosts enable.
describe("SessionProfileEditor (named connections)", () => {
  const googleConnection = (overrides: Record<string, unknown> = {}) => ({
    id: "gcp-1",
    alias: "prod-observer",
    provider: "gcp",
    displayName: "Prod observer",
    enabled: true,
    testedAt: "2026-08-01T00:00:00Z",
    createdAt: "",
    updatedAt: "",
    configJson: JSON.stringify({
      settings: {
        service_account_email: "observer@customer.iam.gserviceaccount.com",
        endpoints: "logging.googleapis.com",
      },
    }),
    ...overrides,
  });

  /** The PowerSelector row that carries an operation's curated label. */
  const operationRow = (label: string) => {
    const row = screen.getByText(label).closest("div");
    if (!row) throw new Error(`no row for ${label}`);
    return within(row);
  };

  it("offers only the operations the connection's endpoints enable (web-M4)", () => {
    connectionsHolder.value = [googleConnection()];
    render(<SessionProfileEditor mode="create" />);
    expect(screen.getByText("Prod observer")).toBeTruthy();
    // logging.googleapis.com enables the Logging read + the generic Google
    // API call; it does not enable Compute or a GKE control-plane call.
    expect(screen.getByText("Read Cloud Logging entries")).toBeTruthy();
    expect(screen.getByText("Call configured Google APIs")).toBeTruthy();
    expect(screen.queryByText("Describe Compute Engine instances")).toBeNull();
    expect(screen.queryByText("Call the configured GKE API server")).toBeNull();
  });

  it("carries a toggled grant into the create payload", async () => {
    connectionsHolder.value = [googleConnection()];
    render(<SessionProfileEditor mode="create" />);
    fireEvent.change(screen.getByLabelText(/profile name/i), {
      target: { value: "Observer" },
    });
    fireEvent.click(
      operationRow("Read Cloud Logging entries").getByRole("button", { name: /grant read/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: /create profile/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0].integrationGrants).toEqual([
      { connectionId: "gcp-1", operation: "logging.entries.list", resourceConstraints: [] },
    ]);
  });

  // web-H1: a disabled connection must stay visible with working toggles.
  // Editing endpoints auto-disables the connection, and a hidden grant
  // blocked every unrelated save of the profile with no way to remove it.
  it("renders a disabled connection with a badge and lets the grant be removed", async () => {
    connectionsHolder.value = [googleConnection({ enabled: false })];
    paramsHolder.value = { id: "p1" };
    profileHolder.value = {
      profile: {
        id: "p1",
        name: "Backend Agent",
        description: "",
        icon: "Bot",
        imageId: "i1",
        harness: "claude",
        model: "opus",
        effort: "high",
        programmaticOnly: false,
        includeUserTokens: false,
        envVars: {},
        integrationGrants: [
          { connectionId: "gcp-1", operation: "logging.entries.list", resourceConstraints: [] },
        ],
        skills: [],
        network: { default: "deny", allowHosts: [], allowHostPatterns: [] },
        secrets: [],
        apps: [],
      },
    };
    render(<SessionProfileEditor mode="edit" />);
    await screen.findByDisplayValue("Backend Agent");
    expect(screen.getByText("Disabled")).toBeTruthy();
    const pill = operationRow("Read Cloud Logging entries").getByRole("button", {
      name: /granted read/i,
    });
    expect(pill.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0][0].integrationGrants).toEqual([]);
  });

  // web-M4 companion: a grant whose endpoint was removed from the connection
  // must stay visible (flagged) so it can be revoked.
  it("keeps an orphaned grant visible and removable after an endpoint edit", async () => {
    connectionsHolder.value = [googleConnection()];
    paramsHolder.value = { id: "p1" };
    profileHolder.value = {
      profile: {
        id: "p1",
        name: "Backend Agent",
        description: "",
        icon: "Bot",
        imageId: "i1",
        harness: "claude",
        model: "opus",
        effort: "high",
        programmaticOnly: false,
        includeUserTokens: false,
        envVars: {},
        integrationGrants: [
          { connectionId: "gcp-1", operation: "compute.instances.get", resourceConstraints: [] },
        ],
        skills: [],
        network: { default: "deny", allowHosts: [], allowHostPatterns: [] },
        secrets: [],
        apps: [],
      },
    };
    render(<SessionProfileEditor mode="edit" />);
    await screen.findByDisplayValue("Backend Agent");
    expect(screen.getByText(/not reachable with this connection's hosts/i)).toBeTruthy();
    const pill = operationRow("Describe Compute Engine instances").getByRole("button", {
      name: /granted read/i,
    });
    expect(pill.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0][0].integrationGrants).toEqual([]);
  });
});

describe("SessionProfileEditor (edit)", () => {
  it("loads the programmatic restriction and can make the profile available again", async () => {
    paramsHolder.value = { id: "p1" };
    profileHolder.value = {
      profile: {
        id: "p1",
        name: "Automation worker",
        description: "",
        icon: "Bot",
        imageId: "i1",
        harness: "claude",
        model: null,
        effort: null,
        programmaticOnly: true,
        includeUserTokens: false,
        envVars: {},
        integrationGrants: [],
        skills: [],
        network: { default: "deny", allowHosts: [], allowHostPatterns: [] },
        secrets: [],
        apps: [],
      },
    };
    render(<SessionProfileEditor mode="edit" />);
    const toggle = await screen.findByRole("switch", { name: "Programmatic only" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][0].programmaticOnly).toBe(false);
  });

  it("round-trips every existing profile field on an unchanged save", async () => {
    paramsHolder.value = { id: "p1" };
    profileHolder.value = {
      profile: {
        id: "p1",
        name: "Backend Agent",
        description: "Node API",
        icon: "Server",
        imageId: "i1",
        harness: "claude",
        model: "opus",
        effort: "high",
        programmaticOnly: true,
        includeUserTokens: true,
        envVars: { ANTHROPIC_MODEL: "claude-x" },
        integrationGrants: [
          {
            connectionId: "connection-github",
            operation: "issues:read",
            resourceConstraints: [],
          },
        ],
        skills: ["browser"],
        network: {
          default: "allow",
          allowHosts: ["db.internal"],
          allowHostPatterns: ["*.githubusercontent.com"],
        },
        secrets: [
          {
            ref: "db-password",
            envVar: "DB_PASSWORD",
            mode: "broker",
            allowHosts: ["db.internal"],
            allowHostPatterns: ["*.db.internal"],
          },
        ],
        apps: [
          { name: "web", port: 3000 },
          { name: "api", port: 8080 },
        ],
      },
    };
    render(<SessionProfileEditor mode="edit" />);
    const nameInput = await screen.findByLabelText(/profile name/i);
    await waitFor(() => expect((nameInput as HTMLInputElement).value).toBe("Backend Agent"));
    await waitFor(() => {
      expect(screen.getByTestId("harness-select").textContent).toContain("Claude Code");
      expect(screen.getByTestId("model-select").textContent).toContain("Claude Opus 4.8");
      expect(screen.getByTestId("effort-select").textContent).toContain("High");
    });
    expect(screen.getByTestId("icon-picker").textContent).toContain("Server");
    expect(screen.getByTestId("image-select").textContent).toContain("registry/api:latest");
    expect((screen.getByLabelText(/allowed hosts/i) as HTMLTextAreaElement).value).toBe(
      "db.internal",
    );
    expect((screen.getByLabelText(/host patterns/i) as HTMLTextAreaElement).value).toBe(
      "*.githubusercontent.com",
    );
    // env vars live under Advanced; opening it reveals the hydrated KEY input.
    fireEvent.click(screen.getByRole("button", { name: /advanced/i }));
    expect((screen.getByDisplayValue("ANTHROPIC_MODEL") as HTMLInputElement).value).toBe(
      "ANTHROPIC_MODEL",
    );
    expect(screen.getByTestId("skill-browser").getAttribute("data-state")).toBe("checked");
    expect(screen.getByTestId("port-chip-3000")).toBeTruthy();
    expect(screen.getByTestId("port-chip-8080")).toBeTruthy();
    expect(screen.getByText("db-password")).toBeTruthy();
    expect(screen.getByDisplayValue("DB_PASSWORD")).toBeTruthy();
    expect(
      screen
        .getByLabelText(/include the launching user's other saved tokens/i)
        .getAttribute("data-state"),
    ).toBe("checked");
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0][0]).toMatchObject({
      id: "p1",
      name: "Backend Agent",
      description: "Node API",
      icon: "Server",
      imageId: "i1",
      harness: "claude",
      model: "opus",
      effort: "high",
      includeUserTokens: true,
      envVars: { ANTHROPIC_MODEL: "claude-x" },
      integrationGrants: [
        {
          connectionId: "connection-github",
          operation: "issues:read",
          resourceConstraints: [],
        },
      ],
      skills: ["browser"],
      network: {
        default: "allow",
        allowHosts: ["db.internal"],
        allowHostPatterns: ["*.githubusercontent.com"],
      },
      secrets: [
        {
          ref: "db-password",
          envVar: "DB_PASSWORD",
          mode: "broker",
          allowHosts: ["db.internal"],
          allowHostPatterns: ["*.db.internal"],
        },
      ],
      apps: [
        { name: "web", port: 3000 },
        { name: "api", port: 8080 },
      ],
    });
  });

  it("autodiscovers repos and saves an added candidate", async () => {
    paramsHolder.value = { id: "p1" };
    profileHolder.value = {
      profile: {
        id: "p1",
        name: "Repo Agent",
        description: "",
        icon: "Bot",
        imageId: "i1",
        harness: "claude",
        model: null,
        effort: null,
        programmaticOnly: false,
        includeUserTokens: false,
        envVars: {},
        integrationGrants: [],
        skills: [],
        network: { default: "deny", allowHosts: [], allowHostPatterns: [] },
        secrets: [],
        repos: [],
        apps: [],
      },
    };
    render(<SessionProfileEditor mode="edit" />);
    await screen.findByDisplayValue("Repo Agent");

    fireEvent.click(screen.getByTestId("repo-autodiscover"));
    await screen.findByTestId("repo-candidates");
    expect(discover).toHaveBeenCalledWith({ profileId: "p1" });
    // The origin remote is preselected as the candidate's remote URL.
    fireEvent.click(screen.getByRole("button", { name: /^add$/i }));

    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0][0].repos).toEqual([
      { path: "/workspace/engrams", remoteUrl: "git@github.com:cortexapps/engrams.git" },
    ]);
  });

  it("normalizes legacy blank model and effort values on save", async () => {
    paramsHolder.value = { id: "legacy" };
    profileHolder.value = {
      profile: {
        id: "legacy",
        name: "Legacy",
        description: "",
        icon: "Bot",
        imageId: "i1",
        harness: "claude",
        model: "",
        effort: "",
        programmaticOnly: false,
        includeUserTokens: false,
        envVars: {},
        integrationGrants: [],
        skills: [],
        network: { default: "deny", allowHosts: [], allowHostPatterns: [] },
        secrets: [],
        apps: [],
      },
    };
    render(<SessionProfileEditor mode="edit" />);
    await screen.findByDisplayValue("Legacy");
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0][0]).toMatchObject({ id: "legacy", harness: "claude" });
    expect(update.mock.calls[0][0].model).toBeUndefined();
    expect(update.mock.calls[0][0].effort).toBeUndefined();
  });
});
