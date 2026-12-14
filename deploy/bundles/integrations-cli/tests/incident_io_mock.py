"""Loopback incident.io REST fixture. All state is local to one server."""

from __future__ import annotations

import argparse
import json
import re
import ssl
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlsplit

from incident_io_records import (
    START,
    TIMESTAMPS,
    Query,
    Records,
    invalid,
    page,
    timestamp,
)

ACTOR = {"api_key": {"id": "K1", "name": "Fixture writer"}}
READ = "Bearer mock-read"
WRITE = "Bearer mock-write"


def error(status: int, kind: str) -> tuple[int, dict]:
    return status, {
        "type": kind, "status": status, "request_id": "request-fixture",
        "errors": [{"code": kind, "message": kind.replace("_", " ").capitalize()}],
    }


def incident(number: int, name: str, status: dict, severity: dict,
             mode: str = "standard", visibility: str = "public") -> dict:
    return {
        "id": f"I{number}", "reference": f"INC-{number}", "name": name,
        "incident_status": status, "severity": severity, "mode": mode,
        "visibility": visibility, "creator": ACTOR, "team_ids": [],
        "incident_role_assignments": [], "custom_field_entries": [],
        "slack_team_id": "T1", "slack_channel_id": f"C{number}",
        "last_activity_at": START, **TIMESTAMPS,
    }


def matches_incident(row: dict, query: Query) -> bool:
    matches = []
    if "mode[one_of]" in query:
        matches.append(row["mode"] in query["mode[one_of]"])
    elif row["mode"] not in ("standard", "retrospective"):
        # The default scope still excludes test and tutorial incidents with "any".
        return False
    for key, value in (
        ("status_category", row["incident_status"]["category"]),
        ("status", row["incident_status"]["id"]),
        ("severity", row["severity"]["id"]),
    ):
        if include := query.get(f"{key}[one_of]"):
            matches.append(value in include)
        if exclude := query.get(f"{key}[not_in]"):
            matches.append(value not in exclude)
    combine = any if query.get("filter_mode") == ["any"] else all
    return not matches or combine(matches)


