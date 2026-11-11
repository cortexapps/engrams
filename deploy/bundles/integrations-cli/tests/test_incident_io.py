from __future__ import annotations

import json
import os
import pathlib
import shlex
import shutil
import socket
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit


SOURCE_BIN = pathlib.Path(__file__).resolve().parents[1] / "bin" / "inc"
PLACEHOLDER = "x-engrams-managed"
ENTRY_WINDOW = {
    "start_at": "2026-01-01T00:00:00Z",
    "end_at": "2026-01-02T00:00:00Z",
}
SCHEDULE_ENTRIES = {
    "schedule_entries": {
        "scheduled": [{**ENTRY_WINDOW, "user": {"id": "U1", "name": "User One", "role": "responder"}}],
        "overrides": [],
        "final": [{**ENTRY_WINDOW, "user": {"id": "U2", "name": "User Two", "role": "responder"}}],
    },
}
PROVIDER_ERROR = {
    "type": "validation_error",
    "status": 422,
    "request_id": "request-1",
    "errors": [{"code": "invalid_filter", "message": "Invalid filter"}],
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, _format: str, *_args: object) -> None:
        pass

    def respond(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        path = urlsplit(self.path)
        self.server.calls.append(
            (self.command, path.path, parse_qs(path.query), self.headers.get("Authorization"))
        )
        if path.path == "/v2/schedule_entries":
            self.respond(200, SCHEDULE_ENTRIES)
        elif path.path == "/v2/incidents":
            self.respond(200, {"incidents": []})
        else:
            self.respond(422, PROVIDER_ERROR)

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append(
            (self.command, self.path, body, self.headers.get("Authorization"))
        )
        # Simulate a lost response after the provider has received the mutation.
        self.connection.shutdown(socket.SHUT_WR)
        self.close_connection = True


class IncidentIoCliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.bin = pathlib.Path(os.environ.get("ENGRAM_INC_TEST_BIN", SOURCE_BIN)).resolve()
        self.assertTrue(os.access(self.bin, os.X_OK), f"Missing executable: {self.bin}")
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.calls = []
        self.addCleanup(self.server.server_close)
        thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)

        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        directory = pathlib.Path(temp.name)
        host, port = self.server.server_address
        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": str(directory),
            "INCIDENT_API_KEY": PLACEHOLDER,
            "INCIDENT_API_URL": f"http://{host}:{port}",
        }
        if "ENGRAM_INC_TEST_BIN" not in os.environ:
            self.install_curl_fixture(directory)

    def install_curl_fixture(self, directory: pathlib.Path) -> None:
        # Route only the fixed production URL to the loopback fixture. The
        # wrapper still uses real curl for query encoding, stdin, and errors.
        curl = shutil.which("curl")
        self.assertIsNotNone(curl)
        shim = directory / "curl"
        shim.write_text(
            """#!/bin/sh
count=$#
matched=0
while [ "$count" -gt 0 ]; do
    arg=$1
    shift
    case "$arg" in
        https://api.incident.io/*)
            arg="$INCIDENT_API_URL/${arg#https://api.incident.io/}"
            matched=1
            ;;
    esac
    set -- "$@" "$arg"
    count=$((count - 1))
done
[ "$matched" -eq 1 ] || exit 97
exec CURL_BIN "$@"
""".replace("CURL_BIN", shlex.quote(curl))
        )
        shim.chmod(0o755)
        self.env["PATH"] = f"{directory}:{self.env['PATH']}"

    def run_inc(self, *args: str, body: dict | None = None) -> subprocess.CompletedProcess:
        return subprocess.run(
            [str(self.bin), "api", *args],
            env=self.env,
            input=None if body is None else json.dumps(body),
            capture_output=True,
            text=True,
            timeout=5,
        )

    def test_incident_list_filters_are_encoded_and_keep_repeated_values(self) -> None:
        result = self.run_inc(
            "GET", "/v2/incidents",
            "--field", "status[one_of]=triage + live",
            "--field", "status[one_of]=resolved",
            "--field", "page_size=2",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["incidents"], [])
        self.assertEqual(self.server.calls, [(
            "GET", "/v2/incidents",
            {"status[one_of]": ["triage + live", "resolved"], "page_size": ["2"]},
            f"Bearer {PLACEHOLDER}",
        )])

    def test_schedule_entries_preserve_scheduled_and_final(self) -> None:
        result = self.run_inc(
            "GET", "/v2/schedule_entries",
            "--field", "schedule_id=S1",
            "--field", "entry_window_start=2026-01-01T00:00:00+00:00",
            "--field", "entry_window_end=2026-01-02T00:00:00+00:00",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), SCHEDULE_ENTRIES)
        self.assertEqual(self.server.calls, [(
            "GET", "/v2/schedule_entries",
            {
                "schedule_id": ["S1"],
                "entry_window_start": ["2026-01-01T00:00:00+00:00"],
                "entry_window_end": ["2026-01-02T00:00:00+00:00"],
            },
            f"Bearer {PLACEHOLDER}",
        )])

    def test_provider_error_returns_body_and_failure(self) -> None:
        result = self.run_inc("GET", "/v2/incidents/I1")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout), PROVIDER_ERROR)

    def test_lost_mutation_response_does_not_retry(self) -> None:
        body = {"incident_id": "I1", "idempotency_key": "update-1", "message": "Update"}
        result = self.run_inc("POST", "/v2/incident_updates", "--input", "-", body=body)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.server.calls, [(
            "POST", "/v2/incident_updates", body, f"Bearer {PLACEHOLDER}",
        )])


if __name__ == "__main__":
    unittest.main()
