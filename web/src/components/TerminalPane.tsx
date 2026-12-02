import { ErrorBoundary } from "./ErrorBoundary";
import { useEffect, useRef, useState } from "react";

import { apiWsUrl } from "../lib/base";
import { PaneStatus } from "./PaneStatus";

// In-browser shell tab. Lazy-loads `ghostty-web` (~400 KB WASM) on
// first mount, opens a WebSocket to `/sessions/:id/shell`, and bridges
// the connection via ttyd's text-prefix protocol (which the
// coordinator does NOT translate — it's a dumb byte relay).
//
// ttyd protocol (mirrored from
// https://github.com/tsl0922/ttyd/blob/main/src/protocol.h):
//
// Both directions use a single-byte command discriminator at offset 0
// followed by the payload. The protocol is symmetric in shape but the
// command set differs by direction.
//
//   client → server (text frame):
//     "0" + raw user input
//     "1" + JSON{columns, rows}              resize
//   client → server (first frame, text JSON):
//     JSON{AuthToken: "", columns, rows}
//   server → client (binary frame):
//     0x30 ('0') + raw bytes                 terminal output
//     0x31 ('1') + UTF-8 JSON                set window title
//     0x32 ('2') + UTF-8 JSON                preferences
//   server → client (text frame, legacy):
//     same byte-prefix shape, just on a text frame instead of binary
//
// We render only the OUTPUT payload; title and preferences are dropped.

export interface TerminalPaneProps {
  sessionId: string;
  /** False while the pane is mounted but not shown. Opening the shell resumes
   *  an idle session, so a hidden pane waits to reconnect until it is shown. */
  visible?: boolean;
}

const ttyClient = {
  INPUT: "0",
  RESIZE: "1",
} as const;

// Server-side discriminator bytes (ASCII '0'/'1'/'2' = 0x30/0x31/0x32).
const SERVER_OUTPUT = 0x30;
const SERVER_TITLE = 0x31;
const SERVER_PREFERENCES = 0x32;

// The terminal base (surface, ink, cursor, selection) tracks the
// Aston-racing theme so the shell reads as part of the page, not a
// pasted-in cream box. Cursor is the theme's "live" accent: racing green
// on the celadon paper (lime would be invisible on paper — same reason
// --ring is green in light mode), lime on the green-black ground.
//
// The ANSI 16 are program colors (`ls --color`, `grep`, prompts), not
// brand tokens — kept legible against both grounds. xterm needs literal
// hex, so these are resolved here rather than from CSS vars; a theme
// toggle while the shell is open re-colors on the next mount.
const ANSI = {
  black: "#1c2b29",
  red: "#d9544d",
  green: "#7faa3f",
  yellow: "#c7a83c",
  blue: "#4f93c9",
  magenta: "#c56aa6",
  cyan: "#3fa79b",
  white: "#cdd9c4",
  brightBlack: "#5a6b63",
  brightRed: "#e8736b",
  brightGreen: "#9bc457",
  brightYellow: "#dcc24f",
  brightBlue: "#6fb0e0",
  brightMagenta: "#d98cc0",
  brightCyan: "#5fc4b6",
  brightWhite: "#eef3e8",
};

const LIGHT_THEME = {
  background: "#eef3e7", // lab-paper sheet (--background, light)
  foreground: "#223133", // petrol ink (--foreground, light)
  cursor: "#5f8f3a", // racing green — visible on paper
  cursorAccent: "#eef3e7",
  selectionBackground: "#dae7c8",
  ...ANSI,
};

const DARK_THEME = {
  background: "#11201d", // racing green-black (--background, dark)
  foreground: "#d7e4cf", // pale sage ink
  cursor: "#b6e84a", // Aston-F1 lime — pops on the dark ground
  cursorAccent: "#11201d",
  selectionBackground: "#21332f",
  ...ANSI,
};

function pickTheme() {
  const dark =
    typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  return dark ? DARK_THEME : LIGHT_THEME;
}

