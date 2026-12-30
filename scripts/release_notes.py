"""Check a pull request's release note, and build release PR notes from merged ones."""

import argparse
import json
import re
import subprocess
import sys
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path

PREFIX = (
    r"(?P<type>feat|fix|perf|refactor|docs|test|build|ci|chore|style|revert)"
    r"(?:\([^()\r\n]+\))?(?P<breaking>!)?: "
)
CONVENTIONAL_SUBJECT = re.compile(PREFIX + r"(?P<text>\S.*)")
NEXT_MESSAGE = re.compile(rf"\r?\n\r?\n(?={PREFIX})")
BREAKING_SECTION = "⚠ BREAKING CHANGES"
BREAKING_FOOTER = re.compile(r"(?m)^BREAKING[ -]CHANGE: ")
BREAKING_BULLET = re.compile(r"^\*\*Breaking:\*\*\s+")


class NoteError(ValueError):
    """A release note that is missing or cannot be published as written."""


@dataclass
class Note:
    """The parsed `## Release note` section of one pull request."""

    entries: list[str] = field(default_factory=list)
    breaking: list[str] = field(default_factory=list)
    skip_reason: str | None = None


@dataclass
class Change:
    """One pull request, or one commit pushed without a pull request."""

    label: str
    url: str
    messages: list[str]
    body: str | None


def _resolve_commit(revision: str) -> str:
    command = ["git", "rev-parse", "--verify", "--end-of-options", f"{revision}^{{commit}}"]
    return subprocess.check_output(command, text=True).strip()


def release_base() -> str:
    """Return the last released commit, or the bootstrap commit before a first release."""
    config = json.loads(Path("release-please-config.json").read_text())
    version = json.loads(Path(".release-please-manifest.json").read_text())["."]
    package = config["packages"]["."]
    tag = f"v{version}"
    if package.get("include-component-in-tag", True) and package.get("component"):
        tag = f"{package['component']}-{tag}"
    tags = subprocess.check_output(["git", "tag", "--list", tag], text=True).split()
    return _resolve_commit(f"refs/tags/{tag}" if tags else config["bootstrap-sha"])


def release_sections() -> dict[str, str]:
    """Return the visible changelog sections by commit type, in display order."""
    config = json.loads(Path("release-please-config.json").read_text())
    sections = config["packages"]["."]["changelog-sections"]
    return {item["type"]: item["section"] for item in sections if not item.get("hidden")}


def classify(messages: list[str], sections: dict[str, str]) -> tuple[str | None, bool]:
    """Return the section a change belongs to and whether it is breaking."""
    types = set()
    breaking = False
    for message in messages:
        match = CONVENTIONAL_SUBJECT.match(message)
        if match:
            types.add(match["type"])
            breaking = breaking or bool(match["breaking"])
        breaking = breaking or bool(BREAKING_FOOTER.search(message))
    return next((name for kind, name in sections.items() if kind in types), None), breaking


def _section_lines(body: str) -> list[str] | None:
    text = body.replace("\r\n", "\n")
    text = re.sub(r"(?s)<!--.*?-->", "", text)
    text = re.sub(r"(?ms)^```.*?^```[ \t]*$", "", text)
    match = re.search(r"(?mis)^## Release notes?[ \t]*$(.*?)(?=^#{1,2} |\Z)", text)
    if not match:
        return None
    return [line.rstrip() for line in match[1].split("\n") if line.strip()]


def parse_note(body: str) -> Note | None:
    """Return the release note in a pull request body, or None when there is none."""
    lines = _section_lines(body)
    if not lines:
        return None
    if re.match(r"(?i)none\b", lines[0]):
        reason = re.sub(r"(?i)^none[.:]?\s*", "", " ".join(line.strip() for line in lines))
        return Note(skip_reason=reason)
    bullets: list[list[str]] = []
    for line in lines:
        if line.startswith(("- ", "* ")):
            bullets.append([line[2:].strip()])
        elif line.startswith("  ") and bullets:
            bullets[-1].append(line.strip())
        else:
            raise NoteError(f"write each change as a bullet starting with '- ', not: {line}")
    note = Note()
    for bullet in bullets:
        text = "\n  ".join(bullet)
        if re.search(r"(?i)</?(details|summary)\b", text):
            raise NoteError("remove the details tag; Release Please reads it as a version")
        if BREAKING_BULLET.match(text):
            note.breaking.append(BREAKING_BULLET.sub("", text))
        else:
            note.entries.append(text)
    return note


