# GitHub drives

Choose GitHub in the drive dialog, connect an account, then select a repository, branch and folder.
Selecting the branch root includes the whole repository.
Only the connected account's owner can browse repositories or create the drive.
The definition stores the repository's numeric ID, branch and folder, plus display names.
Reads use that ID, so a repository rename or transfer preserves its identity.
The label uses names saved at creation.
Agents' changes reach the branch only as git pushes from the agent's container.

## Git clone

Every GitHub drive is a git clone in the agent's container. Git's token comes from Gamut's GitHub App: the host asks the platform for a token to the drive's repository, as the connection's owner, and reuses it until its last 5 minutes. The repository's owner must install the app first. Until then the drive stays out of the agent's start, and the banner links to the install page. A dev build can set `SUPERAGENT_DEV_GITHUB_DRIVE_TOKEN` instead.
The container clones the branch blobless into `/workspace/.drives/<attachment>` and links `/mounts/<name>` to it.
A folder drive uses sparse checkout and links to the folder, so the agent sees only that folder.
The folder is a view, not a boundary: git can read and push any file in the repository, and the agent note says so.
A first clone has 40 seconds. A slower one leaves the drive out of that start, and the next start clones again.
A restart only fetches, so local commits and uncommitted edits survive.
The agent note says to run `git pull --rebase` before starting work in the drive.
When an agent's push moves the drive's branch, the host adds a hidden system message to the open sessions (running, or waiting on the user) of every other agent with the drive, telling it to pull. It starts no turn. Pushes made on GitHub directly send no message.
The container's token reaches git through its environment, scoped to the drive route, never through a command line or the clone's config.
Git reaches GitHub through the host's `/api/volume-git/<attachment>` route, which adds the token. A push may not delete the drive's branch, and a read-only attachment cannot push.
After a rename or transfer, GitHub redirects the saved name. The host answers that request with "the repository moved on GitHub, try again" and reads the repository's current name by its ID for the next one.
Each push through the route writes one proxy audit entry for the agent, with GitHub's HTTP status.
The host's file views read the branch on GitHub through the connected account, cached for 30 seconds, and refuse writes.
Symlinks and submodules are left out of the host's file views.
Deleting a drive's definition drops its cached listing and any old host copy (below), unpushed changes included.

## Drives the host used to copy

Before every GitHub drive was a git clone, the host kept a copy of the drive under `getDataDir()/volumes/<drive id>/` and pushed the agents' changes from it.
That folder stays on disk until the drive is deleted. Nothing publishes or removes it at load.
Each container start reads only its `edits.json`.
While that file names changes GitHub may lack (unpushed, held or blocked), or cannot be read, the agent's prompt gets one line for the drive: those changes may not have reached GitHub, and the agent tells the person to check GitHub and redo what is missing.
A read-only attachment sends that line too.
Files a `.gitignore` excluded were never recorded in `edits.json`, so they get no line.
