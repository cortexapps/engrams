import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Code, ConnectError } from "@connectrpc/connect";

import { ENTRA_GRAPH_CONNECTOR } from "@/lib/entra-graph-connector.fixture";
import { ConnectorJsonImport, parseConnectorJson } from "./ConnectorJsonImport";

const upsert = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useIntegrations", () => ({
  useUpsertConnector: () => ({ mutateAsync: upsert, isPending: false }),
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

beforeEach(() => {
  upsert.mockReset();
  navigate.mockReset();
});

function typeJson(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "Integration JSON" }), {
    target: { value: text },
  });
  fireEvent.click(screen.getByRole("button", { name: "Import integration" }));
}

describe("parseConnectorJson", () => {
  it("rejects text that is not JSON, a non-object, and a missing provider", () => {
    expect(parseConnectorJson("{ nope").ok).toBe(false);
    expect(parseConnectorJson("[]")).toEqual({
      ok: false,
      error: "The JSON must be one integration object.",
    });
    expect(parseConnectorJson('{"hosts": []}').ok).toBe(false);
  });
});

describe("ConnectorJsonImport", () => {
  it("shows a parse error and sends nothing", () => {
    render(<ConnectorJsonImport onClose={() => {}} />);
    typeJson('{ "provider": "x", }');
    expect(screen.getByText(/The JSON is not valid/)).toBeTruthy();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("shows the server's validation error as it is", async () => {
    upsert.mockRejectedValue(
      new ConnectError(
        "credential.injects[0]: a federated inject has no secretRef",
        Code.InvalidArgument,
      ),
    );
    const onClose = vi.fn();
    render(<ConnectorJsonImport onClose={onClose} />);
    typeJson(JSON.stringify(ENTRA_GRAPH_CONNECTOR));
    await waitFor(() =>
      expect(
        screen.getByText("credential.injects[0]: a federated inject has no secretRef"),
      ).toBeTruthy(),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("sends the connector and opens its page on success", async () => {
    upsert.mockResolvedValue({});
    const onClose = vi.fn();
    render(<ConnectorJsonImport onClose={onClose} />);
    typeJson(JSON.stringify(ENTRA_GRAPH_CONNECTOR, null, 2));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(upsert).toHaveBeenCalledWith({ configJson: JSON.stringify(ENTRA_GRAPH_CONNECTOR) });
    expect(navigate).toHaveBeenCalledWith({
      to: "/settings/integrations/$provider",
      params: { provider: "entra_graph" },
    });
  });
});

it("requires consent for wildcard tools and resets consent on edit", () => {
  render(<ConnectorJsonImport onClose={() => {}} />);
  const json = JSON.stringify({ provider: "docs", operations: [{ match: { mcpTool: "list_*" } }] });
  typeJson(json);
  expect(upsert).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("checkbox", { name: /Allow wildcard/ }));
  typeJson(json.replace("list_", "save_"));
  expect(upsert).not.toHaveBeenCalled();
});
