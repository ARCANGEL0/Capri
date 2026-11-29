#!/usr/bin/env python3
"""Regression checks for Capri runtime input-state decisions."""
import importlib.util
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

print("runtime input-state regressions passed")
