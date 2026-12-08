#!/usr/bin/env python3
"""Ask the decision model a yes/no question about some text, through the app.

    python3 /opt/gamut/bin/decide.py --yesno "Does this command delete files outside /workspace?" < input.json
    python3 /opt/gamut/bin/decide.py --yesno "..." --state "rm -rf /tmp/x"

The text is --state, or stdin when --state is not given (a hook's input JSON).
Prints the app's answer as JSON: {"source", "answers": {"answer": {...}}}.
Exits 1 with the reason on stderr when the app gives no answer.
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
    return parser.parse_args(argv)


def main(argv):
    args = parse_args(argv)
    state = args.state if args.state is not None else sys.stdin.read()
    request = {"state": state, "questions": {QUESTION: {"type": "yesno", "instructions": args.yesno}}}
    try:
        result = decide(request)
    except HostError as error:
        print(f"decide.py: no answer: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
