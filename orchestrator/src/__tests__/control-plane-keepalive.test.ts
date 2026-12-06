/**
 * The control-plane transport's HTTP/2 keepalive must survive a peer that
 * goes silent. A PING timeout destroys the session, and on Bun the stream's
 * "close" event re-arms the idle PING before the session's "close" event
 * clears it. The next PING then throws "The session has been destroyed" from
 * a timer, which no caller can catch, so the process exits. In production a
 * coordinator that stalls near its memory limit took every orchestrator pod
 * down at once this way.
 *
 * Drives `Http2SessionManager`, the session layer under `createGrpcTransport`,
 * with the transport's keepalive options at test-sized intervals.
 */

import { afterEach, expect, test } from "bun:test";
import http2 from "node:http2";
import net from "node:net";
import { Http2SessionManager } from "@connectrpc/connect-node";

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** An HTTP/2 server behind a TCP relay that can stop forwarding both ways. */
async function silenceablePeer(): Promise<{ url: string; silence: () => void }> {
  const server = http2.createServer();
  server.on("stream", () => {}); // never answers: the call stays open
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const upstreamPort = (server.address() as net.AddressInfo).port;

  let silent = false;
  const sockets = new Set<net.Socket>();
  const relay = net.createServer((client) => {
    const upstream = net.connect(upstreamPort, "127.0.0.1");
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on("error", () => {});
    }
    client.on("data", (d) => silent || upstream.write(d));
    upstream.on("data", (d) => silent || client.write(d));
  });
  await new Promise<void>((resolve) => relay.listen(0, resolve));
  closers.push(() => {
    for (const s of sockets) s.destroy();
    relay.close();
    server.close();
  });
  return {
    url: `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}`,
    silence: () => {
      silent = true;
    },
  };
}

test("a silent peer's PING timeout does not throw from a timer", async () => {
  const uncaught: unknown[] = [];
  const trap = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", trap);
  closers.push(() => process.off("uncaughtException", trap));

  const peer = await silenceablePeer();
  const pingIntervalMs = 100;
  const manager = new Http2SessionManager(peer.url, {
    pingIntervalMs,
    pingTimeoutMs: 50,
    pingIdleConnection: true,
  });
  const stream = await manager.request(
    "POST",
    "/engram.app.v1.SessionService/Get",
    { "content-type": "application/grpc" },
    {},
  );
  const streamError = new Promise<Error>((resolve) => stream.on("error", resolve));

  peer.silence();

  // The PING timeout fails the open call...
  expect((await streamError).message).toContain("PING timed out");
  // ...and several more PING intervals pass without an uncaught throw.
  await new Promise((resolve) => setTimeout(resolve, pingIntervalMs * 6));
  expect(uncaught).toEqual([]);
});
