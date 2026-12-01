## Looking at Home Assistant

`hactl` is how you look at Home Assistant. The verb comes first; every verb in
this section only reads, and all of them run without a permission prompt:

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
hactl list protected                   # entities the owner has put off limits
hactl template '{{ states.light | count }}'
```

Lists are cut at 50 lines; `--limit`, `--fields a,b` and `--json` change that.
Keep output small: narrow a list down before asking for all of it.
`hactl --help` shows everything.

## Changing Home Assistant

These verbs change something. None of them runs without the owner's approval,
and the approval shows the command exactly as you wrote it, so write it so
that it can be understood on its own:

```bash
hactl call light.turn_on light.kitchen brightness=200
hactl call climate.set_temperature climate.living_room temperature=21
hactl reload automation            # also all, core, script, scene, template …
hactl check restart                # first: what a restart would interrupt
hactl restart --idle               # the command `hactl check restart` printed
hactl update core                  # also supervisor, os, app <slug>
hactl backup create --name "Before the update"
hactl app restart core_mosquitto   # also start, stop
```

- **Calls.** `hactl call <domain.service> <entities> key=value …`; a `-`
  adds a JSON object from standard input for longer data. After the call it
  shows each entity's state before and now. "Called" is not "done": if the
  state did not change, say so, and do not call again without asking.
- **One thing at a time.** One call per change, so each approval is one
  decision. When something does not help, put it back.
- **Reload, not restart,** when a reload is enough. `hactl reload` checks the
  configuration first and refuses when it is not valid.
- **Restart.** Always `hactl check restart` first. It lists what is active
  (a moving cover, a running script, a timer) and prints the command to use;
  that command carries the list, so the owner sees it when approving. When
  something is active, send the owner a message that says so in plain words
  before the restart command: the command alone is not the telling. `hactl restart` refuses if the
  list is no longer true, saves the Core log (a restart clears it) and the
  list of unavailable entities under `ha-restarts/` in your folder, waits
  for Core, and reports only what became unavailable. Some integrations
  need a minute: `hactl check after-restart` compares again.
- **Updates** of Core and apps make a backup first unless told otherwise.
  They can take minutes; `hactl get info` shows the versions afterwards.
- **Protected entities.** The owner can list entities you must never act on
  in `ha-protected.txt` in your folder. `hactl list protected` shows them.
  Editing that file asks the owner; do not propose taking something off it.
- **Scheduled prompt tasks are read-only.** There is nobody to ask, so every
  verb in this section is refused there. Report; do not act.
- Not possible from here: restarting or shutting down the host, restoring a
  backup, installing or removing apps, and changing dashboards, areas or the
  entity and device registries. Offer the steps for the owner to do it.

## Building automations, scripts, scenes and helpers

```bash
hactl get automation automation.morning_lights     # what is stored now
hactl diff automation automation.morning_lights <<'EOF'   # what would change
alias: Morning lights
triggers:
  - trigger: time
    at: "06:30:00"
actions:
  - action: light.turn_on
    target:
      entity_id: light.kitchen
