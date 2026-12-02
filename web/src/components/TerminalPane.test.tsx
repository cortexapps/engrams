// Terminal lifecycle and transport recovery tests use a mocked renderer and socket.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TerminalPane } from "./TerminalPane";

// vi.hoisted runs before the vi.mock factory, so the classes are
// defined when the mock module is constructed AND accessible inside
// the test bodies via the returned references.
const { MockTerminal, MockFitAddon } = vi.hoisted(() => {
  class MockTerminal {
    static instances: MockTerminal[] = [];
    cols = 80;
    rows = 24;
    open = vi.fn();
    write = vi.fn();
    loadAddon = vi.fn();
    dispose = vi.fn();
    onData = vi.fn<(callback: (data: string) => void) => void>();
    onResize = vi.fn<(callback: (size: { cols: number; rows: number }) => void) => void>();
    wasmTerm = { free: vi.fn() };
    constructor() {
      MockTerminal.instances.push(this);
    }
  }
  class MockFitAddon {
    static instances: MockFitAddon[] = [];
    fit = vi.fn();
    observeResize = vi.fn();
    dispose = vi.fn();
    constructor() {
      MockFitAddon.instances.push(this);
    }
  }
  return { MockTerminal, MockFitAddon };
});

vi.mock("ghostty-web", () => ({
  init: vi.fn(async () => {}),
  Terminal: MockTerminal,
  FitAddon: MockFitAddon,
}));

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  binaryType = "blob";
  send = vi.fn();
  close = vi.fn();
  constructor(
    public url: string,
    public protocols?: string | string[],
  ) {
    MockWebSocket.instances.push(this);
  }
}

beforeEach(() => {
  MockTerminal.instances = [];
  MockFitAddon.instances = [];
  MockWebSocket.instances = [];
  vi.stubGlobal("WebSocket", MockWebSocket);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function flush() {
  // The mount effect awaits loadGhostty() (a microtask chain). One
  // act() turn drains the resolved promises and the synchronous body
  // that runs after them.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("TerminalPane mount sequence", () => {
  test("clear escape runs AFTER fitAddon.fit() so post-resize cells are zeroed", async () => {
    render(<TerminalPane sessionId="s1" />);
    await flush();

    const term = MockTerminal.instances.at(-1)!;
    const addon = MockFitAddon.instances.at(-1)!;

    expect(term.open).toHaveBeenCalledTimes(1);
    expect(addon.fit).toHaveBeenCalledTimes(1);
    expect(term.write).toHaveBeenCalledWith("\x1b[2J\x1b[3J\x1b[H");

    // Order: open → fit → write(clear). If a future change moves the
    // clear above fit, fit() would resize the grid afterward and the
    // cells it added would come back stale.
    const openOrder = term.open.mock.invocationCallOrder[0];
    const fitOrder = addon.fit.mock.invocationCallOrder[0];
    const clearWriteCall = term.write.mock.calls.findIndex(
      ([arg]) => arg === "\x1b[2J\x1b[3J\x1b[H",
    );
    const clearOrder = term.write.mock.invocationCallOrder[clearWriteCall];

    expect(openOrder).toBeLessThan(fitOrder);
    expect(fitOrder).toBeLessThan(clearOrder);
  });

  test("opens a WebSocket to /sessions/:id/shell with the tty subprotocol", async () => {
    render(<TerminalPane sessionId="abc-123" />);
    await flush();

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0]!;
    expect(ws.url).toContain("/sessions/abc-123/shell");
    expect(ws.protocols).toBe("tty");
  });
});

describe("TerminalPane unmount sequence", () => {
  test("disposes the Terminal but does NOT call wasmTerm.free() — that path double-frees", async () => {
    const { unmount } = render(<TerminalPane sessionId="s1" />);
    await flush();

    const term = MockTerminal.instances.at(-1)!;
    const addon = MockFitAddon.instances.at(-1)!;
    const ws = MockWebSocket.instances.at(-1)!;

    unmount();

    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(addon.dispose).toHaveBeenCalledTimes(1);
    expect(term.dispose).toHaveBeenCalledTimes(1);

    // Terminal.dispose() runs cleanupComponents() which frees the
    // wasmTerm itself. Calling it from here too is the double-free
    // that lands the next mount on a corrupted heap and crashes
    // term.write() partway through `ls /` output.
    expect(term.wasmTerm.free).not.toHaveBeenCalled();
  });
});