class IncidentServer(HTTPServer):
    """Handle one request at a time so mutations and retries are atomic."""

    def __init__(self, port: int = 0):
        self.calls = []
        self.drop_next_response = False
        self.records = Records()
        live, triage, _ = self.records.statuses
        minor = self.records.severities[0]
        self.incidents = [
            incident(1, "Service outage", live, minor),
            incident(2, "Slow requests", triage, minor),
            incident(3, "Practice incident", live, minor, mode="test"),
            incident(4, "Restricted", live, minor, visibility="private"),
        ]
        self.updates = [{
            "id": "IU1", "incident_id": "I1", "message": "Investigating",
            "new_incident_status": live, "updater": ACTOR, "created_at": START,
        }]
        self.replays = {}
        super().__init__(("127.0.0.1", port), Handler)

    def find(self, ref: str) -> dict | None:
        return next((row for row in self.incidents
                     if row["visibility"] == "public"
                     and ref in (row["id"], row["reference"].removeprefix("INC-"))), None)

    def read(self, path: str, query: Query, writer: bool) -> tuple[int, dict]:
        if path == "/v1/identity":
            roles = ["viewer", "catalog_viewer", "on_call_viewer"]
            if writer:
                roles.extend(["incident_creator", "incident_editor", "escalation_creator"])
            return 200, {"identity": {
                "name": "Fixture writer" if writer else "Fixture reader",
                "roles": roles,
                "teams": [], "team_roles": [], "dashboard_url": "https://incident.example.invalid",
            }}
        if path == "/v2/incidents":
            if query.get("filter_mode", ["all"]) not in (["all"], ["any"]):
                return invalid("filter_mode")
            rows = [row for row in self.incidents
                    if row["visibility"] == "public" and matches_incident(row, query)]
            return page("incidents", rows, query, 500, include_total=True)
        if path.startswith("/v2/incidents/"):
            row = self.find(path.removeprefix("/v2/incidents/"))
            return (200, {"incident": row}) if row else error(404, "not_found")
        if path == "/v2/incident_updates":
            ids = query.get("incident_id")
            rows = [u for u in self.updates if ids is None or u["incident_id"] in ids]
            return page("incident_updates", rows, query, 250)
        return self.records.get(path, query) or error(404, "not_found")

    def write(self, path: str, body: dict) -> tuple[int, dict | None]:
        if path in ("/v2/incidents", "/v2/incident_updates"):
            key = body.get("idempotency_key")
            if not isinstance(key, str) or not key:
                return invalid("idempotency_key")
            retry = (path, key)
            if retry not in self.replays:
                result = self.change(path, body)
                if result[0] >= 400:
                    return result
                # An edit after creation must not change the original response.
                self.replays[retry] = deepcopy(result)
            return self.replays[retry]
        if match := re.fullmatch(r"/v2/incidents/([^/]+)/actions/edit", path):
            if (set(body) != {"incident", "notify_incident_channel"}
                    or not isinstance(body["notify_incident_channel"], bool)
                    or not isinstance(body["incident"], dict)):
                return invalid("incident")
            return self.change(path, body["incident"], match[1])
        if match := re.fullmatch(r"/v3/escalations/([^/]+)/actions/respond", path):
            escalation = next((e for e in self.records.escalations if e["id"] == match[1]), None)
            if not escalation:
                return error(404, "not_found")
            details = body.get("snooze_details")
            if body.keys() - {"response", "snooze_details"}:
                return invalid("response")
            if "snooze_details" in body:
                if (not isinstance(details, dict) or details.keys() - {"snooze_until", "reason"}
                        or not isinstance(details.get("reason", ""), str)):
                    return invalid("snooze_details")
                try:
                    timestamp(details.get("snooze_until"))
                except (TypeError, ValueError):
                    return invalid("snooze_until")
            # Only a person can decline ("nack"). The fixture uses a service key.
            if body.get("response") == "ack":
                escalation["status"] = "acked"
            elif body.get("response") == "snooze" and details:
                escalation["status"] = "snoozed"
            else:
                return invalid("response")
            return 200, None
        return error(404, "not_found")

    def change(self, path: str, body: dict, ref: str = "") -> tuple[int, dict]:
        create = path == "/v2/incidents"
        update = path == "/v2/incident_updates"
        # Reject options the fixture cannot model instead of silently dropping them.
        fields = {"name", "summary", "severity_id", "incident_status_id"}
        if create:
            fields.update({"idempotency_key", "visibility", "mode"})
        if update:
            fields = {"idempotency_key", "incident_id", "message", "to_severity_id", "to_incident_status_id"}
        if body.keys() - fields:
            return invalid("unsupported fixture field")
        if create:
            if body.get("visibility") not in ("public", "private"):
                return invalid("visibility")
            if body.get("mode", "standard") not in ("standard", "retrospective", "test", "tutorial"):
                return invalid("mode")
            row = incident(len(self.incidents) + 1, "New incident", self.records.statuses[0],
                           self.records.severities[0], body.get("mode", "standard"), body["visibility"])
        else:
            if update:
                ref = body.get("incident_id")
                if not isinstance(body.get("message", ""), str):
                    return invalid("message")
                if not isinstance(ref, str) or not ref:
                    return invalid("incident_id")
                if not any(body.get(k) for k in ("message", "to_incident_status_id", "to_severity_id")):
                    return invalid("incident_update")
            row = self.find(ref)
            if not row:
                return error(404, "not_found")

        # Validate the entire change before editing any shared record.
        changes = {}
        for field, options in (("incident_status", self.records.statuses), ("severity", self.records.severities)):
            key = ("to_" if update else "") + field + "_id"
            if key in body:
                selected = next((item for item in options if item["id"] == body[key]), None)
                if not selected:
                    return invalid(key)
                changes[field] = selected
        if update:
            entry = {
                "id": f"IU{len(self.updates) + 1}", "incident_id": row["id"],
                "new_incident_status": changes.get("incident_status", row["incident_status"]),
                "new_severity": changes.get("severity", row["severity"]),
                "message": body.get("message", ""), "updater": ACTOR, "created_at": START,
            }
            row.update(changes)
            self.updates.append(entry)
            return 201, {"incident_update": entry}
        for key in ("name", "summary"):
            if key in body:
                if not isinstance(body[key], str):
                    return invalid(key)
                changes[key] = body[key]
        row.update(changes)
        if create:
            self.incidents.append(row)
        return 200, {"incident": row}


class Handler(BaseHTTPRequestHandler):
    server: IncidentServer
    timeout = 5

    def log_message(self, _format: str, *_args: object) -> None:
        pass

    def respond(self, status: int, payload: dict | None) -> None:
        if self.server.drop_next_response:
            self.server.drop_next_response = False
            self.close_connection = True
            return
        data = json.dumps(payload).encode() if payload is not None else b""
        self.send_response(status)
        if data:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        auth = self.headers.get("Authorization")
        if auth not in (READ, WRITE):
            return self.respond(*error(401, "authentication_error"))
        url = urlsplit(self.path)
        fields = parse_qs(url.query, keep_blank_values=True)
        self.server.calls.append(("GET", url.path, fields))
        self.respond(*self.server.read(url.path, fields, auth == WRITE))

    def do_POST(self) -> None:
        auth = self.headers.get("Authorization")
        if auth != WRITE:
            if auth == READ:
                return self.respond(*error(403, "resource_forbidden"))
            return self.respond(*error(401, "authentication_error"))
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1_048_576 or self.headers.get_content_type() != "application/json":
                return self.respond(*error(400, "invalid_request_error"))
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                return self.respond(*error(400, "invalid_request_error"))
        except ValueError:
            return self.respond(*error(400, "invalid_request_error"))
        path = urlsplit(self.path).path
        self.server.calls.append(("POST", path, body))
        self.respond(*self.server.write(path, body))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=0, help="Loopback port (default: choose a free port)")
    parser.add_argument("--cert", help="PEM certificate for a local HTTPS test")
    parser.add_argument("--key", help="PEM private key for the test certificate")
    args = parser.parse_args()
    if bool(args.cert) != bool(args.key):
        parser.error("Supply both --cert and --key for HTTPS")
    with IncidentServer(args.port) as server:
        if args.cert:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(args.cert, args.key)
            server.socket = context.wrap_socket(server.socket, server_side=True)
        scheme = "https" if args.cert else "http"
        print(f"{scheme}://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
