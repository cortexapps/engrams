"""Check which commands the integrations bundle puts on the guest PATH."""

import json
import pathlib
import unittest


class BundleTest(unittest.TestCase):
    def test_manifest_exposes_every_bundled_connector_command(self) -> None:
        bundle = pathlib.Path(__file__).resolve().parents[1]
        connectors = bundle.parents[2] / "orchestrator" / "src" / "connectors"
        manifest = json.loads((bundle / "mount.json").read_text())
        skill = next(s for s in manifest["skills"] if s["name"] == "integrations")
        expected = set()
        for seed in connectors.glob("*.json"):
            cli = json.loads(seed.read_text()).get("cli")
            if cli and cli.get("binSource", "bundled") == "bundled":
                expected.update(f"bin/{name}" for name in cli["bins"])

        self.assertTrue(expected, f"No bundled commands found in {connectors}")
        self.assertEqual(expected.difference(skill["bins"]), set())
