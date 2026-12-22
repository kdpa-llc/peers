#!/usr/bin/env python3
"""
Validate the JSON Schemas in docs/specs/ and check representative instances against them.

The schemas are the source of truth, so this runs independently of the TypeScript
implementation: a schema change that breaks the shapes Peers writes (agent definitions,
notes, layouts) should fail here even if the code still compiles.

    pip install jsonschema
    python3 scripts/validate-schemas.py
"""
from __future__ import annotations

import glob
import json
import os
import sys

try:
    from jsonschema import Draft202012Validator
    from jsonschema.exceptions import SchemaError
    from referencing import Registry, Resource
    from referencing.jsonschema import DRAFT202012
except ImportError:  # pragma: no cover
    sys.exit("missing dependency: pip install jsonschema")

ROOT = os.path.join(os.path.dirname(__file__), "..")
SPECS = os.path.join(ROOT, "docs", "specs")
NOW = "2026-08-17T12:00:00.000Z"


def load_json(path: str) -> dict:
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def load_registry() -> tuple[dict, Registry]:
    schemas = {}
    for path in sorted(glob.glob(os.path.join(SPECS, "*.json"))):
        schema = load_json(path)
        if "$id" not in schema:
            sys.exit(f"{os.path.basename(path)} is missing $id")
        try:
            Draft202012Validator.check_schema(schema)
        except SchemaError as error:
            sys.exit(f"{os.path.basename(path)} is not a valid Draft 2020-12 schema: {error}")
        schemas[schema["$id"]] = schema
    registry = Registry().with_resources(
        [(sid, Resource.from_contents(s, default_specification=DRAFT202012))
         for sid, s in schemas.items()]
    )
    return schemas, registry


def by_title(schemas: dict, title: str) -> dict:
    for s in schemas.values():
        if s.get("title") == title:
            return s
    sys.exit(f"no schema titled {title}")



SAMPLE_NOTE = {"path": "Test.org", "author": "external", "author_name": "Outside Peers",
               "at": "2026-12-12T12:00:00Z", "created": True, "kind": "page"}
SAMPLE_FILE = {**SAMPLE_NOTE, "path": "Test.pdf", "kind": "pdf"}
AGENDA_ROW = {"path": "Test.org", "line": 4, "done": False, "title": "Make a list", "bot_id": "crew", "bot": "Crew"}
AGENDA = {"today": "2026-12-14", "listed": 2, "week": 1, "deadlines": 1, "scheduled": 0,
          "next": 0, "preview": [AGENDA_ROW]}

DATE_EDIT = {"action": "dates", "rooms": True, "path": "Plan.org", "line": 3, "title": "Check copy",
             "dates": {"scheduled": None, "deadline": "2026-12-17"}, "expect_hashes": {"Plan.org": "d" * 64}}


