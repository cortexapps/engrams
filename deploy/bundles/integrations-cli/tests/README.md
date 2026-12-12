# Test the incident.io connector

Run these commands from the repository root. The tests use Python 3.9 or
later, a POSIX shell, and curl with the `%{errormsg}` write-out variable.

```sh
python3 -m unittest discover -s deploy/bundles/integrations-cli/tests -p 'test_incident_io.py' -v
```

Each test starts a fresh server with the same synthetic records. It runs
the bundled `bin/inc` script. A temporary curl wrapper checks the guest
placeholder and the exact API host, substitutes a fixture key, and routes
the call to loopback. Real curl encodes the query fields and sends the
request. The tests use no provider account. They exercise the CLI and
fixture behavior. Run the connector policy tests separately to verify the
profile grants. A guest proxy test is still needed to verify key injection.

## Run the API by itself

```sh
python3 deploy/bundles/integrations-cli/tests/incident_io_mock.py --port 8901
```

The server listens only on `127.0.0.1`. Omit `--port` to have the operating
system choose a free port. The server prints its URL. Use another terminal
for the following examples.

```sh
base=http://127.0.0.1:8901
curl -fsS -H 'Authorization: Bearer mock-read' "$base/v1/identity"
curl -fsS -H 'Authorization: Bearer mock-read' "$base/v2/incidents?page_size=1"
curl -fsS -H 'Authorization: Bearer mock-write' -H 'Content-Type: application/json' \
  --data '{"incident_id":"I1","idempotency_key":"demo-1","message":"Recovered","to_incident_status_id":"ST3"}' \
  "$base/v2/incident_updates"
curl -fsS -H 'Authorization: Bearer mock-read' "$base/v2/incidents/1"
```

Use only the synthetic keys above. The read key rejects writes. The write
key can also create, edit, post an update, acknowledge, and snooze. Both
keys exclude existing private incidents. Use Ctrl+C to stop the server.
Restart it to discard all changes. The fixture rejects unsupported write
fields. It models names, summaries, severity and status changes, simple
incident creation, updates, and escalation responses. It does not model
custom fields or organization-specific transition rules.

| Fixture | Expected result |
| --- | --- |
| Incidents | `I1` is live and `I2` is in triage. The default list excludes test incident `I3` and private incident `I4`. |
| Incident history | `I1` has an alert, a timeline item, an update, follow-up `F1`, and post-mortem `P1`. |
| On-call | For 1 January 2026 UTC, schedule `S1` assigns `U1`. An override puts `U2` on call. The next day is on a second page. Escalation `E1` uses the high-urgency branch of path `EP1`. |
| Catalog | Type `CT1` has service entry `CE1`. The owner is `U2`. |

For local HTTPS, pass `--cert` and `--key` with a test certificate and
its PEM key. For an isolated egress proxy test, use a certificate for
`api.incident.io`, trust the test CA only in that proxy, and map
`api.incident.io` to the loopback listener with the test resolver. The
production `inc` executable always targets the provider host.

## Compare the fixture with the provider schema

The optional check uses `uv` and a local copy of the provider's public
OpenAPI file. The normal test suite runs offline. To refresh the schema
and check the responses, run the following commands.

```sh
(
  set -e
  schema=$(mktemp)
  trap 'rm -f "$schema"' EXIT
  curl -fsS https://api.incident.io/v1/openapiV3.json -o "$schema"
  uv run deploy/bundles/integrations-cli/tests/check_incident_io.py "$schema"
)
```

For successful CLI calls, the check validates the query fields or JSON
request body, response status and response body. It rejects deprecated
operations and compares the tested method and path pairs with the
connector seed, including the administrator's identity check. It does
not validate live permissions, every filter or mutation option, workflows,
notifications, or Investigation findings.