describe("TerminalPane remount cycle", () => {
  test("a fresh mount allocates a new Terminal and re-runs the fit-then-clear sequence", async () => {
    const { unmount } = render(<TerminalPane sessionId="s1" />);
    await flush();

    const firstTerm = MockTerminal.instances.at(-1)!;
    expect(firstTerm.write).toHaveBeenCalledWith("\x1b[2J\x1b[3J\x1b[H");

    unmount();

    // Second mount — same sessionId, same as a SPA route nav out and
    // back. Must produce a fresh Terminal instance, not reuse the old.
    render(<TerminalPane sessionId="s1" />);
    await flush();

    const secondTerm = MockTerminal.instances.at(-1)!;
    const secondAddon = MockFitAddon.instances.at(-1)!;
    expect(secondTerm).not.toBe(firstTerm);
    expect(secondTerm.open).toHaveBeenCalledTimes(1);
    expect(secondAddon.fit).toHaveBeenCalledTimes(1);
    expect(secondTerm.write).toHaveBeenCalledWith("\x1b[2J\x1b[3J\x1b[H");

    // And the second mount's clear is still post-fit.
    const fitOrder = secondAddon.fit.mock.invocationCallOrder[0];
    const clearWriteCall = secondTerm.write.mock.calls.findIndex(
      ([arg]) => arg === "\x1b[2J\x1b[3J\x1b[H",
    );
    const clearOrder = secondTerm.write.mock.invocationCallOrder[clearWriteCall];
    expect(fitOrder).toBeLessThan(clearOrder);
  });

  test("regression: navigate-away-and-back never explicitly frees wasmTerm (would corrupt the next mount)", async () => {
    // Mirrors the user repro: open SHELL, navigate to overview via
    // SPA (unmount), navigate back (remount), click SHELL again, type
    // `ls /`. Pre-fix, the explicit wasmTerm.free() in the unmount
    // path double-freed against Terminal.dispose()'s own free, and
    // the second mount's first multi-line write OOB'd inside the
    // ghostty-web WASM. Asserting the cleanup never touches
    // wasmTerm.free() pins the contract that prevents it.
    const { unmount: unmount1 } = render(<TerminalPane sessionId="s1" />);
    await flush();
    const firstTerm = MockTerminal.instances.at(-1)!;
    unmount1();
    expect(firstTerm.dispose).toHaveBeenCalledTimes(1);
    expect(firstTerm.wasmTerm.free).not.toHaveBeenCalled();

    const { unmount: unmount2 } = render(<TerminalPane sessionId="s1" />);
    await flush();
    const secondTerm = MockTerminal.instances.at(-1)!;
    unmount2();
    expect(secondTerm.dispose).toHaveBeenCalledTimes(1);
    expect(secondTerm.wasmTerm.free).not.toHaveBeenCalled();
  });
});

