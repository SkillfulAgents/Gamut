# GitHub drives

Choose GitHub in the drive dialog, connect an account, then select a repository, branch and folder.
Selecting the branch root includes the whole repository.
Only the connected account's owner can browse repositories or create the drive.
The definition stores the repository's numeric ID, branch and folder, plus display names.
GitHub calls use that ID, so a repository rename or transfer preserves its identity.

The host keeps one git copy per drive, shared by every agent that mounts it.
The agent's container mounts it with ArtifactFS, which speaks git to the host.
The host talks to GitHub over REST through the connected account, so no GitHub token reaches the container or the host.

## The host copy

Objects live in the blob store, one key per object at `git/<volume id>/<sha>`, holding git's header and the deflated body.
The drive's `sync` state, kept in its definition's config, holds the host head, the GitHub commit it mirrors, the ref's ETag, the last check, import progress and status.
A folder drive's copy is the folder's subtree, so its tree IDs match git's own for that folder.

The ref listing, the app's drive view and the drive's health check run the same check, at most once every 30 seconds per drive. Object requests never reach GitHub.
The check sends the ETag, and GitHub answers an unchanged branch with a 304 that costs no rate limit.
A moved branch queues an import job (`github-drive.import`) and the listing waits up to 10 seconds for it.
The import lists GitHub's tree, then fetches only blobs whose folder changed since the host's copy.
The first copy, and a change over 32 files or 8 MB, read one tarball instead.
It then writes one snapshot commit on top of the host head, with GitHub's message, author and a `GitHub-Commit:` trailer.
Snapshots are deterministic, so importing the same GitHub commit twice makes the same commit.
An agent's start waits up to 20 seconds for a drive's first copy, and mounts the drive once the copy is done, up to 2 minutes later.

A refused check (revoked account, deleted branch) marks the drive `paused` and serves the copy as it is.
An import whose five quick retries (about 2 minutes) run out does the same, with its error, and keeps retrying with a doubling, jittered wait up to 15 minutes until it lands or GitHub moves. GitHub refusing access pauses the drive at once, on the same retry schedule.
The app queues pending imports again when it starts.
While GitHub is rate limiting or down, the host serves the copy and checks again next interval.
The drive card shows `Sync paused` with GitHub's reason.

## The git route

The container reaches `/api/volumes/<attachment id>/git`, the attachment WebDAV uses, with its agent token.
`git-upload-pack` reads and `git-receive-pack` writes, so a read-only attachment refuses pushes.
Fetches speak protocol v2 with `filter=blob:none`, so a clone gets commits and trees.
Packs carry whole objects with no deltas.
Pushes speak protocol v0, and must be one fast-forward of the drive's branch, merges included.
A push body is read whole, up to 20 MB, then its pack is capped at 50,000 objects and 16 MB inflated, checked as each object inflates.

## Publishing a push

The host diffs the pushed tree against its head and refuses the whole push, naming each path, when it changes files over 700 KB, links, submodules, `.github/workflows/`, or adds a path a `.gitignore` excludes, including one `git add -f` forced past the drive's own.
A push with over 3,000 changed paths, 100 new files or 10 MB is refused before any GitHub write.
Deleting a link or submodule is refused too, as main refused it.
Otherwise the host sends the new blobs, then one tree call with only the changed paths on GitHub's own tree, checks GitHub built the pushed folder, and creates one commit with the tip's message and author.
Paths the host does not hold stay as GitHub has them.
Write access is read again before publishing, so access removed during the upload refuses the push.
A per-drive lease then covers only the last three steps: read GitHub's ref, move it with GraphQL `updateRefs` and `beforeOid`, and write the row.
GitHub moved since the copy: the push is refused with "run git pull (merge) and push again", and the host checks GitHub so that pull brings the new commit.
The pushing agent gets one proxy audit row for the ref move.

## In the container

ArtifactFS fetches each drive from the host every 30 seconds and never moves its branch.
After each round the container fast-forwards a drive that has no local changes or unpushed commits, and rereads its INDEX.md.
A read-only drive drops the agent's edits every round and is reset to its branch instead.
Making a GitHub drive read-only asks first, since the agent's uncommitted edits go.
After a drive mounts, the container downloads its branch's files in the background, in batches, so `git status` rarely fetches them one at a time.
Files of earlier commits download only when read.
ArtifactFS keeps its data under `/workspace`, so unpushed commits survive a restart.

## People and the app

The drive page lists and reads the host copy, after the same 30-second check.
Writes from the app are refused: the drive changes only by an agent's push.

## Lifecycle

Deleting a drive deletes its row and queues `github-drive.delete`, which removes every object reachable from its last head.
Each attachment has its own copy in the agent, so detaching loses the agent's unpushed commits and uncommitted changes.

## Unpushed work

After each 30-second round, and when it stops, the container sends the host each drive's state when it changed: commits not on the branch, commits it is behind, and changed paths not committed.
The host keeps one report per agent and drive, and drops it when the attachment goes.
The drive card shows `Unpushed` with the counts, and the detach dialog says how much the agent would lose.
A read-only drive keeps commits made while it was writable, and stays behind its branch until they are pushed.

## Moving from the old engine

Before git, the desktop app kept a file copy per drive at `getDataDir()/volumes/<volume id>/`, pushing writes on a timer.
That folder stays as the drive's recovery copy, as it was at the upgrade: nothing in it is pushed.
While its `edits.json` names files GitHub may lack, the drive card shows `Unsynced files` with the folder's path, and the agent is told to tell the person.
Deleting the drive deletes the recovery copy, and the delete dialog counts its files.
