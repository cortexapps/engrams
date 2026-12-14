from __future__ import annotations

import json
import os
import pathlib
import shlex
import shutil
import subprocess
import tempfile
import threading
import unittest

from incident_io_mock import Handler, IncidentServer

SOURCE_BIN = pathlib.Path(__file__).resolve().parents[1] / "bin" / "inc"


class IncidentIoCliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.assertTrue(os.access(SOURCE_BIN, os.X_OK), f"Missing executable: {SOURCE_BIN}")
        self.server = IncidentServer()
        self.addCleanup(self.server.server_close)
        thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)

        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        directory = pathlib.Path(temp.name)
        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": str(directory),
            "INCIDENT_API_KEY": "x-engrams-managed",
            "FIXTURE_URL": f"http://127.0.0.1:{self.server.server_port}",
            "FIXTURE_KEY": "mock-read",
        }
        self.install_curl_fixture(directory)

    def install_curl_fixture(self, directory: pathlib.Path) -> None:
        # Require the guest placeholder and the fixed API URL. Only the test
        # process can replace them. Real curl handles encoding, stdin and errors.
        curl = shutil.which("curl")
        self.assertIsNotNone(curl)
        shim = directory / "curl"
        shim.write_text(
            """#!/bin/sh
count=$#
auth=0
while [ "$count" -gt 0 ]; do
    arg=$1
    shift
    case "$arg" in
        "Authorization: Bearer x-engrams-managed")
            arg="Authorization: Bearer $FIXTURE_KEY"
            auth=1
            ;;
        https://api.incident.io/*)
            [ "$count" -eq 1 ] && [ "$auth" -eq 1 ] || exit 97
            exec CURL_BIN "$@" --proto '=http' "$FIXTURE_URL/${arg#https://api.incident.io/}"
            ;;
        *://*) exit 97 ;;
    esac
    set -- "$@" "$arg"
    count=$((count - 1))
done
exit 97
""".replace("CURL_BIN", shlex.quote(curl))
        )
        shim.chmod(0o755)
        self.env["PATH"] = f"{directory}:{self.env['PATH']}"

    def run_inc(self, *args: str, body: dict | str | None = None) -> subprocess.CompletedProcess:
        return subprocess.run(
            [str(SOURCE_BIN), "api", *args],
            env=self.env,
            input=json.dumps(body) if isinstance(body, dict) else body,
            check=False,
            capture_output=True,
            text=True,
            timeout=5,
        )

    def get(self, path: str, *fields: str) -> dict:
        result = self.run_inc("GET", path, *(a for f in fields for a in ("--field", f)))
        self.assertEqual(result.returncode, 0, (result.stderr, result.stdout))
        return json.loads(result.stdout)

    def post(self, path: str, body: dict) -> dict | None:
        result = self.run_inc("POST", path, "--input", "-", body=body)
        self.assertEqual(result.returncode, 0, (result.stderr, result.stdout))
        return json.loads(result.stdout) if result.stdout else None

    def assert_error(self, response: subprocess.CompletedProcess, status: int) -> None:
        self.assertEqual(response.returncode, 22, response.stderr)
        error = json.loads(response.stdout)
        self.assertEqual(error["status"], status)
        self.assertTrue(error["request_id"])
        self.assertTrue(error["errors"][0]["code"])
        self.assertTrue(error["errors"][0]["message"])
        self.assertNotIn(self.env["FIXTURE_KEY"], response.stdout)

    def test_identity_rejects_the_placeholder_and_unknown_keys(self) -> None:
        self.assertCountEqual(self.get("/v1/identity")["identity"]["roles"],
                              ["viewer", "catalog_viewer", "on_call_viewer"])
        self.env["FIXTURE_KEY"] = "mock-write"
        self.assertIn("incident_creator", self.get("/v1/identity")["identity"]["roles"])
        for key in ("x-engrams-managed", "invalid"):
            self.env["FIXTURE_KEY"] = key
            self.assert_error(self.run_inc("GET", "/v1/identity"), 401)

    def test_incident_list_filters_are_encoded_and_keep_repeated_values(self) -> None:
        result = self.get("/v2/incidents", "status_category[one_of]=live",
                          "status_category[one_of]=triage", "page_size=2")
        self.assertEqual([i["id"] for i in result["incidents"]], ["I1", "I2"])
        self.assertEqual(self.server.calls, [(
            "GET", "/v2/incidents",
            {"status_category[one_of]": ["live", "triage"], "page_size": ["2"]},
        )])
        live = self.get("/v2/incidents", "status_category[one_of]=live")
        self.assertEqual([i["id"] for i in live["incidents"]], ["I1"])
        tests = self.get("/v2/incidents", "mode[one_of]=test")
        self.assertEqual([i["id"] for i in tests["incidents"]], ["I3"])

    def test_incident_filter_mode_combines_filters_before_pagination(self) -> None:
        path = "/v2/incidents"
        filters = ("status_category[one_of]=live", "status[one_of]=ST2")
        self.assertEqual(self.get(path, *filters)["incidents"], [])
        self.assertEqual(self.get(path, *filters, "filter_mode=all")["incidents"], [])

        fields = (*filters, "filter_mode=any", "page_size=1")
        first = self.get(path, *fields)
        self.assertEqual([i["id"] for i in first["incidents"]], ["I1"])
        self.assertEqual(first["pagination_meta"]["total_record_count"], 2)
        second = self.get(path, *fields, f"after={first['pagination_meta']['after']}")
        self.assertEqual([i["id"] for i in second["incidents"]], ["I2"])
        self.assertNotIn("after", second["pagination_meta"])

    def test_any_returns_each_public_match_once(self) -> None:
        path = "/v2/incidents"
        default = self.get(path, "filter_mode=any")
        self.assertEqual([i["id"] for i in default["incidents"]], ["I1", "I2"])
        matches = self.get(path, "filter_mode=any", "mode[one_of]=test",
                           "status[not_in]=ST1", "status_category[one_of]=triage")
        self.assertEqual([i["id"] for i in matches["incidents"]], ["I2", "I3"])

    def test_pagination_and_lookup_by_id_or_number(self) -> None:
        first = self.get("/v2/incidents", "page_size=1")
        self.assertEqual(first["pagination_meta"]["total_record_count"], 2)
        self.assertEqual(len(first["incidents"]), 1)
        after = first["pagination_meta"]["after"]
        second = self.get("/v2/incidents", "page_size=1", f"after={after}")
        self.assertEqual([i["id"] for i in second["incidents"]], ["I2"])
        self.assertNotIn("after", second["pagination_meta"])
        for ref in ("I1", "1"):
            self.assertEqual(self.get(f"/v2/incidents/{ref}")["incident"], first["incidents"][0])

    def test_private_missing_and_unlisted_routes(self) -> None:
        for path in ("/v2/incidents/I4", "/v2/incidents/4", "/v2/incidents/unknown",
                     "/v2/incidents/I1/extra", "/v2/incidents_other"):
            with self.subTest(path=path):
                self.assert_error(self.run_inc("GET", path), 404)

    def test_non_success_http_status_keeps_body_without_redirects_or_retries(self) -> None:
        self.env["FIXTURE_KEY"] = "mock-write"
        calls = []

        class Upstream(Handler):
            def do_GET(self) -> None:
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                calls.append((self.command, self.path))
                self.send_response(status)
                if status in (302, 307):
                    self.send_header("Location", "/unexpected")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            do_POST = do_GET

        self.server.RequestHandlerClass = Upstream
        for status, payload in [(302, b"Moved"), (307, b""), (429, b'{"error":"slow down"}'), (503, b"Busy")]:
            with self.subTest(status=status):
                calls.clear()
                if status == 302:
                    method, path = "GET", "/v2/incidents"
                    result = self.run_inc(method, path)
                else:
                    method, path = "POST", "/v3/escalations/E1/actions/respond"
                    result = self.run_inc(method, path, "--input", "-", body={"response": "ack"})
                self.assertEqual(calls, [(method, path)])
                self.assertEqual(result.returncode, 22)
                self.assertEqual(result.stdout, payload.decode())
                self.assertIn(str(status), result.stderr)

    def test_provider_error_returns_body_and_failure(self) -> None:
        for field in ("page_size=0", "page_size=x", "page_size=501", "after=unknown", "filter_mode=bad"):
            with self.subTest(field=field):
                self.assert_error(self.run_inc("GET", "/v2/incidents", "--field", field), 422)

    def test_required_fields_and_on_call_window(self) -> None:
        for path in ("/v2/schedule_entries", "/v3/catalog_entries",
                     "/v2/incident_alerts", "/v2/incident_timeline_items"):
            with self.subTest(path=path):
                self.assert_error(self.run_inc("GET", path), 422)
        entries = self.get("/v2/schedule_entries", "schedule_id=S1",
                           "entry_window_start=2026-01-03T00:00:00Z",
                           "entry_window_end=2026-01-04T00:00:00Z")
        self.assertEqual(entries["schedule_entries"]["final"], [])

    def test_catalog_owner_and_effective_responder_are_linked(self) -> None:
        entry = self.get("/v3/catalog_entries/CE1")
        owner = entry["catalog_entry"]["attribute_values"]["CA1"]["value"]["literal"]
        self.assertEqual(self.get(f"/v2/users/{owner}")["user"]["id"], "U2")
        path = self.get("/v3/escalation_paths/EP1")["escalation_path"]
        self.assertEqual(path["current_responders"][0]["id"], owner)

    def test_schedule_entries_preserve_scheduled_and_final(self) -> None:
        page = self.get("/v2/schedule_entries", "schedule_id=S1",
                        "entry_window_start=2026-01-01T00:00:00+00:00",
                        "entry_window_end=2026-01-02T00:00:00+00:00")
        self.assertNotIn("pagination_meta", page)
        entries = page["schedule_entries"]
        self.assertEqual(entries["scheduled"][0]["user"]["id"], "U1")
        self.assertEqual(entries["final"][0]["user"]["id"], "U2")
        self.assertEqual(self.server.calls, [(
            "GET", "/v2/schedule_entries",
            {
                "schedule_id": ["S1"],
                "entry_window_start": ["2026-01-01T00:00:00+00:00"],
                "entry_window_end": ["2026-01-02T00:00:00+00:00"],
            },
        )])

    def test_schedule_entries_continue_with_the_opaque_window_start(self) -> None:
        from urllib.parse import parse_qs, urlsplit

        path = "/v2/schedule_entries"
        end = "2026-01-03T00:00:00+00:00"
        first = self.get(path, "schedule_id=S1", "entry_window_start=2026-01-01T00:00:00Z",
                         f"entry_window_end={end}")
        self.assertEqual([entry["user"]["id"] for entry in first["schedule_entries"]["final"]], ["U2"])
        meta = first["pagination_meta"]
        cursor = meta["after"]
        next_page = urlsplit(meta["after_url"])
        self.assertEqual((next_page.scheme, next_page.netloc, next_page.path),
                         ("https", "api.incident.io", path))
        next_query = {"schedule_id": ["S1"], "entry_window_start": [cursor], "entry_window_end": [end]}
        self.assertEqual(parse_qs(next_page.query), next_query)

        second = self.get(path, "schedule_id=S1", f"entry_window_start={cursor}", f"entry_window_end={end}")
        self.assertEqual(self.server.calls[-1], ("GET", path, next_query))
        entries = second["schedule_entries"]
        self.assertEqual(entries["scheduled"], entries["final"])
        self.assertEqual(entries["overrides"], [])
        self.assertEqual([entry["user"]["id"] for entry in entries["final"]], ["U1"])
        self.assertNotIn("pagination_meta", second)

        for start, limit in (("unknown+cursor/=", end), (cursor, "2026-01-02T00:00:00Z")):
            with self.subTest(start=start, end=limit):
                self.assert_error(self.run_inc(
                    "GET", path, "--field", "schedule_id=S1",
                    "--field", f"entry_window_start={start}", "--field", f"entry_window_end={limit}",
                ), 422)

    def test_related_list_and_detail_routes_return_the_same_record(self) -> None:
        cases = [
            ("/v1/severities", "severities", "severity", "SV1", []),
            ("/v1/incident_statuses", "incident_statuses", "incident_status", "ST1", []),
            ("/v2/schedules", "schedules", "schedule", "S1", []),
            ("/v3/escalations", "escalations", "escalation", "E1", []),
            ("/v3/escalation_paths", "escalation_paths", "escalation_path", "EP1", []),
            ("/v2/users", "users", "user", "U2", []),
            ("/v3/catalog_types", "catalog_types", "catalog_type", "CT1", []),
            ("/v3/catalog_entries", "catalog_entries", "catalog_entry", "CE1",
             ["catalog_type_id=CT1", "page_size=10"]),
            ("/v3/follow_ups", "follow_ups", "follow_up", "F1", ["incident_id=I1"]),
            ("/v1/postmortem_documents", "postmortem_documents", "postmortem_document", "P1",
             ["incident_id=I1"]),
        ]
        for path, plural, singular, record_id, fields in cases:
            with self.subTest(path=path):
                records = self.get(path, *fields)[plural]
                detail = self.get(f"{path}/{record_id}")[singular]
                self.assertEqual(detail["id"], record_id)
                self.assertIn(detail, records)

    def test_history_points_to_the_fixture_incident(self) -> None:
        for resource in ("incident_alerts", "incident_timeline_items", "incident_updates"):
            with self.subTest(resource=resource):
                path = f"/v2/{resource}"
                rows = self.get(path, "incident_id=I1", "page_size=10")[resource]
                self.assertTrue(rows)
                self.assertEqual(self.get(path, "incident_id=I2", "page_size=10")[resource], [])
        self.assertTrue(self.get("/v1/postmortem_documents/P1/content")["markdown"])

    def test_read_key_cannot_mutate(self) -> None:
        before = self.get("/v2/incidents")
        for path in ("/v2/incidents", "/v2/incidents/I1/actions/edit",
                     "/v2/incident_updates", "/v3/escalations/E1/actions/respond"):
            with self.subTest(path=path):
                self.assert_error(self.run_inc("POST", path, "--input", "-", body={}), 403)
        self.assertEqual(self.get("/v2/incidents"), before)

    def test_create_edit_update_and_resolve(self) -> None:
        self.env["FIXTURE_KEY"] = "mock-write"
        create = {"idempotency_key": "create-1", "name": "Sample", "visibility": "public", "mode": "test"}
        created = self.post("/v2/incidents", create)["incident"]
        self.assertEqual(self.post("/v2/incidents", create)["incident"], created)
        path = f"/v2/incidents/{created['id']}"
        self.post(path + "/actions/edit", {"incident": {"summary": "Investigating"},
                                           "notify_incident_channel": False})
        self.assertEqual(self.get(path)["incident"]["summary"], "Investigating")
        body = {"incident_id": created["id"], "idempotency_key": "update-1",
                "message": "Recovered", "to_incident_status_id": "ST3"}
        update = self.post("/v2/incident_updates", body)["incident_update"]
        self.assertEqual(update["message"], "Recovered")
        self.assertEqual(self.get(path)["incident"]["incident_status"]["category"], "closed")
        history = self.get("/v2/incident_updates", f"incident_id={created['id']}")
        self.assertEqual(history["incident_updates"], [update])

    def test_invalid_mutations_leave_records_intact(self) -> None:
        self.env["FIXTURE_KEY"] = "mock-write"
        before = self.get("/v2/incidents/I1")
        for payload, status in [("{", 400), ("[]", 400), ({}, 422),
                                ({"incident": {"name": "Change", "incident_status_id": "missing"},
                                  "notify_incident_channel": False}, 422)]:
            self.assert_error(self.run_inc("POST", "/v2/incidents/I1/actions/edit",
                                           "--input", "-", body=payload), status)
        self.assertEqual(self.get("/v2/incidents/I1"), before)

    def test_unsupported_or_malformed_writes_cannot_look_successful(self) -> None:
        self.env["FIXTURE_KEY"] = "mock-write"
        path = "/v3/escalations/E1/actions/respond"
        before = self.get("/v2/incidents/I1")
        for route, body in [
            ("/v2/incidents", {"idempotency_key": "invalid", "visibility": "public", "incident_type_id": []}),
            ("/v2/incidents/I1/actions/edit", {"incident": {"name": "Changed", "call_url": 42},
                                               "notify_incident_channel": False}),
            ("/v2/incident_updates", {"incident_id": ["I1"], "idempotency_key": "invalid", "message": "Test"}),
            (path, {"response": "ack", "snooze_details": {}}),
            (path, {"response": "snooze", "snooze_details": {"snooze_until": "2026-01-01T02:00:00Z",
                                                            "reason": True}}),
        ]:
            with self.subTest(route=route, body=body):
                self.assert_error(self.run_inc("POST", route, "--input", "-", body=body), 422)
        self.assertEqual(self.get("/v2/incidents/I1"), before)
        self.assertEqual(len(self.get("/v2/incidents")["incidents"]), 2)
        self.assertEqual(self.get("/v3/escalations/E1")["escalation"]["status"], "triggered")

    def test_lost_mutation_response_does_not_retry(self) -> None:
        self.env["FIXTURE_KEY"] = "mock-write"
        self.server.drop_next_response = True
        body = {"incident_id": "I1", "idempotency_key": "update-1", "message": "Update"}
        result = self.run_inc("POST", "/v2/incident_updates", "--input", "-", body=body)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.server.calls, [("POST", "/v2/incident_updates", body)])
        # A deliberate retry with the same key recovers the committed result.
        update = self.post("/v2/incident_updates", body)["incident_update"]
        history = self.get("/v2/incident_updates", "incident_id=I1")["incident_updates"]
        self.assertEqual([row for row in history if row["message"] == "Update"], [update])

    def test_invalid_update_body_does_not_add_history(self) -> None:
        self.env["FIXTURE_KEY"] = "mock-write"
        before = self.get("/v2/incident_updates")
        body = {"incident_id": "I1", "idempotency_key": "bad", "message": {"invalid": 1}}
        self.assert_error(self.run_inc("POST", "/v2/incident_updates", "--input", "-", body=body), 422)
        self.assertEqual(self.get("/v2/incident_updates"), before)

    def test_a_created_private_incident_is_not_readable(self) -> None:
        self.env["FIXTURE_KEY"] = "mock-write"
        body = {"idempotency_key": "private-1", "visibility": "private"}
        created = self.post("/v2/incidents", body)["incident"]
        self.assertEqual(created["visibility"], "private")
        self.assert_error(self.run_inc("GET", f"/v2/incidents/{created['id']}"), 404)
        self.assertNotIn(created, self.get("/v2/incidents")["incidents"])

    def test_escalation_urgency_selects_the_on_call_branch(self) -> None:
        escalation = self.get("/v3/escalations/E1")["escalation"]
        urgency_id = escalation["urgency"]["id"]
        self.assertEqual(self.get("/v3/escalations", f"urgency[one_of]={urgency_id}")["escalations"],
                         [escalation])
        self.assertEqual(self.get("/v3/escalations", f"urgency[not_in]={urgency_id}")["escalations"], [])
        path = self.get("/v3/escalation_paths")["escalation_paths"][0]
        self.assertEqual(path["id"], escalation["escalation_path_id"])
        branch = path["path"][0]["if_else"]
        condition = branch["conditions"][0]
        self.assertEqual(condition["subject"]["reference"], "escalation.urgency")
        self.assertEqual(condition["param_bindings"][0]["array_value"], [{"literal": urgency_id}])
        target = branch["then_path"][0]["level"]["targets"][0]
        self.assertEqual((target["id"], target["interruption_level"]), ("S1", "high"))

    def test_service_key_cannot_decline_an_escalation(self) -> None:
        self.env["FIXTURE_KEY"] = "mock-write"
        path = "/v3/escalations/E1/actions/respond"
        self.assert_error(self.run_inc("POST", path, "--input", "-", body={"response": "nack"}), 422)
        self.assertEqual(self.get("/v3/escalations/E1")["escalation"]["status"], "triggered")

    def test_service_key_can_snooze_and_acknowledge(self) -> None:
        self.env["FIXTURE_KEY"] = "mock-write"
        path = "/v3/escalations/E1/actions/respond"
        for response in ({"response": "unsupported"}, {"response": "snooze"},
                         {"response": "snooze", "snooze_details": {"snooze_until": "bad"}}):
            self.assert_error(self.run_inc("POST", path, "--input", "-", body=response), 422)
        self.assertEqual(self.get("/v3/escalations/E1")["escalation"]["status"], "triggered")
        self.assertIsNone(self.post(path, {"response": "snooze", "snooze_details": {
            "snooze_until": "2026-01-01T02:00:00Z"}}))
        self.assertEqual(self.get("/v3/escalations/E1")["escalation"]["status"], "snoozed")
        self.assertIsNone(self.post(path, {"response": "ack"}))
        self.assertEqual(self.get("/v3/escalations/E1")["escalation"]["status"], "acked")


if __name__ == "__main__":
    unittest.main()
