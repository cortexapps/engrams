// The setup page of a named connection: the identity provider values and the
// setup files from GetConnectionSetup, and the stored settings.

import { afterEach, describe, expect, test } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRouterTransport } from "@connectrpc/connect";

import { renderWithProviders } from "../../test-utils";
import { ConnectionSetupWorkspace } from "./ConnectionSetupPage";
import {
  IntegrationService,
  type IntegrationConnection,
} from "../../gen/engram/app/v1/integration_pb";
import { ProfileService } from "../../gen/engram/app/v1/profile_pb";
import {
  NAMED_CATALOG_ENTRY,
  NAMED_CONNECTOR_ROW,
  SERVICE_ACCOUNT,
  WIF_PROVIDER,
  namedConnection,
} from "./named-connector.fixture";

const ISSUER = "https://engrams.example/api/v1/oidc";

interface Update {
  id: string;
  alias: string;
  configJson: string;
}

function installTransport(connection: IntegrationConnection) {
  const updates: Update[] = [];
  const setupRequests: string[] = [];
  const transport = createRouterTransport((router) => {
    router.service(IntegrationService, {
      getIntegrationCatalog: () => ({ providers: [NAMED_CATALOG_ENTRY] }),
      listConnectors: () => ({ connectors: [NAMED_CONNECTOR_ROW] }),
      listConnections: () => ({ connections: [connection] }),
      getConnectionSetup: (req) => {
        setupRequests.push(req.id);
        return {
          issuer: ISSUER,
          jwksUri: `${ISSUER}/jwks`,
          audience: WIF_PROVIDER,
          subjectScope: "session",
          subject: "",
          subjectFormat: "session:<session id>",
          script: "gcloud iam workload-identity-pools create engrams",
          terraform: 'resource "google_iam_workload_identity_pool" "engrams" {}',
        };
      },
      updateConnection: (req) => {
        updates.push({
          id: req.id,
          alias: req.alias,
          configJson: req.configJson,
        });
        return { connection: namedConnection({ configJson: req.configJson }) };
      },
      testConnection: () => ({ ok: true, message: "the identity provider issued a credential" }),
      setConnectionEnabled: () => ({ connection: undefined }),
    });
    router.service(ProfileService, {
      listProfiles: () => ({ profiles: [] }),
    });
  });
  return { transport, updates, setupRequests };
}

function renderPage(connection: IntegrationConnection) {
  const installed = installTransport(connection);
  const view = renderWithProviders(
    <ConnectionSetupWorkspace provider="gcp" connectionId="connection-1" />,
    { transport: installed.transport },
  );
  return { ...installed, ...view };
}

describe("ConnectionSetupWorkspace", () => {
  afterEach(() => cleanup());

  test("shows the identity provider values, the settings, and the setup files", async () => {
    const { container } = renderPage(namedConnection());
    const user = userEvent.setup();

    expect(
      await screen.findByRole("heading", { name: "Set up Production read only" }),
    ).toBeTruthy();
    expect(await screen.findByText(ISSUER)).toBeTruthy();
    expect(screen.getByText("session:<session id>")).toBeTruthy();
    expect(screen.getByText(SERVICE_ACCOUNT)).toBeTruthy();
    expect(screen.getByText("logging.googleapis.com")).toBeTruthy();

    // The first highlight compiles the Terraform grammar; a contended run of
    // the whole suite needs more than the default wait.
    await waitFor(
      () => {
        const terraformCode = container.querySelector(
          'code[data-language="terraform"][data-highlighted="true"]',
        );
        expect(terraformCode?.textContent).toContain("google_iam_workload_identity_pool");
      },
      { timeout: 5000 },
    );
    await user.click(screen.getByRole("tab", { name: /shell script/i }));
    await waitFor(() => {
      const shellCode = container.querySelector(
        'code[data-language="shellscript"][data-highlighted="true"]',
      );
      expect(shellCode?.textContent).toContain("gcloud iam workload-identity-pools create");
    });
  });

  test("an unknown connection shows that it is not found", async () => {
    const { transport } = installTransport(namedConnection());
    renderWithProviders(<ConnectionSetupWorkspace provider="gcp" connectionId="missing" />, {
      transport,
    });
    expect(await screen.findByText("Connection not found.")).toBeTruthy();
  });
});
