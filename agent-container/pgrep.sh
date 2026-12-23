#!/bin/sh
# Installed as /usr/local/bin/pgrep, pkill and pidwait, ahead of /usr/bin on PATH.
# An agent's Bash call runs in a shell whose command line holds the whole command, so pgrep -f
# would match that shell: a loop waiting for a process to exit never ends, and pkill -f kills it.
# procps 4 skips pgrep's ancestors with --ignore-ancestors, as macOS pgrep does by default.
# procps 4 turns non-ASCII command-line bytes into "?" outside a UTF-8 locale, and the image sets none.
export LC_CTYPE="${LC_CTYPE:-C.UTF-8}"
exec "/usr/local/lib/gamut/procps/${0##*/}" --ignore-ancestors "$@"
