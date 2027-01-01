"""Check the release inventory with synthetic Yarn lock entries."""
from pathlib import Path
import runpy
import unittest


lock_resolutions = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "scripts" / "release-sbom.py")
)["lock_resolutions"]


class LockResolutionsTests(unittest.TestCase):
    def test_exact_locators_and_duplicates(self):
        scoped = "@sample/core@npm:2.0.0"
        patch = "core@patch:core@npm%3A2.0.0#~/.yarn/patches/core.patch"
        lock = "\n".join(f'  resolution: "{value}"' for value in (scoped, patch, scoped))
        self.assertEqual(lock_resolutions(lock), ({scoped}, {patch}))

    def test_nested_locator_keeps_both_inventory_checks(self):
        value = "core@patch:core@npm:2.0.0#patch"
        self.assertEqual(lock_resolutions(f'  resolution: "{value}"'), ({value}, {value}))

    def test_skip_unrelated_and_incomplete_values(self):
        lock = "\n".join([
            '  resolution: "app@workspace:."',
            '  resolution: "core@npm:"',
            '  resolution: "@patch:unknown"',
            '  resolution: "a@npm:1" "b@npm:2"',
            '  resolution: "a@npm:1',
            '  resolution: "x',
            'y@npm:1"',
            '  other: "a@npm:1"',
        ])
        self.assertEqual(lock_resolutions(lock), (set(), set()))

    def test_repeated_markers_and_missing_closing_quote(self):
        value = "package" + "@npm:@patch:" * 10000 + "1"
        self.assertEqual(lock_resolutions(f'  resolution: "{value}'), (set(), set()))
        self.assertEqual(lock_resolutions(f'  resolution: "{value}"'), ({value}, {value}))
