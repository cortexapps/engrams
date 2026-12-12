import { createRouterTransport } from "@connectrpc/connect";
import { TransportProvider } from "@connectrpc/connect-query";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ImageService } from "@/gen/engram/app/v1/image_pb";
import { useEnableJobs } from "./useEnableJobs";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("polls raw RPC data while active and stops when the job is ready", async () => {
  vi.useFakeTimers();
  let state = "materializing";
  const list = vi.fn(() => ({ jobs: [{ id: "job-1", state, imageUri: "example/image:latest" }] }));
  const transport = createRouterTransport((router) =>
    router.service(ImageService, { listEnableJobs: list }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper({ children }: PropsWithChildren) {
    return (
      <TransportProvider transport={transport}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </TransportProvider>
    );
  }
  const { result } = renderHook(() => useEnableJobs(), { wrapper: Wrapper });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(list).toHaveBeenCalledTimes(1);
  expect(result.current.data?.[0]?.image_uri).toBe("example/image:latest");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(list).toHaveBeenCalledTimes(2);
  state = "ready";
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(result.current.data?.[0]?.state).toBe("ready");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(list).toHaveBeenCalledTimes(3);
});
