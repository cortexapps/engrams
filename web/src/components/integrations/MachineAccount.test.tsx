import { afterEach, expect, test, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MachineAccount } from "./MachineAccount";

vi.mock("@/hooks/useOrgSecrets", () => ({
  useOrgSecretNames: () => ({ data: ["other.token", "mcp.example"] }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const path = "/api/v1/mcp/accounts/test/org";
const target = {
  resource: "https://example.test/mcp",
  tokenEndpoint: "https://issuer.example.test/token",
};

async function inspect(methods: string[], previous = "current") {
  const api = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ methods, ...target, destination: target, hash: "current", previous }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", api);
  const connected = vi.fn();
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MachineAccount path={path} connected={connected} />
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("button", { name: /Review OAuth destinations/ }));
  expect(api).toHaveBeenCalledWith(path + "/methods");
  return { user, api, connected };
}

test("an issuer with only user consent cannot start a machine grant", async () => {
  const { api } = await inspect([]);
  await screen.findByText(/does not advertise/);
  expect(screen.queryByLabelText("Client ID")).toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
});

test.each(["client_secret_post", "client_secret_basic", "private_key_jwt"])(
  "organization grant sends approved metadata and a secret reference for %s",
  async (method) => {
    const { user, api, connected } = await inspect([method]);
    await user.type(await screen.findByLabelText("Client ID"), "registered");
    expect(screen.queryByText("other.token")).toBeNull();
    await user.selectOptions(screen.getByLabelText(/Organization secret/), "mcp.example");
    const keyId = method === "private_key_jwt" ? "example-key" : "";
    if (keyId) await user.type(screen.getByLabelText(/RSA key ID/), keyId);
    await user.click(screen.getByRole("button", { name: "Connect client credentials" }));
    await waitFor(() => expect(connected).toHaveBeenCalledOnce());
    expect(api.mock.calls[1]?.[0]).toBe(path + "/machine");
    expect(JSON.parse(api.mock.calls[1]?.[1].body)).toEqual({
      ...target,
      method,
      secretRef: "mcp.example",
      keyId,
      clientId: "registered",
    });
  },
);

test("a changed destination requires review before a client can connect", async () => {
  const { user, api, connected } = await inspect(["client_secret_basic"], "old");
  expect(await screen.findByText(target.tokenEndpoint)).toBeTruthy();
  expect(screen.queryByLabelText("Client ID")).toBeNull();
  await user.click(screen.getByRole("button", { name: /Approve for personal/ }));
  await waitFor(() => expect(connected).toHaveBeenCalledOnce());
  expect(api.mock.calls[1]?.[0]).toBe(path + "/approve");
  expect(JSON.parse(api.mock.calls[1]?.[1].body)).toEqual({ previous: "old", hash: "current" });
});
