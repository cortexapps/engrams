// Contract test for the task start screen (the /sessions landing): preselects
// the last-launched profile, renders the collapsible "this session can" receipt,
// and launching calls CreateTask with the selected profile + prompt.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRouterTransport } from "@connectrpc/connect";
import { renderWithProviders } from "../../test-utils";
import { StartScreen } from "./StartScreen";
import { TaskService } from "../../gen/engram/app/v1/task_pb";
import { ProfileService } from "../../gen/engram/app/v1/profile_pb";
import { IntegrationService } from "../../gen/engram/app/v1/integration_pb";
import { ImageService } from "../../gen/engram/app/v1/image_pb";
import { HarnessCatalogService } from "../../gen/engram/app/v1/harness_pb";

const BUGFIX = {
  id: "pf1",
  name: "Bug-fix agent",
  description: "Reproduce, fix, open a PR.",
  icon: "Bug",
  imageId: "img1",
  includeUserTokens: false,
  envVars: {},
  skills: [],
  integrationGrants: [
    { connectionId: "connection-github", operation: "pulls:write", resourceConstraints: [] },
  ],
  secrets: [],
};
const DOCS = {
  id: "pf2",
  name: "Docs agent",
  description: "Edit docs, fully sandboxed.",
  icon: "FileText",
  imageId: "img1",
  includeUserTokens: false,
  envVars: {},
  skills: [],
  integrationGrants: [],
  secrets: [],
};
// No connector powers, but raw network egress to an internal host: capCount 0
// yet reachable > 0 — the receipt must still disclose it.
const NETONLY = {
  id: "pf3",
  name: "Egress agent",
  description: "Reaches an internal host, no connectors.",
  icon: "Server",
  imageId: "img1",
  includeUserTokens: false,
  envVars: {},
  skills: [],
  integrationGrants: [],
  network: { default: "deny", allowHosts: ["internal.acme.test"], allowHostPatterns: [] },
  secrets: [],
};
// The legacy API connection is optional when a personal credential is missing.
const USERSCOPED = {
  id: "pf4",
  name: "Personal-creds agent",
  description: "Runs GitHub as you.",
  icon: "KeyRound",
  imageId: "img1",
  includeUserTokens: false,
  envVars: {},
  skills: [],
  integrationGrants: [
    {
      connectionId: "connection-github",
      operation: "pulls:write",
      resourceConstraints: [],
      credentialScope: "user",
    },
  ],
  secrets: [],
};
const personalAccounts = [
  {
    id: "connection-github",
    name: "GitHub",
    provider: "github",
    legacy: true,
    native: false,
    personal: true,
    connected: true,
  },
] satisfies import("@/components/composer/accounts").ProfileAccount[];
const CATALOG = [
  {
    provider: "github",
    defaultConnectionId: "connection-github",
    credentialSource: "mint",
    hosts: ["api.github.com"],
    display: {
      name: "GitHub",
      category: "Source control",
      blurb: "",
      icon: { mono: "GH", color: "#1f2328", logo: "" },
    },
    capabilities: [{ action: "pulls:write", access: "write", asset: "pull_request" }],
    userCredential: { oauth: false, token: true, tokenHint: "Create a fine-grained PAT." },
  },
];

