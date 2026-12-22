import unittest
from anchors import historical_locations


class AnchorTests(unittest.TestCase):
    def test_hunk_metadata_only_in_verified_current_paths(self):
        patch = """diff --git a/x.js b/x.js
@@ -2,3 +7,4 @@ secret function
+do_not_copy()
@@ -8 +20 @@
diff --git a/../../outside b/../../outside
@@ -1 +1 @@
diff --git a/other.js b/other.js
@@ -1 +1 @@"""
        self.assertEqual(historical_locations(patch, {"x.js": 12}), [("x.js", 7)])

    def test_malformed_files_do_not_inherit_previous_path(self):
        patch = "diff --git a/x.js b/x.js\ndiff --git BAD\n@@ -1 +1 @@"
        self.assertEqual(historical_locations(patch, {"x.js": 10}), [])
