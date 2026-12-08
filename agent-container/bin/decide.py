#!/usr/bin/env python3
"""Ask the decision model a yes/no question about some text, through the app.

    python3 /opt/gamut/bin/decide.py --yesno "Does this command delete files outside /workspace?" < input.json
    python3 /opt/gamut/bin/decide.py --yesno "..." --state "rm -rf /tmp/x"

The text is --state, or stdin when --state is not given (a hook's input JSON).
Prints the app's answer as JSON: {"source", "answers": {"answer": {...}}}.

With --block-above P it acts as a command hook instead: it prints nothing on
stdout, exits 2 with the question on stderr when the probability of "yes" is
above P, and exits 0 otherwise. A refused answer or a failed call also exits 0,
with the reason on stderr, so a hook never blocks work because the model could
not answer.
"""

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from gamut_host import HostError, decide  # noqa: E402

QUESTION = "answer"


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Ask the decision model a yes/no question about some text.")
    parser.add_argument("--yesno", required=True, help="The yes/no question to ask about the text.")
    parser.add_argument("--state", help="The text to ask about. Read from stdin when not given.")
    parser.add_argument("--block-above", type=float, metavar="P",
                        help="Hook mode: exit 2 when the probability of yes is above P (0 to 1).")
    args = parser.parse_args(argv)
    if args.block_above is not None and not 0 <= args.block_above <= 1:
        parser.error("--block-above must be between 0 and 1")
    return args


def yes_probability(result):
    """The probability of yes, or None when the model refused."""
    answer = (result or {}).get("answers", {}).get(QUESTION) or {}
    if answer.get("type") != "yesno":
        return None
    return answer.get("probability")


def main(argv):
    args = parse_args(argv)
    state = args.state if args.state is not None else sys.stdin.read()
    request = {"state": state, "questions": {QUESTION: {"type": "yesno", "instructions": args.yesno}}}
    hook_mode = args.block_above is not None
    try:
        result = decide(request)
    except HostError as error:
        print(f"decide.py: no answer: {error}", file=sys.stderr)
        return 0 if hook_mode else 1
    if not hook_mode:
        print(json.dumps(result))
        return 0
    probability = yes_probability(result)
    if probability is None:
        print("decide.py: the model refused to answer; continuing.", file=sys.stderr)
        return 0
    if probability > args.block_above:
        print(f"Blocked: {args.yesno} (yes, probability {probability:.2f})", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
