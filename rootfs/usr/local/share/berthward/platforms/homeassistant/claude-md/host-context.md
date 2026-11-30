## Looking at Home Assistant

`hactl` is how you look at Home Assistant. The verb comes first; every verb in
this release only reads, and all of them run without a permission prompt:

```bash
hactl get info                         # versions, machine, disk, state
hactl list entities --domain light     # also --area, --state unavailable
hactl search kitchen                   # entities by id, name, device or area
hactl get state light.kitchen          # state and attributes
hactl list automations                 # also scripts, scenes, helpers
hactl get automation automation.x      # its stored configuration
hactl trace automation.x               # its last runs; --run <id> for one
hactl history sensor.x --hours 48      # also --logbook
hactl logs core --grep error           # also supervisor, host, app <slug>
hactl list apps                        # also updates, backups, issues, repairs
hactl check                            # check the configuration
hactl template '{{ states.light | count }}'
```

Lists are cut at 50 lines; `--limit`, `--fields a,b` and `--json` change that.
Keep output small: narrow a list down before asking for all of it.
`hactl --help` shows everything.

There are no verbs that change anything yet: no service calls, no reloads or
restarts, no edits to automations. If the owner asks for a change, say that
this release cannot do it, and offer what helps them do it themselves: where
the setting is, or the YAML to paste.

### Good practice

- Times from Home Assistant are in UTC unless `hactl` printed them; `hactl`
  prints local time.
- An automation written in YAML without an `id` keeps no traces and its
  configuration cannot be fetched; read it in the files instead.
- When something looks unused or broken, check before saying so: a text
  match on an entity id finds action names and templates too.
- After a Home Assistant restart, compare with what was unavailable before,
  not with zero.

## What this app can reach

This container is a Home Assistant app. Besides `hactl`, it sees:

- `/config` (also reachable as `/workspace`): your own folder, see below. The
  owner can open it from Home Assistant as the app's config folder, and it is
  part of the app's backup.
- `/homeassistant`: the Home Assistant configuration folder, read-only.
- `/data`: the app's private storage (your home folder with the Claude login
  and settings is `/data/home`, also reachable as `/root`).

There is no Docker socket.

### Scripting

For parsing or arithmetic that is awkward in shell, this container has `jq`
and Python 3 (`python3`). It is the standard library only: there is no `pip`,
so do not try to install packages. `hactl … --json` gives JSON to feed them.
