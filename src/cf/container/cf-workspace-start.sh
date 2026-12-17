#!/bin/sh
# Runs first in the agent's Cloudflare Container, as root: starts the cf-workspace-server as claude
# (gamut-start drops to claude), and leaves one root helper for the one thing that server cannot do.
# Files that a start leaves in R2 show under /workspace through an overlay (cold-files.mjs), and
# only root may mount one.
#
# The helper reads one word from a pipe that only claude can open. "mount" makes the overlay; any
# other word, or no pipe, makes nothing. Then the helper is gone. The server gives its word, or
# removes the pipe, before it launches the agent: the agent and the server are both claude, so a
# way to mount that outlived the launch would be the agent's too, and an overlay laid over a
# workspace in use hides every file from the next save. The ended helper stays in the process table:
# the server, as PID 1, is Node, which does not collect a child it did not start.
set -e
COLD=/var/lib/gamut/cold
PIPE=$COLD/mount

rm -f "$PIPE"
mkfifo -m 600 "$PIPE"
chown claude:claude "$PIPE"
(
  read -r word < "$PIPE" || true
  rm -f "$PIPE"
  [ "$word" = mount ] || exit 0
  # The folders are claude's, and only the server has run as claude so far.
  exec /usr/bin/mount -t overlay overlay -o "nosuid,nodev,lowerdir=$COLD/files,upperdir=$COLD/local,workdir=$COLD/work,redirect_dir=on,metacopy=on,xino=off" /workspace
) &

exec gamut-start node /opt/gamut/cloudflare/cf-workspace-server.mjs