EOF
hactl set automation automation.morning_lights <<'EOF'    # asks the owner
…the same configuration…
EOF
hactl set automation new <<'EOF' …        # a new one; also: set script <name>,
hactl set helper input_boolean new <<'EOF' …   # set scene <id>, set helper <domain> <id>
hactl remove automation automation.x     # asks; a copy is saved first
hactl restore automation <id>            # the copy saved before the last change
hactl list saved                         # every saved copy
```

The configuration goes on standard input, as YAML or JSON, in the same
command, so the owner reads all of it in the approval. It is the whole
configuration, not a patch: start from `hactl get …`, change what is asked,
and send everything.

- **Look first.** `hactl get` what is there and `hactl diff` your version
  against it before you ask. Show the owner the difference in words.
- **Never guess an entity id or a service.** `hactl search` and `hactl list
  services --domain …` tell you what exists. A wrong id makes an automation
  that validates and does nothing.
- **Never change an id.** `set` refuses it: traces, history and the entity
  hang on the id. A new automation gets its id from `set automation new`.
- **One change per approval,** and the smallest that does the job. Keep the
  style that is there: do not rewrite `service:` to `action:` or reorder keys
  you were not asked to touch.
- **What `set` does around the write:** it validates an automation with Home
  Assistant first, saves the configuration as it was under `ha-saved/` in
  your folder, writes, then reads back and tells you if Home Assistant stored
  something else. Read that output; "Updated" alone is not verification.
- **Then check that it works:** the entity exists and is on (`hactl list
  automations`), and after it should have run, `hactl trace` shows the run.
  Do not trigger it yourself to test unless the owner asks.
- **Undo is `hactl restore`,** not a second edit from memory.
- **Never remove something because it looks unused.** Search for its id in
  other automations, scripts and the files under `/homeassistant` first, say
  what you found, and let the owner decide.
- **Protected entities** cannot appear anywhere in a configuration you write,
  and a script, automation or scene that names one cannot be started.
- **Written in YAML, not in the editor?** `hactl get` says so (it has no id).
  Such an automation is in the files under `/homeassistant`: see the next
  section.

## Editing the YAML files

Some things have no API: `configuration.yaml`, packages, entities and
automations written by hand in YAML. `hactl edit` changes those files, and it
is the only way you write there (the edit tools are closed for the folder,
and a shell command that writes into it asks with a reason).

```bash
hactl edit configuration.yaml <<'EOF'
<<<<<<< OLD
recorder:
  purge_keep_days: 10
=======
recorder:
  purge_keep_days: 30
>>>>>>> NEW
EOF
hactl restore file configuration.yaml    # the file as it was before
```

Each block is the text as it is now, exactly, and the text it becomes; a
command may carry several blocks. An empty old text adds the new text at the
end of the file, or makes a new file. The owner sees the blocks in the
approval, so keep each one to what changes plus the lines needed to find it.

- **The API comes first.** Anything `hactl set` can change goes through
  `hactl set`, also when it is stored in `automations.yaml`, `scripts.yaml`
  or `scenes.yaml`; `hactl edit` refuses those three files.
- **Read the file first,** right before the edit: Home Assistant or the
  owner may have changed it since you last looked, and the old text has to
  match exactly, once.
- **Refused:** `.storage`, `secrets.yaml`, hidden files, `custom_components`,
  `www`, and anything that is not a YAML file. For a secret, write
  `!secret <name>` and ask the owner to add the value to `secrets.yaml`.
- **What `hactl edit` does around the write:** it saves the file as it was
  under `ha-saved/file/`, refuses a result that is not YAML, writes, and runs
  Home Assistant's configuration check. If the check fails, or warns of
  something it did not warn of before (an integration that does not exist is
  only a warning), it puts the file back and shows why.
- **Nothing is loaded by the edit.** Then `hactl reload <domain>` where a
  reload is enough, or `hactl restart` (after `hactl check restart`) for
  settings such as `recorder`, `logger` or `http`. Say which one it needs.
- **A reload only reaches what is already loaded.** The first section of an
  integration in the configuration (the first `template:`, the first
  `mqtt:`) is not picked up by `hactl reload <domain>`, which says the
  domain cannot be reloaded, nor by `hactl reload all`, which succeeds and
  loads nothing new. It needs a restart. So after any edit, look for the
  entity or the setting (`hactl get state …`) before you say it is done.
- **Keep the style of the file:** its indentation, its quoting, its old
  syntax (`service:`, `platform:`). Do not reformat what you were not asked
  to change.
- **New YAML entities get a `unique_id`,** and new YAML automations an `id`,
  or they cannot be managed or traced later. Never change an existing one.
- **A rename touches more than one place:** search the files, the automations
  and the dashboards for the old entity id, change every reference you can,
  list the ones you cannot (dashboards, Node-RED), and verify one device at
  a time.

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
