#!/bin/sh
# Starts the agent server, or the command given, as claude. A runtime whose /dev/fuse
# is root-only (Apple Container) starts the image as root: open the device to all users
# so claude can mount volumes, then drop to claude. If the drop fails, so does the start.
set -e
[ $# -gt 0 ] || set -- node dist/server.js
# The server does not reap: a process orphaned under it (agent-browser's daemons and Chrome
# once the browser closes, whatever the agent leaves running in the background) would stay
# a zombie, holding a PID, until the container stops. tini runs the command, as claude like
# it, and adopts and reaps them: as PID 1, or as subreaper where the runtime keeps PID 1. It
# passes signals on, so a stop still reaches the server's SIGTERM handler. A start under one
# already (Cloudflare's workspace server starts this again) leaves its orphans to that one.
if [ -z "$GAMUT_REAPER" ] && command -v tini >/dev/null 2>&1; then
  export GAMUT_REAPER=tini
  set -- tini -s -- "$@"
fi
if [ "$(id -u)" = 0 ]; then
  if [ -e /dev/fuse ]; then chmod 666 /dev/fuse; fi
  # No-new-privs (Lambda MicroVM) disables the setuid fusermount3, so a root helper mounts instead.
  # Started with or without volumes: a drive added to a running agent mounts through it too.
  # A helper that fails to start leaves volumes unmounted, not the agent down.
  if grep -q '^NoNewPrivs:[[:space:]]*1' /proc/self/status; then
    env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin /usr/local/lib/gamut/fusermount-helper serve && mount --bind /usr/local/lib/gamut/fusermount-helper /usr/local/bin/fusermount3 ||
      echo "fusermount helper unavailable, volumes will not mount" >&2
  fi
  exec setpriv --reuid=claude --regid=claude --init-groups "$@"
fi
exec "$@"
