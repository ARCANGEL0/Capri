#!/usr/bin/env python3
"""Regression checks for Capri runtime input-state decisions."""
import importlib.util
import json
import os
import sqlite3
import tempfile
from pathlib import Path


HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("capri_runtime_server", HERE / "capri_runtime_server.py")
runtime = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runtime)


class FakeProcess:
    @staticmethod
    def poll():
        return None


class FakeSession:
    def __init__(self, text, agent="codex", approval=None, kind="agent"):
        self.agent = agent
        self.approval = approval
        self.done = False
        self.kind = kind
        self.last_output_at = 0
        self.process = FakeProcess()
        self.text = text

    def recent_output(self):
        return self.text


hooks_modal = (
    ">_ OpenAI Codex (v0.172.0) loading Resuming session… "
    "Hooks need review 11 hooks are new or changed. "
    "Hooks can run outside the sandbox after you trust them. "
    "› 1. Review hooks 2. Trust all and continue"
    "3.Continuewithouttrusting(hookswon'trun)enter confirm · esc skip"
)
assert runtime.codex_hook_review_prompt(hooks_modal), "hooks review modal must be recognized"
assert runtime.agent_input_ready(FakeSession(hooks_modal)) == (False, "Choose an option first")
assert "Choose an option first" in runtime.BLOCKED_INPUT_STATES

plain_prompt = "❯ Ask Codex to do anything ? for shortcuts"
assert not runtime.codex_hook_review_prompt(plain_prompt)
assert not runtime.numbered_option_prompt(plain_prompt)
assert runtime.agent_input_ready(FakeSession(plain_prompt)) == (True, "")

option_modal = "1. Review hooks 2. Trust all and continue enter confirm · esc skip"
assert runtime.numbered_option_prompt(option_modal)
assert runtime.agent_input_ready(FakeSession(option_modal)) == (False, "Choose an option first")

working = "✻ Thinking…\n❯ "
assert runtime.agent_input_ready(FakeSession(working)) == (False, "Agent is working")
assert "Agent is working" not in runtime.BLOCKED_INPUT_STATES, "busy sends must still be queued"

# Selector answers take a separate path so they are not blocked by the guard
# that keeps ordinary chat text out of an open option picker.
assert runtime.choice_payload(" 2 ") == "2"
assert runtime.choice_payload("trust-all") == "trust-all"
for invalid in ("", "x" * 65, "2\nallow all"):
    try:
        runtime.choice_payload(invalid)
    except ValueError:
        pass
    else:
        raise AssertionError(f"invalid choice accepted: {invalid!r}")

# OpenCode's CLI reports `updated`, not `updatedAt`. Missing that field sent
# every session to the bottom of the saved list.
original_command_path = runtime.command_path
original_popen = runtime.subprocess.Popen
try:
    runtime.command_path = lambda agent: "/usr/bin/opencode"

    class FakeOpencodeProcess:
        returncode = 0

        def __init__(self, *args, **kwargs):
            pass

        def communicate(self, timeout=None):
            return json.dumps([{
                "id": "ses_recent",
                "title": "Recent OpenCode session",
                "updated": 1795974512594,
                "created": 1795772513566,
                "directory": "/home/arcxlo",
            }]), ""

    runtime.subprocess.Popen = FakeOpencodeProcess
    cli_sessions = runtime.cli_sessions("opencode")
    assert cli_sessions[0]["id"] == "ses_recent"
    assert cli_sessions[0]["updatedAt"] == 1795974512594, "OpenCode's updated field must set last-used order"
    assert cli_sessions[0]["cwd"] == "/home/arcxlo"
finally:
    runtime.command_path = original_command_path
    runtime.subprocess.Popen = original_popen

# CLI sessions are not all in the local SQLite file, so both sources count.
original_cli_sessions = runtime.cli_sessions
original_opencode_sessions = runtime.opencode_sessions
try:
    runtime.cli_sessions = lambda agent: [{"id": "from-cli", "agent": "opencode", "updatedAt": 2}]
    runtime.opencode_sessions = lambda: [{"id": "from-db", "agent": "opencode", "updatedAt": 1}]
    merged = runtime.saved_opencode_sessions()
    assert [item["id"] for item in merged] == ["from-cli", "from-db"]
finally:
    runtime.cli_sessions = original_cli_sessions
    runtime.opencode_sessions = original_opencode_sessions

# CLI-only OpenCode sessions are absent from the local SQLite file. Their
# export contains user text and assistant `content[].type == "text"` parts;
# reasoning and tool parts must stay off the glasses.
export_data = {
    "messages": [
        {"id": "m1", "type": "user", "text": "Show old chat"},
        {"id": "m2", "type": "assistant", "content": [
            {"type": "reasoning", "text": "internal scratchpad"},
            {"type": "tool", "text": "tool payload"},
            {"type": "text", "text": "Answered from CLI export."},
        ]},
    ]
}
parsed = runtime.opencode_export_turns(export_data)
assert parsed == [
    {"role": "user", "text": "Show old chat"},
    {"role": "assistant", "text": "Answered from CLI export."},
], "export parser must keep only dialogue"

original_command_path = runtime.command_path
original_run = runtime.subprocess.run
original_db = os.environ.get("OPENCODE_DB")
export_calls = []
try:
    with tempfile.TemporaryDirectory() as directory:
        database = Path(directory) / "opencode.db"
        connection = sqlite3.connect(database)
        connection.execute("create table message (id text, data text, time_created integer, session_id text)")
        connection.execute("create table part (message_id text, data text, time_created integer)")
        connection.close()
        os.environ["OPENCODE_DB"] = str(database)

        runtime.command_path = lambda agent: "/usr/bin/opencode"

        class FakeExportProcess:
            returncode = 0
            stdout = json.dumps(export_data)
            stderr = ""

        def fake_export_run(command, **kwargs):
            export_calls.append((command, kwargs))
            return FakeExportProcess()

        runtime.subprocess.run = fake_export_run
        history = runtime.opencode_history("ses_cli_only")
        assert history == parsed, "empty DB must fall back to CLI export"
        command, kwargs = export_calls[0]
        assert command == ["/usr/bin/opencode", "session", "export", "ses_cli_only"]
        assert kwargs["timeout"] >= 10, "export timeout must allow a full transcript"
finally:
    runtime.command_path = original_command_path
    runtime.subprocess.run = original_run
    if original_db is None:
        os.environ.pop("OPENCODE_DB", None)
    else:
        os.environ["OPENCODE_DB"] = original_db

print("runtime input-state regressions passed")
