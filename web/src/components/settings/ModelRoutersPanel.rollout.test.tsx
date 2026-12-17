import { createConnectTransport } from "@connectrpc/connect-web";
import { TransportProvider } from "@connectrpc/connect-query";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test } from "vitest";

import { ModelRoutersPanel } from "./ModelRoutersPanel";

const { ROUTER_TEST_PHASE: phase, ROUTER_TEST_URL: baseUrl } = process.env;

async function checkModel(name: string) {
  expect(await screen.findByText(name)).toBeTruthy();
  expect((await screen.findByRole("link", { name: /on OpenRouter/ })).getAttribute("href")).toBe(
    "https://openrouter.ai/a/model",
  );
}

test.skipIf(!phase && !baseUrl)("settings survive mixed clients and rollback", async () => {
  if (!baseUrl || !/^http:\/\/127\.0\.0\.1:\d+\/rpc$/.test(baseUrl) || !phase) {
    throw new Error("missing router phase or invalid test URL");
  }
  const transport = createConnectTransport({ baseUrl, useBinaryFormat: false });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <TransportProvider transport={transport}>
      <QueryClientProvider client={client}>
        <ModelRoutersPanel />
      </QueryClientProvider>
    </TransportProvider>,
  );

  expect(await screen.findByText("us.openrouter.ai")).toBeTruthy();
  const refresh = screen.getByRole<HTMLButtonElement>("button", { name: "Refresh catalog" });
  const disconnected = phase === "seed" || phase === "upgrade";
  expect(refresh.disabled).toBe(disconnected);
  expect(screen.getByText(disconnected ? "key required" : "connected")).toBeTruthy();
  if (phase === "rotate") {
    for (const label of ["Sessions", "Text generation", "Decisions"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  }

  if (phase === "rollback") {
    await checkModel("generation-3");
  } else if (phase !== "seed") {
    const input = screen.getByLabelText<HTMLInputElement>(
      disconnected ? "OpenRouter key" : "Replacement OpenRouter key",
    );
    fireEvent.change(input, { target: { value: `fixture-${phase}` } });
    fireEvent.click(
      screen.getByRole("button", { name: disconnected ? "Save key" : "Replace key" }),
    );
    await waitFor(() => expect(input.value).toBe(""));
  }
  if (phase !== "seed") {
    expect(await screen.findByLabelText("Replacement OpenRouter key")).toBeTruthy();
    expect(refresh.disabled).toBe(false);
    fireEvent.click(refresh);
    const model = new Map([
      ["upgrade", "generation-1"],
      ["edit", "generation-2"],
      ["rotate", "generation-3"],
      ["rollback", "generation-3-refreshed"],
    ]).get(phase);
    if (!model) throw new Error("invalid router phase");
    await checkModel(model);
  }
  console.log(`router-panel ${phase} passed`);
});