// Module-level memoization of ghostty-web's WASM init. React's
// StrictMode runs effects twice in dev; without this, we'd call
// `mod.init()` twice in quick succession against the same global
// WASM module — second call can throw or hang. With memoization,
// the first effect kicks off the load and the second awaits the
// same promise.
let ghosttyModulePromise: Promise<typeof import("ghostty-web")> | null = null;
function loadGhostty(): Promise<typeof import("ghostty-web")> {
  if (!ghosttyModulePromise) {
    ghosttyModulePromise = import("ghostty-web")
      .then(async (mod) => {
        await mod.init();
        return mod;
      })
      .catch((error: unknown) => {
        ghosttyModulePromise = null;
        throw error;
      });
  }
  return ghosttyModulePromise;
}

export function TerminalPane(props: TerminalPaneProps) {
  return (
    <ErrorBoundary key={props.sessionId}>
      <TerminalContent {...props} />
    </ErrorBoundary>
  );
}

function TerminalContent({ sessionId, visible = true }: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const visibleRef = useRef(visible);
  // Set by the mount effect while a dropped connection waits for the pane to show.
  const resumeRef = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState<"loading" | "connecting" | "connected" | "closed" | "error">(
    "loading",
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Manual retry starts a new terminal and retry budget.
  const [reconnectKey, setReconnectKey] = useState(0);

  useEffect(() => {
    if (!containerRef.current) return;
    const container = containerRef.current;
    let disposed = false;
    let term: import("ghostty-web").Terminal | null = null;
    let fitAddon: import("ghostty-web").FitAddon | null = null;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let stableTimer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    let opened = false;

    (async () => {
      let mod: typeof import("ghostty-web");
      try {
        mod = await loadGhostty();
      } catch (e) {
        if (!disposed) {
          setStatus("error");
          setErrorMessage(`Failed to load terminal renderer: ${e}`);
        }
        return;
      }
      if (disposed) return;

      // Defensive: StrictMode's first-effect cleanup may have left a
      // canvas behind in the container if `term.dispose()` didn't
      // unmount it. Clear the container before opening the new
      // Terminal so we don't render two stacked canvases.
      while (container.firstChild) {
        container.removeChild(container.firstChild);
      }

      term = new mod.Terminal({
        fontSize: 13,
        fontFamily:
          '"JetBrains Mono Variable", "Berkeley Mono", "SF Mono", ui-monospace, monospace',
        theme: pickTheme(),
        cursorBlink: true,
        scrollback: 5000,
      });

      fitAddon = new mod.FitAddon();
      term.loadAddon(fitAddon);
      term.open(container);
      // Keep the renderer's input caret inside the terminal and out of view.
      const textarea = container.querySelector("textarea");
      if (textarea) textarea.style.caretColor = "transparent";
      try {
        fitAddon.fit();
        fitAddon.observeResize();
      } catch {
        // ignore — fit is best-effort
      }
      // Clear after fitting: the renderer can reuse cells from a previous mount.
      try {
        term.write("\x1b[2J\x1b[3J\x1b[H");
      } catch {
        // ignore
      }

      const connect = () => {
        if (disposed) return;
        setStatus("connecting");
        setErrorMessage(null);
        const wsUrl = apiWsUrl(`/sessions/${encodeURIComponent(sessionId)}/shell`);
        let localWs: WebSocket;
        try {
          localWs = new WebSocket(wsUrl, "tty");
        } catch (error) {
          setStatus("error");
          setErrorMessage(error instanceof Error ? error.message : "Shell connection failed");
          return;
        }
        ws = localWs;
        localWs.binaryType = "arraybuffer";

        localWs.onopen = () => {
          if (disposed || ws !== localWs) return;
          const cols = term?.cols ?? 80;
          const rows = term?.rows ?? 24;
          try {
            localWs.send(JSON.stringify({ AuthToken: "", columns: cols, rows }));
          } catch {
            // ignore — close handler will surface the failure
          }
          // ttyd starts a new shell for each connection, so the old screen
          // stays above a fresh prompt. Mark where the new shell starts.
          if (opened) term?.write("\r\n\x1b[2m[connection restored: new shell]\x1b[0m\r\n");
          opened = true;
          setStatus("connected");
          // A brief open must not reset the budget during a repeated failure.
          stableTimer = setTimeout(() => {
            retries = 0;
          }, 30_000);
        };

        localWs.onmessage = (e) => {
          if (disposed || ws !== localWs || !term) return;
          // ttyd prefixes both text and binary frames with a command byte.
          let bytes: Uint8Array;
          if (typeof e.data === "string") {
            bytes = new TextEncoder().encode(e.data);
          } else if (e.data instanceof ArrayBuffer) {
            bytes = new Uint8Array(e.data);
          } else {
            return;
          }
          if (bytes.length === 0) return;
          const cmd = bytes[0];
          const body = bytes.subarray(1);
          switch (cmd) {
            case SERVER_OUTPUT:
              term.write(body);
              break;
            case SERVER_TITLE:
            case SERVER_PREFERENCES:
              // Title and preferences are deliberately dropped — the
              // dashboard owns the page chrome and we don't honor
              // server-side prefs.
              break;
            default:
              // Unknown command — drop silently rather than corrupt
              // the buffer with a stray prefix byte.
              break;
          }
        };

        localWs.onerror = () => {
          if (!disposed && ws === localWs) {
            setStatus("error");
            setErrorMessage("shell connection error");
          }
        };
        localWs.onclose = (ev) => {
          if (disposed || ws !== localWs) return;
          clearTimeout(stableTimer);
          // Retry transport failures and server restarts, not shell exits or refusals.
          if ([1001, 1005, 1006, 1011, 1012, 1013].includes(ev.code) && retries < 5) {
            const delay = Math.min(500 * 2 ** retries, 8_000);
            retries += 1;
            setStatus("connecting");
            setErrorMessage(null);
            const retryWhenVisible = () => {
              if (visibleRef.current) {
                connect();
              } else {
                resumeRef.current = () => {
                  resumeRef.current = null;
                  connect();
                };
              }
            };
            if (visibleRef.current) retryTimer = setTimeout(retryWhenVisible, delay);
            else retryWhenVisible();
            return;
          }
          const reason =
            ev.reason ||
            (ev.code === 1006 ? "abnormal close (no close frame received)" : `code ${ev.code}`);
          setStatus("closed");
          setErrorMessage(reason);
        };
      };
      connect();

      term.onData((data) => {
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(ttyClient.INPUT + data);
        }
      });
      term.onResize(({ cols, rows }) => {
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(ttyClient.RESIZE + JSON.stringify({ columns: cols, rows }));
        }
      });
    })().catch((error: unknown) => {
      if (!disposed) {
        setStatus("error");
        setErrorMessage(error instanceof Error ? error.message : "Terminal unavailable");
      }
    });

    return () => {
      disposed = true;
      resumeRef.current = null;
      clearTimeout(retryTimer);
      clearTimeout(stableTimer);
      try {
        ws?.close();
      } catch {
        // ignore
      }
      try {
        fitAddon?.dispose?.();
      } catch {
        // ignore
      }
      // dispose() owns the WASM allocation; freeing it separately causes a double free.
      try {
        term?.dispose();
      } catch {
        // ignore
      }
      // The renderer can leave its canvas attached after disposal.
      try {
        while (container.firstChild) {
          container.removeChild(container.firstChild);
        }
      } catch {
        // ignore
      }
    };
  }, [sessionId, reconnectKey]);

  useEffect(() => {
    visibleRef.current = visible;
    if (visible) resumeRef.current?.();
  }, [visible]);

  const caption = status === "loading" ? "loading terminal renderer…" : "opening shell…";
  const message =
    status === "error"
      ? (errorMessage ?? "shell unavailable")
      : `shell connection closed${errorMessage ? ` — ${errorMessage}` : ""}`;

  return (
    <section className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div ref={containerRef} className="absolute inset-0 px-3 py-2" />
        <PaneStatus
          phase={status}
          caption={caption}
          message={message}
          onReconnect={() => {
            setErrorMessage(null);
            setStatus("loading");
            setReconnectKey((k) => k + 1);
          }}
        />
      </div>
    </section>
  );
}
