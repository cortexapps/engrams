// The manage page of a named connector lists its connections. Delete asks for
// confirmation and shows the server's refusal; an enable failure shows; an
// edit sends the whole config_json; the connector-level settings form and Test
// of a singleton connector do not show.

import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";

import { renderWithProviders } from "../../test-utils";
import { IntegrationDetail } from "./IntegrationDetail";
import { IntegrationService } from "../../gen/engram/app/v1/integration_pb";
import { ProfileService } from "../../gen/engram/app/v1/profile_pb";
import {
  NAMED_CATALOG_ENTRY,
  NAMED_CONNECTOR_ROW,
  SERVICE_ACCOUNT,
  WIF_PROVIDER,
  namedConnection,
} from "./named-connector.fixture";

vi.mock("@tanstack/react-router", async (orig) => ({
  ...(await orig<object>()),
  useParams: () => ({ provider: "gcp" }),
}));

const CONNECTION = namedConnection(
  { enabled: false, testedAt: "2026-08-01T00:00:00Z" },
  { cloud_sql_postgres_instance: "project-id:us-central1:production" },
);

function installTransport(options: { deleteError?: ConnectError; enableError?: ConnectError }) {
  const deletes: string[] = [];
  const updates: Array<{ id: string; alias: string; displayName: string; configJson: string }> = [];
  const transport = createRouterTransport((router) => {
    router.service(IntegrationService, {
      getIntegrationCatalog: () => ({ providers: [NAMED_CATALOG_ENTRY] }),
      listConnectors: () => ({ connectors: [NAMED_CONNECTOR_ROW] }),
      listConnections: () => ({ connections: [CONNECTION] }),
      deleteConnection: (req) => {
        if (options.deleteError) throw options.deleteError;
        deletes.push(req.id);
        return { deleted: true };
      },
      setConnectionEnabled: () => {
        if (options.enableError) throw options.enableError;
        return { connection: undefined };
      },
      testConnection: () => ({ ok: true, message: "the identity provider issued a credential" }),
      updateConnection: (req) => {
        updates.push({
          id: req.id,
          alias: req.alias,
          displayName: req.displayName,
          configJson: req.configJson,
        });
        return { connection: namedConnection({ configJson: req.configJson }) };
      },
    });
    router.service(ProfileService, {
      listProfiles: () => ({ profiles: [] }),
    });
  });
  return { transport, deletes, updates };
}

describe("NamedConnectionsPanel", () => {
  afterEach(() => cleanup());

  test("shows the connections and not the connector-level settings or Test", async () => {
    const { transport } = installTransport({});
    renderWithProviders(<IntegrationDetail />, { transport });

    expect(await screen.findByText("Production read only")).toBeTruthy();
    expect(screen.getByRole("button", { name: /add connection/i })).toBeTruthy();
    expect(screen.getByRole("link", { name: /setup/i }).getAttribute("href")).toBe(
      "/settings/integrations/gcp/connection-1/setup",
    );
    // The one Test button is the connection's. A singleton connector's page
    // adds its own Test and its settings card.
    expect(screen.getAllByRole("button", { name: /^test$/i })).toHaveLength(1);
    expect(screen.queryByText("Instance")).toBeNull();
    expect(screen.queryByLabelText("Workload identity provider")).toBeNull();
  });

  test("delete asks for confirmation before it calls the server", async () => {
    const { transport, deletes } = installTransport({});
    renderWithProviders(<IntegrationDetail />, { transport });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: /delete production read only/i }));
    expect(deletes).toHaveLength(0);
    expect(screen.getByText(/delete "production read only"\?/i)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.queryByText(/delete "production read only"\?/i)).toBeNull();
    expect(deletes).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: /delete production read only/i }));
    await user.click(screen.getByRole("button", { name: /^delete$/i }));
    await waitFor(() => expect(deletes).toEqual(["connection-1"]));
  });

  test("a refused delete shows the server's message on the row", async () => {
    const { transport } = installTransport({
      deleteError: new ConnectError(
        "connection is still granted to a profile",
        Code.FailedPrecondition,
      ),
    });
    renderWithProviders(<IntegrationDetail />, { transport });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: /delete production read only/i }));
    await user.click(screen.getByRole("button", { name: /^delete$/i }));
    expect(await screen.findByText(/still granted to a profile/)).toBeTruthy();
    // The confirm bar stays open, so the administrator can try again.
    expect(screen.getByText(/delete "production read only"\?/i)).toBeTruthy();
  });

  test("an enable failure shows instead of doing nothing", async () => {
    const { transport } = installTransport({
      enableError: new ConnectError("test the connection first", Code.FailedPrecondition),
    });
    renderWithProviders(<IntegrationDetail />, { transport });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: /^enable$/i }));
    expect(await screen.findByText(/test the connection first/)).toBeTruthy();
  });

  test("an edit sends every setting, with the changed hosts and a cleared optional value", async () => {
    const { transport, updates } = installTransport({});
    renderWithProviders(<IntegrationDetail />, { transport });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: /edit production read only/i }));
    // The form starts from the stored config_json; the alias does not change.
    expect((screen.getByLabelText("Workload identity provider") as HTMLInputElement).value).toBe(
      WIF_PROVIDER,
    );
    expect((screen.getByLabelText("Connection alias") as HTMLInputElement).disabled).toBe(true);
    const endpoints = screen.getByLabelText("Endpoints") as HTMLInputElement;
    expect(endpoints.value).toBe("logging.googleapis.com");
    await user.type(endpoints, ", monitoring.googleapis.com");
    await user.clear(screen.getByLabelText("Cloud SQL PostgreSQL instance"));
    expect(screen.getByText(/saving disables this connection/i)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({
      id: "connection-1",
      alias: "prod-readonly",
      displayName: "Production read only",
    });
    expect(JSON.parse(updates[0]!.configJson)).toEqual({
      settings: {
        workload_identity_provider: WIF_PROVIDER,
        service_account_email: SERVICE_ACCOUNT,
        endpoints: "logging.googleapis.com,monitoring.googleapis.com",
      },
    });
  });
});