CASES: list[tuple[str, str, dict, bool]] = [
    ("Private excerpt", "Owner connection actions", {
        "action": "inspect", "path": "List.org", "heading": 4,
    }, True),
    ("Inspection cannot grant access", "Owner connection actions", {
        "action": "inspect", "path": "List.org", "capture": True,
    }, False),
    ("Time-limited account", "Owner connection actions", {
        "action": "link", "client": "claude", "label": "My assistant", "days": 3, "limit": 20,
    }, True),
    ("Unbounded connection", "Owner connection actions", {
        "action": "link", "client": "grok", "label": "My assistant", "days": 31, "limit": 20,
    }, False),
    ("Relay verifier shape", "Assistant bridge public configuration", {
        "origin": "https://relay.example.test", "public_key": "A" * 59 + "=",
    }, True),
    ("HTTP endpoint", "Assistant bridge public configuration", {
        "origin": "http://relay.example.test", "public_key": "A" * 59 + "=",
    }, False),
    ("Provider addresses", "Connector source networks", {
        "claude": ["192.0.2.1/32"], "grok": ["198.51.100.0/24"],
    }, True),
    ("Overbroad networks", "Connector source networks", {
        "claude": ["0.0.0.0/0"], "grok": [],
    }, False),
    ("Scoped MCP search", "Outside assistant tool call", {
        "name": "peers_search", "arguments": {"query": "schedule"},
    }, True),
    ("No file paths in MCP tools", "Outside assistant tool call", {
        "name": "peers_read", "arguments": {"path": "List.org"},
    }, False),
    ("Separate dates", "Org date edit", DATE_EDIT, True),
    ("Schedule only", "Org date edit", {**DATE_EDIT, "dates": {"scheduled": "2026-12-14"}}, True),
    ("No date chosen", "Org date edit", {**DATE_EDIT, "dates": {}}, False),
    ("Unreviewed date", "Org date edit", {**DATE_EDIT, "expect_hashes": {}}, False),
    ("Force another change", "Org date edit", {**DATE_EDIT, "force": True}, False),
    ("Unknown field", "Org date edit", {**DATE_EDIT, "dates": {"due": None}}, False),
    ("Partial date", "Org date edit", {**DATE_EDIT, "dates": {"deadline": "2026-01"}}, False),
    ("Exact task", "Space task navigation", {"peers": 1, "type": "open", "task": True, "path": "A.org", "location": {"line": 3, "hash": "c" * 64}}, True),
    ("No task by line alone", "Space task navigation", {"peers": 1, "type": "open", "task": True, "path": "A.org", "location": {"line": 3}}, False),
    ("Pin one", "Personal Home pins", {"path": "Team/A.org", "pinned": True}, True),
    ("Own pins", "Personal Home pins", {"home_pins": ["Board/index.html", "Team/A.org"]}, True),
    ("No other reader", "Personal Home pins", {"path": "Plan.md", "pinned": True, "user_id": "other"}, False),
    ("No duplicate pins", "Personal Home pins", {"home_pins": ["A.md"] * 2}, False),
    ("Eight pins at most", "Personal Home pins", {"home_pins": [str(i) + ".org" for i in range(9)]}, False),
    ("A week", "Home task agenda", AGENDA, True),
    ("No duplicate agenda rows", "Home task agenda", {**AGENDA, "preview": [AGENDA_ROW] * 2}, False),
    ("No closed agenda rows", "Home task agenda", {**AGENDA, "preview": [{**AGENDA_ROW, "done": True}]}, False),
    ("Agenda uses the task window", "Home task agenda", {**AGENDA, "listed": 501}, False),
    ("Older Home", "Home recent changes", {"changes": []}, True),
    ("Recent notes from outside the file sample", "Home recent changes", {
        "changes": [SAMPLE_FILE], "recent_notes": [SAMPLE_NOTE]}, True),
    ("File in note list", "Home recent changes", {"changes": [SAMPLE_FILE], "recent_notes": [SAMPLE_FILE]}, False),
    ("Independent change budgets", "Home recent changes", {
        "changes": [{**SAMPLE_NOTE, "path": f"{n}.org"} for n in range(31)]}, False),
    ("Tree with a Space", "Tree app folders", {"apps": ["A"], "space_apps": ["A"], "fronts": {"A": "A/index.html"}}, True),
    ("No Spaces", "Tree app folders", {"apps": [], "space_apps": [], "fronts": {}}, True),
    ("No duplicate Space roots", "Tree app folders", {"apps": ["A"], "space_apps": ["A", "A"], "fronts": {}}, False),
    ("Line in a versioned note", "Space note location", {"line": 42, "hash": "a1" * 32}, True),
    ("Unversioned line", "Space note location", {"line": 42}, False),
    ("No line zero", "Space note location", {"line": 0, "hash": "f" * 64}, False),
    ("No hash prefix", "Space note location", {"line": 1, "hash": "deadbeef"}, False),
    ("Location does not carry note text", "Space note location", {"line": 1, "hash": "a" * 64, "text": "x"}, False),
    ("Versioned task row", "Open task list", {"tasks": [
        {"path": "Tasks.org", "title": "Call", "line": 2, "done": False, "bot_id": "b", "bot": "Home",
         "todo": "CALL", "open_keywords": ["CALL", "WRITE"], "source_hash": "7" * 64, "duplicate_title": True}
    ], "total": 1, "truncated": False}, True),
    ("Truncated task revision", "Open task list", {"tasks": [
        {"path": "Tasks.org", "title": "Call", "line": 2, "done": False, "bot_id": "b", "bot": "Home",
         "source_hash": "1234"}
    ], "total": 1, "truncated": False}, False),
    ("Complete task list", "Open task list", {"tasks": [
        {"path": "List.org", "title": "Walk", "line": 1, "done": False, "bot_id": "b", "bot": "Home"}
    ], "total": 1, "truncated": False}, True),
    ("Unchecked box in closed section", "Open task list", {"tasks": [
        {"path": "List.org", "title": "Walk", "line": 2, "done": False, "bot_id": "b", "bot": "Home", "closed_heading": "DROPPED"}
    ], "total": 1, "truncated": False}, True),
    ("Heading cannot be a checkbox in a closed section", "Open task list", {"tasks": [
        {"path": "List.org", "title": "Walk", "line": 2, "done": False, "bot_id": "b", "bot": "Home", "closed_heading": "DONE", "todo": "NEXT"}
    ], "total": 1, "truncated": False}, False),
    ("No tasks among recent files", "Open task list", {
        "tasks": [], "total": 0, "task_file_limit": 2000, "truncated": True,
    }, True),
    ("Incomplete scan marked complete", "Open task list", {
        "tasks": [], "total": 0, "task_file_limit": 2000, "truncated": False,
    }, False),
    ("Task deletion", "Task versions", {"List.org": "f"*64}, True),
    ("Unchecked deletion", "Task versions", {"List.org": ""}, False),
    ("One checked append", "Capture", {
        "id": "capture-0123456789", "version": "0"*64,
        "draft": {"kind": "append", "path": "Journal.org", "title": "A thought", "text": "Try daylight."},
    }, True),
    ("Empty task list", "Capture", {
        "id": "capture-0123456789", "version": "0"*64,
        "draft": {"kind": "tasks", "path": "List.md", "items": []},
    }, False),
    ("Wrong operation fields", "Capture", {
        "id": "capture-0123456789", "version": "0"*64,
        "draft": {"kind": "create", "path": "List.md", "items": ["One"], "text": "Hello"},
    }, False),
    ("Quoted source", "Question context", {"why": "Allow review", "sources": [{"path": "Plan.md", "quote": "Test", "line": 1}]}, True),
    ("Missing quote", "Question context", {"sources": [{"path": "Plan.md"}]}, False),
    ("Agent definition (.peers/agents/<id>.json)", "Bot", {
        "id": "bot-website-relaunch-7k2p", "name": "Website Relaunch", "color": "teal",
        "instructions": "Summaries under 5 bullets.", "model": {"provider": "codex", "model": "gpt-6-astra", "thinking": "low"},
        "write_scope": "folder", "paused": False, "archived_from": None,
        "triggers": [
            {"id": "t1", "kind": "schedule", "every": "weekday", "at": "08:00", "prompt": "Brief", "enabled": False},
            {"id": "t2", "kind": "file_change", "path": "Inbox", "prompt": "Triage", "enabled": True},
        ],
    }, True),
    ("Agent definition with a new colour", "Bot", {
        "id": "bot-website-relaunch-7k2p", "name": "Website Relaunch", "color": "yellow",
        "instructions": "Summaries under 5 bullets.", "model": {"provider": "codex", "model": "gpt-6-astra", "thinking": "low"},
        "write_scope": "folder", "paused": False, "archived_from": None,
        "triggers": [
            {"id": "t1", "kind": "schedule", "every": "weekday", "at": "08:00", "prompt": "Brief", "enabled": False},
            {"id": "t2", "kind": "file_change", "path": "Inbox", "prompt": "Triage", "enabled": True},
        ],
    }, True),
    ("Agent definition with an unknown colour", "Bot", {
        "id": "bot-website-relaunch-7k2p", "name": "Website Relaunch", "color": "purple",
        "instructions": "Summaries under 5 bullets.", "model": {"provider": "codex", "model": "gpt-6-astra", "thinking": "low"},
        "write_scope": "folder", "paused": False, "archived_from": None,
        "triggers": [
            {"id": "t1", "kind": "schedule", "every": "weekday", "at": "08:00", "prompt": "Brief", "enabled": False},
            {"id": "t2", "kind": "file_change", "path": "Inbox", "prompt": "Triage", "enabled": True},
        ],
    }, False),
    ("Agent for a single Org page (ADR 0005)", "Bot", {
        "id": "bot-kitchen-remodel-a1b2c3", "name": "Kitchen remodel", "path": "projects/kitchen-remodel.org",
        "archived_from": "projects/kitchen-remodel.org", "triggers": [],
    }, True),
    ("Layout for an Org repository", "Layout", {
        "preset": "para", "agents": ["projects/*.org", "areas/*.org", "properties"], "exclude": [],
        "paused": ["archive/**"], "inbox": "inbox.org", "archive": "archive",
        "readonly": ["views/**"], "hidden": ["raw", "scripts"], "rules": ["AGENTS.md"],
    }, True),
    ("Layout with a parent-folder path", "Layout", {"agents": ["../outside"]}, False),
    ("Layout with an unknown field", "Layout", {"agents": [], "roots": {}}, False),
    ("Layout with sources", "Layout", {"agents": ["Projects/*"], "sources": ["Inbox/**", "Sources/**"]}, True),
    ("Layout with a bad source path", "Layout", {"agents": ["Projects/*"], "sources": ["../outside"]}, False),
    ("App (peers.app.json) for a dashboard", "App", {
        "name": "Projects board", "entry": "index.html", "reads": ["Projects/**", "Areas/*/README.md"],
        "network": ["https://cdn.jsdelivr.net", "https://*.example.com:8443"],
    }, True),
    ("App with no fields", "App", {}, True),
    ("App reading a dot folder", "App", {"reads": [".peers/agents"]}, False),
    ("App reading outside the vault", "App", {"reads": ["../secrets"]}, False),
    ("App asking for plain-HTTP network access", "App", {"network": ["http://example.com"]}, False),
    ("App asking for a network path, not an origin", "App", {"network": ["https://example.com/api"]}, False),
    ("App entry that is not a page", "App", {"entry": "app.js"}, False),
    ("App entry outside its folder", "App", {"entry": "/index.html"}, False),
    ("App with a Python server", "App", {"name": "Expense log", "reads": ["Areas/Finances/**"], "server": "server.py"}, True),
    ("App with a TypeScript server in a subfolder", "App", {"server": "api/main.ts"}, True),
    ("App server that is not Node or Python", "App", {"server": "run.sh"}, False),
    ("App server outside its folder", "App", {"server": "../server.py"}, False),
    ("App marked as a space", "App", {"name": "Launch space", "reads": ["Projects/Launch/**"], "space": True}, True),
    ("App with a non-boolean space flag", "App", {"space": "yes"}, False),
    ("Demo project space manifest (Projects/Website Relaunch/Space/peers.app.json)", "App",
     load_json(os.path.join(ROOT, "examples", "vault", "Projects", "Website Relaunch", "Space", "peers.app.json")), True),
    ("Demo area space manifest (Areas/Finances/Space/peers.app.json)", "App",
     load_json(os.path.join(ROOT, "examples", "vault", "Areas", "Finances", "Space", "peers.app.json")), True),
    ("Agent definition from an older version", "Bot", {
        "id": "bot-x-123", "name": "X", "model": {"provider": "claude-code", "thinking": "low"}, "daily_budget_usd": 5,
    }, True),
    ("Agent definition using Antigravity (ADR 0015)", "Bot", {
        "id": "bot-agy-123", "name": "Research",
        "model": {"provider": "antigravity", "model": "gemini-4-neon", "thinking": "high"},
    }, True),
    ("Agent definition with an unknown field", "Bot", {"id": "bot-x-123", "name": "X", "admin": True}, False),
    ("Agent definition with a schedule at an invalid time", "Bot", {
        "id": "bot-x-123", "name": "X", "triggers": [{"id": "t1", "kind": "schedule", "every": "day", "at": "25:00", "prompt": "p"}],
    }, False),
    ("Agent definition with a fresh_thread schedule", "Bot", {
        "id": "bot-x-123", "name": "X", "triggers": [
            {"id": "t1", "kind": "schedule", "every": "week", "day": "sun", "at": "09:00", "fresh_thread": True, "prompt": "p"},
        ],
    }, True),
    ("Agent definition with an invalid fresh_thread value", "Bot", {
        "id": "bot-x-123", "name": "X", "triggers": [{"id": "t1", "kind": "schedule", "every": "day", "fresh_thread": "yes", "prompt": "p"}],
    }, False),
    ("Annotation (note)", "Annotation", {
        "annotation_id": "ann-0042", "client_key": "note-0123456789", "path": "Projects/A/Launch plan.md",
        "doc_blob": "0" * 64, "tool": "pen",
        "anchor": {"lines": [14, 14], "quote": {"exact": "March 6", "prefix": "Content locks on ", "suffix": ". Maya"},
                   "to": {"lines": [6, 6], "quote": {"exact": "## Milestones"}}},
        "ink": {"paths": ["M10 20 L30 40"], "frame": {"width": 720, "height": 1840}},
        "instruction": "move to the 9th", "attachment_id": None, "status": "applied",
        "thread_id": "0e90dd1f-5fa6-44dd-96c8-1494dd06e263", "bot_id": "bot-a-123", "sent_at": NOW, "sent_blob": "1" * 64,
        "created_at": NOW,
    }, True),
    ("Annotation with an unknown status", "Annotation", {
        "annotation_id": "a", "client_key": "note-0123456789", "path": "x.md", "tool": "pen",
        "status": "maybe", "created_at": NOW,
    }, False),
    ("Annotation for a space card comment", "Annotation", {
        "annotation_id": "ann-card-1", "client_key": "note-card12345",
        "path": "Projects/Website Relaunch/Space/index.html",
        "tool": "select", "anchor": {"card": "timeline", "label": "Timeline"},
        "instruction": "Show dates as weeks", "status": "applied",
        "sent_at": NOW, "sent_blob": "1" * 64, "space_hash": "2" * 64,
        "created_at": NOW,
    }, True),
    ("Annotation with an invalid card id", "Annotation", {
        "annotation_id": "ann-card-bad", "client_key": "note-card12345",
        "path": "Projects/Website Relaunch/Space/index.html",
        "tool": "select", "anchor": {"card": "Bad Card!"},
        "instruction": "fix", "status": "draft", "created_at": NOW,
    }, False),
    ("Annotation with multi-user attribution (ADR 0014)", "Annotation", {
        "annotation_id": "ann-usr-1", "client_key": "note-user12345",
        "path": "Projects/A/Launch plan.md", "tool": "select",
        "instruction": "tighten intro", "status": "draft",
        "user_id": "usr-alice1", "author_name": "Alice",
        "created_at": NOW,
    }, True),
]


def main() -> int:
    schemas, registry = load_registry()
    print(f"loaded {len(schemas)} schemas from docs/specs/")
    failures = 0
    for label, title, instance, should_pass in CASES:
        validator = Draft202012Validator(by_title(schemas, title), registry=registry)
        errors = list(validator.iter_errors(instance))
        passed = not errors
        if passed == should_pass:
            print(f"  PASS  {label}")
        else:
            failures += 1
            detail = errors[0].message if errors else "unexpectedly valid"
            print(f"  FAIL  {label}: {detail}")
    print(f"\n{len(CASES) - failures}/{len(CASES)} checks behaved as expected")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