def validate(note: Note | None, section: str | None, breaking: bool) -> None:
    """Raise NoteError when a note does not fit the commits it describes."""
    if section is None and not breaking:
        if note and note.skip_reason is None:
            raise NoteError(
                "no commit here starts a release, so this note would not be published on time; "
                "use a feat, fix, perf or revert commit, or write None"
            )
        return
    if note is None:
        raise NoteError("add a '## Release note' section that says what changes for users")
    if breaking and not note.breaking:
        raise NoteError("a breaking commit needs a '- **Breaking:** ...' bullet")
    if note.breaking and not breaking:
        raise NoteError("a **Breaking:** bullet needs a commit marked with '!'")
    if note.skip_reason == "":
        raise NoteError("give the reason users will not notice: 'None: <reason>'")


def _subject_entry(messages: list[str], sections: dict[str, str]) -> str:
    released = [message for message in messages if classify([message], sections) != (None, False)]
    message = next((item for item in released if classify([item], sections)[1]), released[0])
    match = CONVENTIONAL_SUBJECT.match(message)
    text = (match["text"] if match else message.split("\n", 1)[0]).strip().rstrip(".")
    return f"{text[0].upper()}{text[1:]}."


def render(changes: list[Change], sections: dict[str, str]) -> tuple[str, list[str]]:
    """Return the notes below the version heading, and warnings for the reviewer."""
    grouped: dict[str, list[str]] = {}
    warnings = []
    for change in changes:
        section, breaking = classify(change.messages, sections)
        if section is None and not breaking:
            continue
        link = f" ([{change.label}]({change.url}))"
        try:
            note = parse_note(change.body or "")
            validate(note, section, breaking)
        except NoteError as error:
            entry = _subject_entry(change.messages, sections)
            warnings.append(f"{change.label} uses its commit subject ({entry}): {error}")
            grouped.setdefault(BREAKING_SECTION if breaking else section, []).append(entry + link)
            continue
        if note.skip_reason is not None:
            warnings.append(f"{change.label} is left out by its author: {note.skip_reason}")
        grouped.setdefault(BREAKING_SECTION, []).extend(text + link for text in note.breaking)
        grouped.setdefault(section or BREAKING_SECTION, []).extend(
            text + link for text in note.entries
        )
    parts = []
    for name in (BREAKING_SECTION, *sections.values()):
        if grouped.get(name):
            parts.append(f"### {name}\n\n" + "\n".join(f"- {text}" for text in grouped[name]))
    return "\n\n".join(parts) or "No user-visible changes.", warnings


def replace_notes(changelog: str, pr_body: str, notes: str, warnings: list[str]) -> tuple[str, str]:
    """Return the changelog and release PR body with the newest version's notes replaced."""
    lines = pr_body.replace("\r\n", "\n").strip().split("\n")
    if lines.count("---") < 2:
        raise NoteError("the release PR body has no notes between two '---' lines")
    first, last = lines.index("---"), len(lines) - 1 - lines[::-1].index("---")
    heading = next((line for line in lines[first:last] if re.match(r"## \[?\d", line)), None)
    if heading is None:
        raise NoteError("the release PR body has no version heading")
    start = changelog.find(f"{heading}\n")
    if start < 0:
        raise NoteError("CHANGELOG.md does not contain the release PR's version heading")
    following = re.search(r"(?m)^## ", changelog[start + len(heading) :])
    end = start + len(heading) + following.start() if following else len(changelog)
    section = f"{heading}\n\n{notes}\n"
    rest = changelog[end:]
    header = [
        lines[0],
        "",
        "Each entry comes from the Release note section of its pull request. To change one,",
        "edit that pull request and rerun the Release Please workflow.",
    ]
    if warnings:
        header += ["", "Check before merging:", "", *(f"- {warning}" for warning in warnings)]
    body = "\n".join([*header, "", "---", "", "", section, *lines[last:]])
    return changelog[:start] + section + (f"\n{rest}" if rest else ""), body


