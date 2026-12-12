# /// script
# requires-python = ">=3.10"
# dependencies = ["openapi-schema-validator>=0.6,<0.8"]
# ///
"""Compare successful CLI requests and responses with a local incident.io OpenAPI file."""

import argparse
import json
import re
import unittest
from collections.abc import Callable
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from incident_io_mock import Handler
from openapi_schema_validator import OAS30Validator
from test_incident_io import IncidentIoCliTest


def check_query(operation: dict, fields: dict, validate: Callable[[dict, object, str], None]) -> None:
    """Decode the scalar and deepObject query parameters used by the CLI tests."""
    params = {p["name"]: p for p in operation.get("parameters", []) if p["in"] == "query"}
    values = {}
    for field, items in fields.items():
        name, bracket, tail = field.partition("[")
        param = params.get(name)
        if not param:
            raise SystemExit(f"Unknown query parameter {field}")
        if param.get("style") == "deepObject":
            if not bracket or not tail.endswith("]"):
                raise SystemExit(f"Expected a bracketed filter for {field}")
            values.setdefault(name, {})[tail[:-1]] = items
        elif bracket or len(items) != 1:
            raise SystemExit(f"Expected one value for {field}")
        else:
            values[name] = int(items[0]) if param["schema"]["type"] == "integer" else items[0]
    for name, param in params.items():
        if name in values:
            validate(param["schema"], values[name], f"query {name}")
        elif param.get("required"):
            raise SystemExit(f"Missing required query parameter {name}")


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
                # Later operations can mutate a record that was already returned.
                responses.append(deepcopy((self.server.calls[-1], status, payload)))
            super().respond(status, payload)

    suite = unittest.defaultTestLoader.loadTestsFromTestCase(IncidentIoCliTest)
    with patch("incident_io_mock.Handler", Capture):
        if not unittest.TextTestRunner().run(suite).wasSuccessful():
            raise SystemExit(1)

    seen = set()
    for (method, path, request), status, body in responses:
        matches = [
            route for route, operations in spec["paths"].items()
            if method.lower() in operations and re.fullmatch(re.sub(r"{[^/]+?}", "[^/]+", route), path)
        ]
        if len(matches) != 1:
            raise SystemExit(f"Expected one OpenAPI operation for {method} {path}, found {matches}")
        route = matches[0]
        seen.add((method, re.sub(r"{[^/]+?}", "*", route)))
        operation = spec["paths"][route][method.lower()]
        if operation.get("deprecated"):
            raise SystemExit(f"Deprecated operation {method} {route}")

        def validate(schema: dict, value: object, part: str) -> None:
            validator = OAS30Validator(
                {"components": spec["components"], **schema},
                format_checker=OAS30Validator.FORMAT_CHECKER,
            )
            for failure in validator.iter_errors(value):
                raise SystemExit(f"{method} {path} {part} {failure.json_path} {failure.message}")

        if method == "GET":
            check_query(operation, request, validate)
        else:
            validate(operation["requestBody"]["content"]["application/json"]["schema"], request, "request")
        response = operation["responses"][str(status)]
        if "content" not in response:
            if body is not None:
                raise SystemExit(f"Unexpected body for {method} {path}")
            continue
        validate(response["content"]["application/json"]["schema"], body, "response")
    if seen != expected:
        raise SystemExit(f"Missing {expected - seen}, unexpected {seen - expected}")
    print(f"Validated {len(responses)} requests and responses across all {len(seen)} method and path pairs.")


if __name__ == "__main__":
    main()