describe("TerminalPane reconnect", () => {
  function closeSocket(code = 1006) {
    const ws = MockWebSocket.instances.at(-1)!;
    ws.readyState = 3;
    act(() => ws.onclose?.(new CloseEvent("close", { code })));
  }

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  test("retries with bounded backoff and keeps the terminal alive", async () => {
    vi.useFakeTimers();
    render(<TerminalPane sessionId="s1" />);
    await flush();
    for (const [index, delay] of [500, 1000, 2000, 4000, 8000].entries()) {
      closeSocket();
      await advance(delay - 1);
      expect(MockWebSocket.instances).toHaveLength(index + 1);
      await advance(1);
      expect(MockWebSocket.instances).toHaveLength(index + 2);
    }
    closeSocket();
    await advance(60_000);
    expect(MockWebSocket.instances).toHaveLength(6);
    expect(MockTerminal.instances).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await flush();
    expect(MockWebSocket.instances).toHaveLength(7);
    expect(MockTerminal.instances).toHaveLength(2);
    closeSocket();
    await advance(500);
    expect(MockWebSocket.instances).toHaveLength(8);
  });

  test.each([1000, 1008, 4001])(
    "does not retry an explicit close or refusal (%s)",
    async (code) => {
      vi.useFakeTimers();
      render(<TerminalPane sessionId="s1" />);
      await flush();
      closeSocket(code);
      await advance(60_000);
      expect(MockWebSocket.instances).toHaveLength(1);
    },
  );

  test("cancels pending retries on unmount and ignores late close events", async () => {
    vi.useFakeTimers();
    const { unmount } = render(<TerminalPane sessionId="s1" />);
    await flush();
    closeSocket();
    unmount();
    closeSocket();
    await advance(60_000);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("sends input and resize to the replacement socket", async () => {
    vi.useFakeTimers();
    render(<TerminalPane sessionId="s1" />);
    await flush();
    const first = MockWebSocket.instances[0]!;
    closeSocket();
    await advance(500);
    const second = MockWebSocket.instances[1]!;
    second.readyState = MockWebSocket.OPEN;
    act(() => second.onopen?.(new Event("open")));
    const term = MockTerminal.instances[0]!;
    term.onData.mock.calls[0]![0]("hello");
    term.onResize.mock.calls[0]![0]({ cols: 100, rows: 40 });
    expect(second.send).toHaveBeenCalledWith("0hello");
    expect(second.send).toHaveBeenCalledWith('1{"columns":100,"rows":40}');
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).toHaveBeenCalledWith('{"AuthToken":"","columns":80,"rows":24}');
  });

  test("a drop while hidden waits, then reconnects when the pane is shown", async () => {
    vi.useFakeTimers();
    const view = render(<TerminalPane sessionId="s1" visible={false} />);
    await flush();
    closeSocket();
    await advance(60_000);
    expect(MockWebSocket.instances).toHaveLength(1);
    view.rerender(<TerminalPane sessionId="s1" visible />);
    expect(MockWebSocket.instances).toHaveLength(2);
    view.rerender(<TerminalPane sessionId="s1" visible={false} />);
    view.rerender(<TerminalPane sessionId="s1" visible />);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  test("a pending retry does not connect if the pane is hidden first", async () => {
    vi.useFakeTimers();
    const view = render(<TerminalPane sessionId="s1" visible />);
    await flush();
    closeSocket();
    view.rerender(<TerminalPane sessionId="s1" visible={false} />);
    await advance(60_000);
    expect(MockWebSocket.instances).toHaveLength(1);
    view.rerender(<TerminalPane sessionId="s1" visible />);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  test("a drop while visible reconnects after the backoff", async () => {
    vi.useFakeTimers();
    render(<TerminalPane sessionId="s1" visible />);
    await flush();
    closeSocket();
    await advance(499);
    expect(MockWebSocket.instances).toHaveLength(1);
    await advance(1);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  test("marks where the new shell starts after an automatic reconnect", async () => {
    vi.useFakeTimers();
    render(<TerminalPane sessionId="s1" />);
    await flush();
    const term = MockTerminal.instances[0]!;
    act(() => MockWebSocket.instances[0]!.onopen?.(new Event("open")));
    const marker = expect.stringContaining("new shell");
    expect(term.write).not.toHaveBeenCalledWith(marker);
    closeSocket();
    await advance(500);
    act(() => MockWebSocket.instances[1]!.onopen?.(new Event("open")));
    expect(term.write).toHaveBeenCalledWith(marker);
  });

  test("resets the retry budget only after a stable connection", async () => {
    vi.useFakeTimers();
    render(<TerminalPane sessionId="s1" />);
    await flush();
    closeSocket();
    await advance(500);
    act(() => MockWebSocket.instances.at(-1)!.onopen?.(new Event("open")));
    closeSocket();
    await advance(500);
    expect(MockWebSocket.instances).toHaveLength(2);
    await advance(500);
    expect(MockWebSocket.instances).toHaveLength(3);
    act(() => MockWebSocket.instances.at(-1)!.onopen?.(new Event("open")));
    await advance(30_000);
    closeSocket();
    await advance(500);
    expect(MockWebSocket.instances).toHaveLength(4);
  });

  test("changing sessions cancels the old retry and creates a fresh terminal", async () => {
    vi.useFakeTimers();
    const view = render(<TerminalPane sessionId="s1" />);
    await flush();
    closeSocket();
    view.rerender(<TerminalPane sessionId="s2" />);
    await flush();
    await advance(60_000);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(MockWebSocket.instances[1]!.url).toContain("/sessions/s2/shell");
    expect(MockTerminal.instances[0]!.dispose).toHaveBeenCalledTimes(1);
  });
});