def _commit_messages(revision_range: str) -> list[str]:
    output = subprocess.check_output(
        ["git", "log", "--reverse", "--format=%B%x00", revision_range], text=True
    )
    return [message.strip() for message in output.split("\0") if message.strip()]


def _split_messages(messages: list[str]) -> list[str]:
    """Separate the commit messages Release Please reads from one, such as a merged PR title."""
    parts = []
    for message in messages:
        starts = [0, *(match.end() for match in NEXT_MESSAGE.finditer(message)), len(message)]
        parts += [message[start:end].strip() for start, end in pairwise(starts)]
    return parts


def merged_changes(repo: str, base: str, head: str) -> list[Change]:
    """Return what reached main between two commits, newest first."""
    changes: dict[str, Change] = {}
    commits = subprocess.check_output(
        ["git", "rev-list", "--first-parent", f"{base}..{head}"], text=True
    ).split()
    for sha in commits:
        *earlier, tip = _commit_messages(f"{sha}^1..{sha}")
        response = subprocess.check_output(["gh", "api", f"repos/{repo}/commits/{sha}/pulls"])
        merged = [
            pull
            for pull in json.loads(response)
            if pull["merged_at"] and pull["base"]["ref"] == "main"
        ]
        merged.sort(key=lambda pull: pull["merge_commit_sha"] != sha)
        if merged:
            pull = merged[0]
            label = f"#{pull['number']}"
            change = changes.setdefault(label, Change(label, pull["html_url"], [], pull["body"]))
        else:
            url = f"https://github.com/{repo}/commit/{sha}"
            change = changes.setdefault(sha, Change(sha[:7], url, [], None))
        change.messages[:0] = _split_messages([tip, *earlier])
    return list(changes.values())


def _check(args: argparse.Namespace) -> int:
    base, head = _resolve_commit(args.base), _resolve_commit(args.head)
    title, merged_body = args.title, True
    if args.event:
        pull = json.loads(args.event.read_text())["pull_request"]
        title, body = pull["title"], pull["body"] or ""
        settings = pull["base"]["repo"]
        merged_body = settings.get("merge_commit_message", "PR_BODY") == "PR_BODY"
    else:
        body = args.body_file.read_text()
    merge = f"{title}\n\n{body}" if merged_body else title
    messages = _split_messages([merge, *_commit_messages(f"{base}..{head}")])
    section, breaking = classify(messages, release_sections())
    try:
        validate(parse_note(body), section, breaking)
    except NoteError as error:
        print(f"Release note: {error}", file=sys.stderr)
        return 1
    print("Release note fits the commits.")
    return 0


def _build(args: argparse.Namespace) -> int:
    changes = merged_changes(args.repo, release_base(), _resolve_commit("HEAD"))
    notes, warnings = render(changes, release_sections())
    changelog, body = replace_notes(
        args.changelog.read_text(), args.pr_body.read_text(), notes, warnings
    )
    args.changelog.write_text(changelog)
    args.pr_body.write_text(body)
    print(notes)
    for warning in warnings:
        print(f"Check before merging: {warning}", file=sys.stderr)
    return 0


def main(argv: list[str] | None = None) -> int:
    """Run the `check` or `build` command."""
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True)
    check = commands.add_parser("check", help="check one pull request's note")
    source = check.add_mutually_exclusive_group(required=True)
    source.add_argument("--body-file", type=Path, help="file holding the pull request body")
    source.add_argument("--event", type=Path, help="GitHub pull_request event payload")
    check.add_argument("--title", default="", help="pull request title, with --body-file")
    check.add_argument("base")
    check.add_argument("head", nargs="?", default="HEAD")
    check.set_defaults(run=_check)
    build = commands.add_parser("build", help="rewrite a release PR's changelog and body files")
    build.add_argument("--repo", required=True)
    build.add_argument("--changelog", type=Path, required=True)
    build.add_argument("--pr-body", type=Path, required=True)
    build.set_defaults(run=_build)
    args = parser.parse_args(argv)
    try:
        return args.run(args)
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError) as error:
        print(f"Cannot process release notes: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
