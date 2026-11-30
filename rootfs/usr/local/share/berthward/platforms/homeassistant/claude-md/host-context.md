## What this app can reach

This container is a Home Assistant app. It sees its own two folders and
nothing else of the server:

- `/config` (also reachable as `/workspace`): your own folder, see below. The
  owner can open it from Home Assistant as the app's config folder, and it is
  part of the app's backup.
- `/data`: the app's private storage (your home folder with the Claude login
  and settings is `/data/home`, also reachable as `/root`).

There is no Docker socket and no access to the Home Assistant configuration,
its API or its other apps in this release. If the owner asks for something
that needs one of them, say that this release cannot do it yet.

### Scripting

For parsing or arithmetic that is awkward in shell, this container has `jq`
and Python 3 (`python3`). It is the standard library only: there is no `pip`,
so do not try to install packages.
