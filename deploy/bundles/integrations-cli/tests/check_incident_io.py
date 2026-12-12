# /// script
# requires-python = ">=3.10"
# dependencies = ["openapi-schema-validator>=0.6,<0.8"]
# ///
"""Compare successful CLI test responses with a local incident.io OpenAPI file."""

import argparse
import json
import re
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from incident_io_mock import Handler
from openapi_schema_validator import OAS30Validator
from test_incident_io import IncidentIoCliTest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("schema", type=Path)
    spec = json.loads(parser.parse_args().schema.read_text())
    root = Path(__file__).resolve().parents[4]
    seed = json.loads((root / "orchestrator/src/connectors/incident_io.json").read_text())
    rules = [seed["test"], *(op["match"] for op in seed["operations"])]
    expected = {(r["method"], r["path"].removeprefix("segment-path:")) for r in rules}
    responses = []

    class Capture(Handler):
        def respond(self, status, payload):
            if 200 <= status < 300 and not self.server.drop_next_response:
                responses.append((self.command, urlsplit(self.path).path, status, payload))
            super().respond(status, payload)

    suite = unittest.defaultTestLoader.loadTestsFromTestCase(IncidentIoCliTest)
    with patch("incident_io_mock.Handler", Capture):
        if not unittest.TextTestRunner().run(suite).wasSuccessful():
            raise SystemExit(1)

    seen = set()
    for method, path, status, body in responses:
        matches = [
            route for route, operations in spec["paths"].items()
            if method.lower() in operations and re.fullmatch(re.sub(r"{[^/]+?}", "[^/]+", route), path)
        ]
        if len(matches) != 1:
            raise SystemExit(f"Expected one OpenAPI operation for {method} {path}, found {matches}")
        route = matches[0]
        seen.add((method, re.sub(r"{[^/]+?}", "*", route)))
        response = spec["paths"][route][method.lower()]["responses"][str(status)]
        if "content" not in response:
            if body is not None:
                raise SystemExit(f"Unexpected body for {method} {path}")
            continue
        schema = response["content"]["application/json"]["schema"]
        validator = OAS30Validator({"components": spec["components"], **schema})
        for failure in validator.iter_errors(body):
            raise SystemExit(f"{method} {path} {failure.json_path} {failure.message}")
    if seen != expected:
        raise SystemExit(f"Missing {expected - seen}, unexpected {seen - expected}")
    print(f"Validated {len(responses)} responses across all {len(seen)} method and path pairs.")


if __name__ == "__main__":
    main()
