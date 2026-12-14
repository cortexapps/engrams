import { describe, expect, it } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { renderWithProviders } from "@/test-utils";
import { GetMcpSetupResponseSchema, IntegrationService } from "@/gen/engram/app/v1/integration_pb";
import { McpConnections } from "./McpConnections";
import { MCP_CALLBACK_PATH, saveMcpFlow } from "@/mcp-callback-bootstrap";

describe("external MCP connections", () => {
  it("offers only approved endpoints and creates disabled metadata", async () => {
    const requests: unknown[] = [];
    const transport = createRouterTransport((router) =>
      router.service(IntegrationService, {
        listConnections: () => ({ connections: [] }),
        createConnection: (req) => {
          requests.push(req);
          return {};
        },
      }),
    );
    renderWithProviders(
      <McpConnections
        setup={create(GetMcpSetupResponseSchema, {
          enabled: true,
          destinations: [{ zoneId: "public", endpoint: "https://tools.example/mcp" }],
        })}
      />,
      { transport },
    );
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Connection name"), "Tools");
    await user.type(screen.getByLabelText("Connection alias"), "tools");
    await user.click(screen.getByRole("button", { name: "Create connection" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      alias: "tools",
      provider: "mcp",
      mcp: { zone: "public", endpoint: "https://tools.example/mcp", authKind: "api_key" },
    });
  });

  it("creates and edits public connections without credentials or consent", async () => {
    const requests: unknown[] = [];
    const endpoint = "https://tools.example/mcp";
    const connection = {
      id: "c1",
      alias: "tools",
      provider: "mcp",
      displayName: "Tools",
      configRevision: 1,
      authGeneration: 1,
      mcp: { endpoint, zone: "public", authKind: "none" },
    };
    const transport = createRouterTransport((router) =>
      router.service(IntegrationService, {
        listConnections: () => ({ connections: requests.length ? [connection] : [] }),
        getMcpSetup: () => ({
          current: { connection, credential: { kind: "none", status: "connected" } },
        }),
        getMcpCatalogs: () => ({}),
        createConnection: (req) => {
          requests.push(req);
          return { connection };
        },
        updateConnection: (req) => {
          requests.push(req);
          return { connection };
        },
      }),
    );
    renderWithProviders(
      <McpConnections
        setup={create(GetMcpSetupResponseSchema, {
          enabled: true,
          discoveryAvailable: true,
          recoveryAvailable: true,
          destinations: [{ zoneId: "public", endpoint }],
        })}
      />,
      { transport },
    );
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Connection name"), "Tools");
    await user.type(screen.getByLabelText("Connection alias"), "tools");
    await user.selectOptions(screen.getByLabelText("Authentication"), "none");
    expect(screen.getByText(/sends no credentials/i)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create connection" }));
    await screen.findByText(/Public .*connected/);
    expect(screen.queryByLabelText("API key for Tools")).toBeNull();
    expect(screen.queryByRole("button", { name: /Authorize|Disconnect|Recover/ })).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Discover tools" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    await user.click(screen.getByRole("button", { name: "Edit connection" }));
    expect((screen.getByLabelText("Authentication for Tools") as HTMLSelectElement).value).toBe(
      "none",
    );
    await user.click(screen.getByRole("button", { name: "Save connection" }));
    await waitFor(() => expect(requests).toHaveLength(2));
    for (const request of requests) {
      expect(request).toMatchObject({
        alias: "tools",
        mcp: {
          endpoint,
          zone: "public",
          authKind: "none",
          apiKeySecretRef: "",
          oauthClientRegistrationId: "",
          shareWithOrgSessions: false,
        },
      });
    }
  });

  it.each(["api_key", "oauth"])(
    "keeps %s replacement available when the policy changes",
    async (authKind) => {
      const connection = {
        id: "c1",
        alias: "tools",
        provider: "mcp",
        displayName: "Tools",
        configRevision: 1,
        authGeneration: 1,
        mcp: { endpoint: "https://tools.example/mcp", zone: "public", authKind },
      };
      let status = "connected";
      const transport = createRouterTransport((router) =>
        router.service(IntegrationService, {
          listConnections: () => ({ connections: [connection] }),
          getMcpSetup: () => ({
            current: { connection, credential: { status, reference: "mcp.tools" } },
          }),
          getMcpCatalogs: () => ({}),
          discoverMcp: () => {
            status = "stale_policy";
            throw new ConnectError("policy changed", Code.FailedPrecondition);
          },
          putMcpCredential: () => {
            status = "connected";
            return {};
          },
        }),
      );
      renderWithProviders(
        <McpConnections
          setup={create(GetMcpSetupResponseSchema, {
            enabled: true,
            discoveryAvailable: true,
            recoveryAvailable: true,
          })}
        />,
        { transport },
      );
      const user = userEvent.setup();
      await screen.findByText(/connected mcp.tools/);
      await user.click(screen.getByRole("button", { name: "Discover tools" }));
      const warning = await screen.findByText(/worker policy changed/);
      expect(screen.getByText(/authorization required mcp.tools/)).toBeTruthy();
      expect(screen.queryByText(/connected mcp.tools/)).toBeNull();
      expect(
        (screen.getByRole("button", { name: "Discover tools" }) as HTMLButtonElement).disabled,
      ).toBe(true);
      const action = authKind === "oauth" ? "Authorize" : "Save key";
      expect(warning.textContent).toContain(action);
      const button = screen.getByRole("button", { name: action }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      if (authKind === "api_key") {
        await user.type(screen.getByLabelText("API key for Tools"), "updated");
        await user.click(button);
        await screen.findByText(/connected mcp.tools/);
        expect(screen.queryByRole("alert")).toBeNull();
        expect(
          (screen.getByRole("button", { name: "Discover tools" }) as HTMLButtonElement).disabled,
        ).toBe(false);
      }
    },
  );

  it("sends an API key directly and clears the input after failure", async () => {
    const requests: string[] = [];
    const connection = {
      id: "c1",
      provider: "mcp",
      alias: "tools",
      displayName: "Tools",
      configRevision: 1,
      authGeneration: 1,
      mcp: { endpoint: "https://tools.example/mcp", zone: "public", authKind: "api_key" },
    };
    const transport = createRouterTransport((router) =>
      router.service(IntegrationService, {
        listConnections: () => ({ connections: [connection] }),
        getMcpSetup: () => ({
          enabled: true,
          current: { connection, credential: { status: "not_configured" } },
        }),
        getMcpCatalogs: () => ({}),
        putMcpCredential: (req) => {
          requests.push(req.value);
          throw new Error("failed");
        },
      }),
    );
    const { queryClient } = renderWithProviders(
      <McpConnections
        setup={create(GetMcpSetupResponseSchema, {
          enabled: true,
          destinations: [{ zoneId: "public", endpoint: "https://tools.example/mcp" }],
        })}
      />,
      { transport },
    );
    const user = userEvent.setup();
    const input = (await screen.findByLabelText("API key for Tools")) as HTMLInputElement;
    await user.type(input, "key-secret");
    await user.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(requests).toEqual(["key-secret"]));
    await waitFor(() => expect(input.value).toBe(""));
    expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    expect(JSON.stringify(sessionStorage)).not.toContain("key-secret");
  });
  it("does not start another OAuth flow while this tab has one", async () => {
    const redirectUri = `${window.location.origin}${MCP_CALLBACK_PATH}`;
    saveMcpFlow(sessionStorage, {
      connectionId: "other",
      flowId: "f1",
      configRevision: 1,
      authGeneration: 1,
      redirectUri,
      expiresAt: "2099-01-01T00:00:00Z",
    });
    const connection = {
      id: "c1",
      provider: "mcp",
      alias: "tools",
      displayName: "Tools",
      configRevision: 1,
      authGeneration: 1,
      mcp: {
        endpoint: "https://tools.example/mcp",
        zone: "public",
        authKind: "oauth",
        oauthClientRegistrationId: "reg",
        shareWithOrgSessions: true,
      },
    };
    let calls = 0;
    const transport = createRouterTransport((router) =>
      router.service(IntegrationService, {
        listConnections: () => ({ connections: [connection] }),
        getMcpSetup: () => ({ enabled: true, current: { connection } }),
        getMcpCatalogs: () => ({}),
        authorizeMcp: () => {
          calls++;
          return {};
        },
      }),
    );
    try {
      renderWithProviders(
        <McpConnections
          setup={create(GetMcpSetupResponseSchema, {
            enabled: true,
            destinations: [{ zoneId: "public", endpoint: "https://tools.example/mcp" }],
            registrations: [
              {
                id: "reg",
                redirectUri,
                resource: { zoneId: "public", endpoint: "https://tools.example/mcp" },
              },
            ],
          })}
        />,
        { transport },
      );
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Authorize" }));
      await screen.findByRole("alert");
      expect(calls).toBe(0);
      expect(sessionStorage.length).toBe(1);
    } finally {
      sessionStorage.clear();
    }
  });
  it("keeps existing connections visible and marks unavailable actions when disabled", async () => {
    const connection = {
      id: "c1",
      provider: "mcp",
      alias: "tools",
      displayName: "Tools",
      mcp: { endpoint: "https://tools.example/mcp", zone: "public", authKind: "api_key" },
    };
    const transport = createRouterTransport((router) =>
      router.service(IntegrationService, {
        listConnections: () => ({ connections: [connection] }),
        getMcpSetup: () => ({ enabled: false, current: { connection } }),
        getMcpCatalogs: () => ({}),
      }),
    );
    renderWithProviders(
      <McpConnections setup={create(GetMcpSetupResponseSchema, { enabled: false })} />,
      { transport },
    );
    expect(await screen.findByRole("region", { name: "Tools MCP connection" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Recover" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText(/new external tool dispatch is disabled/i)).toBeTruthy();
    expect(screen.getByText(/credential recovery is unavailable/i)).toBeTruthy();
  });
});

it("keeps configured recovery and disconnect available while new dispatch is disabled", async () => {
  const connection = {
    id: "c1",
    provider: "mcp",
    alias: "tools",
    displayName: "Tools",
    configRevision: 1,
    authGeneration: 1,
    mcp: { endpoint: "https://tools.example/mcp", zone: "public", authKind: "api_key" },
  };
  const calls: string[] = [];
  const transport = createRouterTransport((router) =>
    router.service(IntegrationService, {
      listConnections: () => ({ connections: [connection] }),
      getMcpSetup: () => ({ enabled: false, recoveryAvailable: true, current: { connection } }),
      getMcpCatalogs: () => ({}),
      recoverMcpCredential: () => {
        calls.push("recover");
        return {};
      },
      disconnectMcp: () => {
        calls.push("disconnect");
        return {};
      },
    }),
  );
  renderWithProviders(
    <McpConnections
      setup={create(GetMcpSetupResponseSchema, { enabled: false, recoveryAvailable: true })}
    />,
    { transport },
  );
  const user = userEvent.setup();
  expect(
    ((await screen.findByRole("button", { name: "Recover" })) as HTMLButtonElement).disabled,
  ).toBe(false);
  expect((screen.getByRole("button", { name: "Disconnect" }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  expect((screen.getByRole("button", { name: "Save key" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect((screen.getByRole("button", { name: "Enable" }) as HTMLButtonElement).disabled).toBe(true);
  await user.click(screen.getByRole("button", { name: "Recover" }));
  await waitFor(() => expect(calls).toEqual(["recover"]));
  await user.click(screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(calls).toEqual(["recover", "disconnect"]));
});

it.each([false, true])(
  "refreshes the connection state after catalog publication (conflict: %s)",
  async (conflict) => {
    let connection = {
      id: "c1",
      provider: "mcp",
      alias: "tools",
      displayName: "Tools",
      enabled: true,
      configRevision: 1,
      authGeneration: 1,
      catalogRevision: 2,
      mcp: { endpoint: "https://tools.example/mcp", zone: "public", authKind: "api_key" },
    };
    let published = false;
    const transport = createRouterTransport((router) =>
      router.service(IntegrationService, {
        listConnections: () => ({ connections: [connection] }),
        getMcpSetup: () => ({ current: { connection } }),
        getMcpCatalogs: () => ({
          configRevision: connection.configRevision,
          catalogRevision: connection.catalogRevision,
          draft:
            !published || conflict
              ? {
                  id: published ? "new-draft" : "draft",
                  configRevision: connection.configRevision,
                  authGeneration: connection.authGeneration,
                  tools: [{ upstreamName: "read.item", inputSchemaJson: '{"type":"object"}' }],
                }
              : undefined,
        }),
        publishMcp: () => {
          published = true;
          connection = {
            ...connection,
            enabled: false,
            configRevision: 2,
            authGeneration: 2,
            catalogRevision: 3,
          };
          if (conflict) throw new ConnectError("stale", Code.Aborted);
          return {};
        },
        setConnectionEnabled: (request) => {
          if (request.expectedRevision !== connection.configRevision) {
            throw new ConnectError("stale", Code.Aborted);
          }
          connection = { ...connection, enabled: request.enabled };
          return { connection };
        },
      }),
    );
    renderWithProviders(
      <McpConnections
        setup={create(GetMcpSetupResponseSchema, { enabled: true, discoveryAvailable: true })}
      />,
      { transport },
    );
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Disable" });
    await user.click(await screen.findByRole("button", { name: "Review draft" }));
    await user.selectOptions(screen.getByLabelText("Classification for read.item"), "read");
    await user.click(screen.getByRole("button", { name: "Publish reviewed catalog" }));
    await screen.findByText(conflict ? /reload and review the draft again/i : /catalog published/i);
    expect(screen.getByText(/public · https:\/\/tools.example\/mcp · Disabled/)).toBeTruthy();
    expect(screen.getByText(/Published revision 3/)).toBeTruthy();
    const enable = screen.getByRole("button", { name: "Enable" });
    expect((enable as HTMLButtonElement).disabled).toBe(false);
    if (conflict) {
      expect(
        (screen.getByRole("button", { name: "Review draft" }) as HTMLButtonElement).disabled,
      ).toBe(false);
      expect(screen.queryByText(/this draft is stale/i)).toBeNull();
    }
    await user.click(enable);
    await screen.findByRole("button", { name: "Disable" });
    expect(screen.getByText(/public · https:\/\/tools.example\/mcp · Enabled/)).toBeTruthy();
  },
);