function installTransport(opts: { harnessUserEnv?: boolean; harnessOAuth?: boolean } = {}) {
  const created: Array<{ type: string; profileId: string; prompt?: string }> = [];
  const transport = createRouterTransport((router) => {
    // The harness catalog is only wired when a test needs the user-env
    // block: a single "claude" harness declaring a user credential + setup hint.
    if (opts.harnessUserEnv || opts.harnessOAuth) {
      router.service(HarnessCatalogService, {
        listHarnesses: () => ({
          harnesses: [
            {
              name: "claude",
              builtIn: true,
              descriptor: {
                name: "claude",
                label: "Claude Code",
                auth: opts.harnessOAuth
                  ? { userOauth: { provider: "openai-codex", delivery: 1 } }
                  : {
                      userEnv: "CLAUDE_CODE_OAUTH_TOKEN",
                      userEnvHint: "Run `claude setup-token`.",
                    },
                // A model list gives the composer a control that renders ONLY
                // from this descriptor — the in-flight test below anchors on it
                // to prove the harness catalog resolved.
                models: [{ id: "opus", label: "Claude Opus 5", default: true }],
                effort: [],
              },
            },
          ],
        }),
        getHarness: () => ({ harness: undefined }),
        registerHarness: () => ({ harness: undefined }),
        deleteHarness: () => ({ deleted: false }),
      });
    }
    router.service(TaskService, {
      createTask: (req) => {
        created.push({ type: req.type, profileId: req.profileId, prompt: req.prompt });
        return {
          task: {
            id: "t1",
            type: "chat",
            title: "",
            status: "open",
            sessions: [{ sessionId: "s1" }],
          },
        };
      },
      listTasks: () => ({ tasks: [] }),
      getTask: () => ({ task: undefined }),
      deleteTask: () => ({}),
    });
    router.service(ProfileService, {
      listProfiles: () => ({ profiles: [BUGFIX, DOCS, NETONLY, USERSCOPED] }),
      getProfile: () => ({ profile: undefined }),
      createProfile: () => ({ profile: undefined }),
      updateProfile: () => ({ profile: undefined }),
      deleteProfile: () => ({}),
    });
    router.service(IntegrationService, {
      getIntegrationCatalog: () => ({ providers: CATALOG }),
      listConnectors: () => ({ connectors: [] }),
      upsertConnector: () => ({ connector: undefined }),
      deleteConnector: () => ({ deleted: true }),
      setMintCredential: () => ({ secretNames: [] }),
      uploadConnectorLogo: () => ({ logoUrl: "" }),
    });
    router.service(ImageService, {
      listEnabledImages: () => ({ images: [{ id: "img1", imageUri: "registry/api:warm-1" }] }),
      enableImage: () => ({ job: undefined }),
      disableImage: () => ({}),
      refreshImage: () => ({ job: undefined }),
      listEnableJobs: () => ({ jobs: [] }),
      getEnableJob: () => ({ job: undefined }),
      retryEnableJob: () => ({ job: undefined }),
      listRegistries: () => ({ registries: [] }),
      addRegistry: () => ({ id: "", host: "", authKind: "", authPrincipal: undefined }),
      deleteRegistry: () => ({}),
    });
  });
  return { transport, created };
}

