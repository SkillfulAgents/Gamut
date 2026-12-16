#!/usr/bin/env python3
"""Read only the part of a side chat shared in this session, newest page first."""

import argparse
import json
import os
import sys
import uuid

sys.dont_write_bytecode = True
from gamut_host import HostError, side_chat_reference  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("message_uuid", type=uuid.UUID)
    parser.add_argument("--before", type=uuid.UUID, help="earlier page cursor returned by the host")
    args = parser.parse_args()
    session = os.environ.get("GAMUT_SESSION_ID")
    if not session:
        parser.error("A current session is required.")
    try:
        page = side_chat_reference(session, str(args.message_uuid), str(args.before) if args.before else None)
    except HostError as error:
        sys.exit(str(error))
    print(json.dumps(page, ensure_ascii=False))


if __name__ == "__main__":
    main()
