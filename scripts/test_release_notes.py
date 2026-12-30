"""Exercise release notes from pull request text through to the release PR."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "release_notes.py"
REPO = "example/tool"
HEADING = "## [0.3.0](https://github.com/example/tool/compare/v0.2.0...v0.3.0) (2026-12-30)"
GENERATED = f"{HEADING}\n\n\n### Bug Fixes\n\n* raw subject ([abc](https://github.com/x/abc))"
OLDER = "## [0.2.0](https://github.com/example/tool/tree/v0.2.0) (2026-11-01)\n\n- Old entry."
FOOTER = "This PR was generated with [Release Please](https://github.com/googleapis)."
PR_BODY = f":robot: I have created a release *beep* *boop*\n---\n\n\n{GENERATED}\n\n---\n{FOOTER}"
SECTIONS = [
    {"type": "feat", "section": "Features"},
    {"type": "fix", "section": "Bug Fixes"},
    {"type": "perf", "section": "Performance Improvements"},
    {"type": "docs", "section": "Documentation", "hidden": True},
]


def _pull(number: int, body: str | None, sha: str, base: str = "main") -> dict:
    return {
        "number": number,
        "html_url": f"https://github.com/{REPO}/pull/{number}",
        "body": body,
        "merged_at": "2026-12-30T00:00:00Z",
        "merge_commit_sha": sha,
        "base": {"ref": base},
    }


def _note(*lines: str) -> str:
    before = ["## Why", "", "- Not a note.", "", "## Release note", ""]
    return "\n".join([*before, *lines, "", "## Flags", ""])


def _published(pr_body: str) -> str:
    lines = pr_body.split("\n")
    last = len(lines) - 1 - lines[::-1].index("---")
    return "\n".join(lines[lines.index("---") + 1 : last]).strip()


class History:
    """A disposable repository with a released baseline and recorded pull requests."""

    def __init__(self, directory: Path, tag: str = "v0.2.0", **package: object) -> None:
        self.work = directory
        self.path = directory / "repo"
        self.path.mkdir()
        self.pulls: dict[str, list[dict]] = {}
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Release test")
        self.git("config", "user.email", "test@example.com")
        self.git("config", "commit.gpgsign", "false")
        self.commit("Unclassified baseline")
        config = {
            "bootstrap-sha": self.git("rev-parse", "HEAD"),
            "packages": {
                ".": {"include-component-in-tag": False, "changelog-sections": SECTIONS, **package}
            },
        }
        self.commit("fix: released already")
        (self.path / "release-please-config.json").write_text(json.dumps(config))
        (self.path / ".release-please-manifest.json").write_text('{".": "0.2.0"}')
        if tag:
            self.git("tag", tag)

    def git(self, *args: str) -> str:
        return subprocess.check_output(["git", "-C", str(self.path), *args], text=True).strip()

    def commit(self, message: str) -> str:
        self.git("commit", "-q", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def merge(self, number: int, messages: list[str], body: str, merged_as: str = "") -> str:
        self.git("checkout", "-q", "-b", f"pr-{number}")
        for message in messages:
            self.commit(message)
        self.git("checkout", "-q", "main")
        merged_as = merged_as or f"Merge pull request #{number}"
        self.git("merge", "-q", "--no-ff", f"pr-{number}", "-m", merged_as)
        sha = self.git("rev-parse", "HEAD")
        self.pulls[sha] = [_pull(number, body, sha)]
        return sha

    def check(
        self,
        messages: list[str],
        body: str | None,
        title: str = "",
        event: bool = False,
        setting: str = "PR_TITLE",
    ) -> subprocess.CompletedProcess[str]:
        base = self.git("rev-parse", "HEAD")
        for message in messages:
            self.commit(message)
        source = self.work / "source"
        if event:
            repo = {"merge_commit_message": setting}
            pull = {"title": title, "body": body, "base": {"repo": repo}}
            source.write_text(json.dumps({"pull_request": pull}))
            return self._run("check", "--event", str(source), base)
        source.write_text(body or "")
        return self._run("check", "--title", title, "--body-file", str(source), base)

    def try_build(self, pr_body: str = PR_BODY) -> subprocess.CompletedProcess[str]:
        (self.work / "pulls.json").write_text(json.dumps(self.pulls))
        fake = self.work / "bin" / "gh"
        fake.parent.mkdir(exist_ok=True)
        fake.write_text(
            f"#!{sys.executable}\nimport json, sys\n"
            f"pulls = json.load(open({str(self.work / 'pulls.json')!r}))\n"
            "sha = sys.argv[2].split('/')[-2]\nprint(json.dumps(pulls.get(sha, [])))\n"
        )
        fake.chmod(0o755)
        self.changelog = self.work / "CHANGELOG.md"
        self.changelog.write_text(f"# Changelog\n\n{GENERATED}\n\n{OLDER}\n")
        self.pr_body = self.work / "pr.md"
        self.pr_body.write_text(pr_body)
        files = ("--changelog", str(self.changelog), "--pr-body", str(self.pr_body))
        return self._run("build", "--repo", REPO, *files)

    def build(self, pr_body: str = PR_BODY) -> tuple[str, str]:
        result = self.try_build(pr_body)
        if result.returncode:
            raise AssertionError(result.stderr)
        return self.changelog.read_text(), self.pr_body.read_text()

    def _run(self, *args: str) -> subprocess.CompletedProcess[str]:
        path = f"{self.work / 'bin'}{os.pathsep}{os.environ['PATH']}"
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            cwd=self.path,
            text=True,
            capture_output=True,
            check=False,
            env={**os.environ, "PATH": path},
        )


class ReleaseNotesTest(unittest.TestCase):
    """Run the script the way the workflows do."""

    def history(self, **options: object) -> History:
        """Return a fresh repository that is removed after the test."""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        return History(Path(directory.name), **options)

    def test_check_requires_a_note_for_changes_that_release(self):
        for message in ("feat: add export", "fix(search): keep order", "perf: cache"):
            with self.subTest(message):
                result = self.history().check(["docs: explain", message], "## Why\n\nBecause.\n")
                self.assertEqual(result.returncode, 1)
                self.assertIn("add a '## Release note' section", result.stderr)

    def test_check_rejects_an_unfilled_template(self):
        body = _note("<!-- One bullet per change.", "- Example bullet. -->")
        result = self.history().check(["fix: repair output"], body)
        self.assertEqual(result.returncode, 1)
        self.assertIn("add a '## Release note' section", result.stderr)

    def test_check_accepts_notes_that_match_the_commits(self):
        cases = [
            ("fix: repair output", ["- Output is complete", "  for long files."]),
            ("fix: repair output", ["None: fixes a change that has not been released."]),
            ("fix: repair output", ["<!-- Template", "- example -->", "- Output is complete."]),
            ("docs: explain", ["None"]),
            ("feat!: rename flag", ["- **Breaking:** `--old` is now `--new`."]),
            ("feat(api:v2)!: rename flag", ["- **Breaking:** `--old` is now `--new`."]),
        ]
        for message, lines in cases:
            with self.subTest(message=message, lines=lines):
                result = self.history().check([message], _note(*lines))
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_check_does_not_ask_maintenance_changes_for_a_note(self):
        for body in ("Bumps a package.", None):
            with self.subTest(body):
                result = self.history().check(["chore(deps): bump"], body, event=True)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_check_reads_the_body_from_an_event(self):
        body = _note("- Output is complete.")
        result = self.history().check(["fix: repair output"], body, event=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_check_counts_the_title_because_the_merge_commit_carries_it(self):
        for event in (True, False):
            with self.subTest(event=event):
                messages, title = ["refactor: move code"], "feat: export notes"
                result = self.history().check(messages, "No section.", title, event)
                self.assertEqual(result.returncode, 1)
                self.assertIn("add a '## Release note' section", result.stderr)
                body = _note("- Notes can be exported.")
                result = self.history().check(messages, body, title, event)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_check_counts_the_body_only_where_the_merge_commit_carries_it(self):
        body = "## Why\n\nText.\n\nBREAKING CHANGE: rebuild notes\n"
        for setting, code in (("PR_BODY", 1), ("PR_TITLE", 0)):
            with self.subTest(setting):
                result = self.history().check(["docs: explain"], body, "docs: x", True, setting)
                self.assertEqual(result.returncode, code, result.stderr)

    def test_check_rejects_notes_that_do_not_fit(self):
        footer = "fix: change format\n\nBREAKING CHANGE: notes need a rebuild"
        cases = [
            ("fix: repair output", ["None"], "give the reason"),
            ("fix: repair output", ["Output is complete."], "as a bullet"),
            ("fix: repair output", ["- Fixed.", "<b>hidden</b>"], "as a bullet"),
            ("fix: repair output", ["- See <details>.</details>"], "details tag"),
            ("feat!: rename flag", ["- The flag has a new name."], "a breaking commit needs"),
            ("feat!: rename flag", ["None: small change."], "a breaking commit needs"),
            ("feat(api:v2)!: rename flag", ["- It is renamed."], "a breaking commit needs"),
            (footer, ["- The format changed."], "a breaking commit needs"),
            ("fix: repair output", ["- **Breaking:** old files fail."], "needs a commit marked"),
            ("docs: explain", ["- Search is faster."], "no commit here starts a release"),
        ]
        for message, lines, reason in cases:
            with self.subTest(message=message, lines=lines):
                result = self.history().check([message], _note(*lines))
                self.assertEqual(result.returncode, 1)
                self.assertIn(reason, result.stderr)

    def test_build_writes_one_linked_entry_per_change(self):
        history = self.history()
        first = _note("- Search keeps", "  its order.")
        history.merge(1, ["fix: first", "fix: review", "test: cover"], first)
        second = _note("- Notes can be exported.")
        history.merge(2, ["feat: export", "fix: tidy export"], second)
        history.merge(3, ["chore(deps): bump"], "Bumps a package.")
        changelog, pr_body = history.build()
        expected = (
            f"{HEADING}\n\n### Features\n\n"
            "- Notes can be exported. ([#2](https://github.com/example/tool/pull/2))\n\n"
            "### Bug Fixes\n\n"
            "- Search keeps\n  its order. ([#1](https://github.com/example/tool/pull/1))"
        )
        self.assertEqual(changelog, f"# Changelog\n\n{expected}\n\n{OLDER}\n")
        self.assertEqual(_published(pr_body), expected)
        self.assertTrue(pr_body.endswith(FOOTER))

    def test_build_puts_breaking_entries_first(self):
        history = self.history()
        body = _note("- Alerts say when they worsen.", "- **Breaking:** Old stores are refused.")
        history.merge(1, ["feat!: alert on worsening"], body)
        changelog, _ = history.build()
        breaking = changelog.index("### ⚠ BREAKING CHANGES\n\n- Old stores are refused.")
        feature = changelog.index("### Features\n\n- Alerts say when they worsen.")
        self.assertLess(breaking, feature)

    def test_build_reports_missing_notes_without_publishing_the_warning(self):
        history = self.history()
        history.merge(1, ["fix(search): keep order"], "No section here.")
        history.commit("fix: direct repair")
        skipped = _note("None: the code is unreleased.")
        history.merge(2, ["fix: repair new code"], skipped)
        changelog, pr_body = history.build()
        header = pr_body.split("\n---\n")[0]
        for text in ("#1", "Direct repair", "#2", "the code is unreleased"):
            self.assertIn(text, header)
        self.assertIn("- Keep order. ([#1]", changelog)
        self.assertIn("- Direct repair. ([", changelog)
        self.assertNotIn("#2", changelog)
        self.assertNotIn("Check before merging", _published(pr_body))

    def test_build_falls_back_to_the_breaking_commit(self):
        footer = "refactor: change storage\n\nBREAKING CHANGE: migrate notes"
        for message in ("refactor!: change storage", footer):
            with self.subTest(message):
                history = self.history()
                history.merge(1, ["fix: tidy output", message], "No section here.")
                changelog, pr_body = history.build()
                entry = "### ⚠ BREAKING CHANGES\n\n- Change storage. ([#1]"
                self.assertIn(entry, changelog)
                self.assertIn("Change storage", pr_body.split("\n---\n")[0])

    def test_build_counts_releases_requested_by_the_merge_message(self):
        cases = [
            ("Merge pull request #1 from x/y\n\nfeat: export notes", "- Notes can be exported."),
            ("feat: export notes\n\n## Why\n\nText.", "- Notes can be exported."),
            ("refactor: move\n\nBREAKING CHANGE: rebuild", "- **Breaking:** Rebuild notes."),
        ]
        for message, bullet in cases:
            with self.subTest(message):
                history = self.history()
                history.merge(1, ["refactor: move code"], _note(bullet), message)
                changelog, pr_body = history.build()
                self.assertIn(bullet.replace("**Breaking:** ", "") + " ([#1]", changelog)
                self.assertNotIn("Check before merging", pr_body)

    def test_build_falls_back_to_the_title_before_other_commits(self):
        history = self.history()
        message = "Merge pull request #1 from x/y\n\nfix(api:v2): keep search order"
        history.merge(1, ["fix: sort", "fix: address review"], "No section.", message)
        changelog, _ = history.build()
        self.assertIn("### Bug Fixes\n\n- Keep search order. ([#1]", changelog)

    def test_build_keeps_every_entry_of_a_breaking_maintenance_change(self):
        history = self.history()
        body = _note("- **Breaking:** Old notes are refused.", "- Notes are smaller.")
        history.merge(1, ["refactor!: change storage"], body)
        changelog, pr_body = history.build()
        self.assertIn("Old notes are refused.", changelog)
        self.assertIn("Notes are smaller.", changelog)
        self.assertNotIn("Check before merging", pr_body)

    def test_build_says_so_when_nothing_is_visible(self):
        history = self.history()
        history.merge(1, ["fix: internal"], _note("None: internal only."))
        changelog, pr_body = history.build()
        self.assertIn(f"{HEADING}\n\nNo user-visible changes.\n\n{OLDER}", changelog)
        self.assertEqual(_published(pr_body), f"{HEADING}\n\nNo user-visible changes.")

    def test_build_reads_rebased_and_stacked_pull_requests_once(self):
        history = self.history()
        for message in ("fix: one", "fix: two"):
            sha = history.commit(message)
            history.pulls[sha] = [
                _pull(9, _note("- Child note."), sha, base="parent"),
                _pull(4, _note("- Both repairs apply."), "f" * 40),
            ]
        changelog, _ = history.build()
        self.assertEqual(changelog.count("Both repairs apply."), 1)
        self.assertNotIn("Child note", changelog)

    def test_build_prefers_the_pull_request_that_merged_the_commit(self):
        history = self.history()
        sha = history.merge(4, ["fix: repair output"], _note("- Output is complete."))
        history.pulls[sha].insert(0, _pull(8, _note("- Unrelated."), "f" * 40))
        changelog, _ = history.build()
        self.assertIn("Output is complete. ([#4]", changelog)
        self.assertNotIn("Unrelated", changelog)

    def test_build_starts_after_the_last_release(self):
        cases = [
            ({}, False),
            (
                {
                    "tag": "tool-cli-v0.2.0",
                    "component": "tool-cli",
                    "include-component-in-tag": True,
                },
                False,
            ),
            ({"tag": "", "component": "tool-cli"}, True),
        ]
        for options, includes_released in cases:
            with self.subTest(options):
                history = self.history(**options)
                history.merge(1, ["fix: repair"], _note("- Output is complete."))
                changelog, _ = history.build()
                self.assertIn("Output is complete.", changelog)
                self.assertEqual("Released already." in changelog, includes_released)

    def test_build_is_repeatable(self):
        history = self.history()
        history.merge(1, ["fix: first"], "No section.")
        _, once = history.build()
        _, twice = history.build(once)
        self.assertEqual(twice, once)

    def test_build_refuses_a_body_without_a_version_heading(self):
        result = self.history().try_build(f"intro\n---\n\nnothing\n\n---\n{FOOTER}")
        self.assertEqual(result.returncode, 2)
        self.assertIn("version heading", result.stderr)


if __name__ == "__main__":
    unittest.main()