describe("StartScreen", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
    localStorage.clear();
  });

  test("preselects the first profile and launches with the prompt", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json([
        { ...personalAccounts[0], personal: false, hosts: ["selected.example.test"] },
      ]),
    );
    const { transport, created } = installTransport();
    renderWithProviders(<StartScreen />, { transport });
    const user = userEvent.setup();

    // No stored preference → first profile is the default, shown in the switcher.
    expect(await screen.findByText("Bug-fix agent")).toBeTruthy();

    // The receipt summary is visible; expanding reveals the derived power + host.
    await user.click(screen.getByText(/this session can/i));
    expect(await screen.findByText(/write pulls/i)).toBeTruthy();
    expect(await screen.findByText("selected.example.test")).toBeTruthy();
    expect(screen.queryByText("api.github.com")).toBeNull();

    await user.type(screen.getByLabelText("Task"), "Fix the flaky test and open a PR.");
    await user.click(screen.getByTestId("launch-task"));

    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toEqual({
      type: "chat",
      profileId: "pf1",
      prompt: "Fix the flaky test and open a PR.",
    });
  });

  test("preselects the last-launched profile from storage", async () => {
    localStorage.setItem("engrams:lastProfileId", "pf2");
    const { transport } = installTransport();
    renderWithProviders(<StartScreen />, { transport });

    // The stored profile wins over the first-in-list default.
    expect(await screen.findByText("Docs agent")).toBeTruthy();
    // Docs grants no powers and no egress — every session is sandboxed, so
    // there's nothing to disclose and the reach receipt doesn't render.
    expect(screen.queryByText(/this session can reach/i)).toBeNull();
  });

  // A harness that declares a user credential blocks launch until the
  // user sets it — the create surface shows the requirement + setup hint instead
  // of silently launching an un-authed session.
  test("blocks launch and shows the setup hint when the harness user credential is unset", async () => {
    const origFetch = global.fetch;
    global.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/me/harness-env")) {
        return new Response(
          JSON.stringify({
            vars: [
              {
                envVar: "CLAUDE_CODE_OAUTH_TOKEN",
                harnesses: [{ name: "claude", label: "Claude Code" }],
                hint: "Run `claude setup-token`.",
                present: false,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }) as typeof fetch;
    try {
      const { transport, created } = installTransport({ harnessUserEnv: true });
      renderWithProviders(<StartScreen />, { transport });
      const user = userEvent.setup();

      expect(await screen.findByText("Bug-fix agent")).toBeTruthy();
      // The blocker names the missing env var and surfaces the descriptor's hint.
      expect(await screen.findByText(/sessions need it to launch/i)).toBeTruthy();
      expect(screen.getByText(/claude setup-token/i)).toBeTruthy();

      // Even with a prompt typed, launch stays disabled and creates nothing.
      await user.type(screen.getByLabelText("Task"), "Do the thing.");
      expect((screen.getByTestId("launch-task") as HTMLButtonElement).disabled).toBe(true);
      await user.click(screen.getByTestId("launch-task"));
      expect(created).toHaveLength(0);
    } finally {
      global.fetch = origFetch;
    }
  });

  // `/me/credentials` resolves after the first paint. An undefined list means
  // UNKNOWN, not "missing" — reading it as missing flashed the caution box and
  // disabled Launch on every load. The box waits for the answer, then pops in.
  test("holds the credential warning until /me/credentials resolves", async () => {
    let releaseCredentials: () => void = () => {};
    const credentialsInFlight = new Promise<void>((resolve) => {
      releaseCredentials = resolve;
    });
    const origFetch = global.fetch;
    global.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/me/credentials")) {
        await credentialsInFlight;
        return new Response(
          JSON.stringify({
            credentials: [
              {
                kind: "oauth",
                provider: "openai-codex",
                harnesses: [{ name: "codex", label: "Codex" }],
                connected: false,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).endsWith("/me/harness-env")) {
        return new Response(JSON.stringify({ vars: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }) as typeof fetch;
    try {
      const { transport } = installTransport({ harnessOAuth: true });
      renderWithProviders(<StartScreen />, { transport });
      const user = userEvent.setup();

      // Everything the box depends on EXCEPT the credential list has landed:
      // the model picker renders from the same descriptor that declares the
      // OAuth provider, so the catalog is in hand. This is exactly the window
      // the box used to flash in.
      expect(await screen.findByTestId("session-model-select")).toBeTruthy();
      expect(screen.queryByText(/OpenAI is not connected/i)).toBeNull();
      // Launch stays enabled too: nothing is known to be missing yet.
      await user.type(screen.getByLabelText("Task"), "Do the thing.");
      expect((screen.getByTestId("launch-task") as HTMLButtonElement).disabled).toBe(false);

      releaseCredentials();

      // Now the answer is in, and it says disconnected — the box pops in.
      expect(await screen.findByText(/OpenAI is not connected/i)).toBeTruthy();
      await waitFor(() =>
        expect((screen.getByTestId("launch-task") as HTMLButtonElement).disabled).toBe(true),
      );
    } finally {
      global.fetch = origFetch;
    }
  });

  test("blocks launch and links to Credentials when OpenAI OAuth is disconnected", async () => {
    const origFetch = global.fetch;
    global.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/me/credentials")) {
        return new Response(
          JSON.stringify({
            credentials: [
              {
                kind: "oauth",
                provider: "openai-codex",
                harnesses: [{ name: "codex", label: "Codex" }],
                connected: false,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).endsWith("/me/harness-env")) {
        return new Response(JSON.stringify({ vars: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }) as typeof fetch;
    try {
      const { transport, created } = installTransport({ harnessOAuth: true });
      renderWithProviders(<StartScreen />, { transport });
      const user = userEvent.setup();

      expect(await screen.findByText(/OpenAI is not connected/i)).toBeTruthy();
      expect(screen.getByRole("link", { name: /add credential/i }).getAttribute("href")).toBe(
        "/settings/credentials",
      );
      await user.type(screen.getByLabelText("Task"), "Do the thing.");
      expect((screen.getByTestId("launch-task") as HTMLButtonElement).disabled).toBe(true);
      expect(created).toHaveLength(0);
    } finally {
      global.fetch = origFetch;
    }
  });

  test("a disabled public connection blocks launch without prompting for a credential", async () => {
    localStorage.setItem("engrams:lastProfileId", "pf4");
    const original = global.fetch;
    global.fetch = async (url) => {
      if (String(url).endsWith("/mcp/preflight/pf4"))
        return Response.json([
          {
            ...personalAccounts[0],
            personal: false,
            legacy: false,
            native: false,
            connected: false,
            blocker: "disabled",
          },
        ]);
      if (String(url).endsWith("/me/credentials")) return Response.json({ credentials: [] });
      if (String(url).endsWith("/me/harness-env")) return Response.json({ vars: [] });
      throw new Error("Unexpected fetch " + String(url));
    };
    try {
      const { transport } = installTransport();
      renderWithProviders(<StartScreen />, { transport });
      await screen.findByRole("alert", { name: "" });
      expect(
        await screen.findByText(/Ask an administrator to enable this connection/),
      ).toBeTruthy();
      await userEvent.setup().type(screen.getByLabelText("Task"), "Check the project.");
      expect(screen.getByTestId("launch-task")).toHaveProperty("disabled", true);
      expect(screen.queryByRole("link", { name: /Set up .* MCP/ })).toBeNull();
    } finally {
      global.fetch = original;
    }
  });

  test("shows separate setup links for a missing harness token and personal MCP account", async () => {
    localStorage.setItem("engrams:lastProfileId", "pf4");
    const original = global.fetch;
    global.fetch = async (url) => {
      if (String(url).endsWith("/mcp/preflight/pf4"))
        return Response.json([
          { ...personalAccounts[0], legacy: false, native: true, connected: false },
        ]);
      if (String(url).endsWith("/me/credentials")) return Response.json({ credentials: [] });
      if (String(url).endsWith("/me/harness-env"))
        return Response.json({
          vars: [
            {
              envVar: "CLAUDE_CODE_OAUTH_TOKEN",
              present: false,
              harnesses: [{ name: "claude", label: "Claude Code" }],
            },
          ],
        });
      throw new Error("Unexpected fetch " + String(url));
    };
    try {
      const { transport } = installTransport({ harnessUserEnv: true });
      renderWithProviders(<StartScreen />, { transport });
      expect(
        (await screen.findByRole("link", { name: "Set up GitHub MCP in a new tab" })).getAttribute(
          "href",
        ),
      ).toBe("/settings/credentials#account-connection-github");
      expect(
        (await screen.findByRole("link", { name: "Add credential" })).getAttribute("href"),
      ).toBe("/settings/credentials");
    } finally {
      global.fetch = original;
    }
  });

  // ADR 0115 amendment: a missing personal credential WARNS (the integration
  // is disabled server-side for the session) but never blocks the launch.
  test("warns without blocking when a user-scoped integration credential is missing", async () => {
    localStorage.setItem("engrams:lastProfileId", "pf4");
    const origFetch = global.fetch;
    global.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/mcp/preflight/pf4")) return Response.json(personalAccounts);
      if (String(url).endsWith("/me/credentials")) {
        return new Response(JSON.stringify({ credentials: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url).endsWith("/me/harness-env")) {
        return new Response(JSON.stringify({ vars: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }) as typeof fetch;
    try {
      const { transport, created } = installTransport();
      renderWithProviders(<StartScreen />, { transport });
      const user = userEvent.setup();

      expect(await screen.findByText("Personal-creds agent")).toBeTruthy();
      expect(await screen.findByText(/GitHub is turned off for this session/i)).toBeTruthy();
      // The connector's PAT setup hint rides the banner.
      expect(screen.getByText(/fine-grained PAT/i)).toBeTruthy();
      expect(screen.getByRole("link", { name: /add credential/i }).getAttribute("href")).toBe(
        "/settings/credentials",
      );
      // The warning does NOT gate the launch: the session starts with the
      // integration disabled.
      await user.type(screen.getByLabelText("Task"), "Do the thing.");
      expect((screen.getByTestId("launch-task") as HTMLButtonElement).disabled).toBe(false);
      await user.click(screen.getByTestId("launch-task"));
      await waitFor(() => expect(created).toHaveLength(1));
      expect(created[0]!.profileId).toBe("pf4");
    } finally {
      global.fetch = origFetch;
    }
  });

  test("launches once the personal integration credential is connected", async () => {
    localStorage.setItem("engrams:lastProfileId", "pf4");
    const origFetch = global.fetch;
    global.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/mcp/preflight/pf4")) return Response.json(personalAccounts);
      if (String(url).endsWith("/me/credentials")) {
        return new Response(
          JSON.stringify({
            credentials: [
              {
                kind: "connector",
                provider: "github",
                display: { name: "GitHub" },
                modes: { oauth: false, token: true },
                connected: true,
                status: "connected",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).endsWith("/me/harness-env")) {
        return new Response(JSON.stringify({ vars: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }) as typeof fetch;
    try {
      const { transport, created } = installTransport();
      renderWithProviders(<StartScreen />, { transport });
      const user = userEvent.setup();

      expect(await screen.findByText("Personal-creds agent")).toBeTruthy();
      expect(screen.queryByText(/turned off for this session/i)).toBeNull();
      await user.type(screen.getByLabelText("Task"), "Do the thing.");
      await user.click(screen.getByTestId("launch-task"));
      await waitFor(() => expect(created).toHaveLength(1));
      expect(created[0]!.profileId).toBe("pf4");
    } finally {
      global.fetch = origFetch;
    }
  });

  test("discloses a network-only profile's egress (no connector powers)", async () => {
    localStorage.setItem("engrams:lastProfileId", "pf3");
    const { transport } = installTransport();
    renderWithProviders(<StartScreen />, { transport });
    const user = userEvent.setup();

    expect(await screen.findByText("Egress agent")).toBeTruthy();
    // capCount 0 but reachable > 0 → the receipt still discloses the host.
    await user.click(screen.getByText(/this session can reach/i));
    expect(await screen.findByText("internal.acme.test")).toBeTruthy();
  });
});
