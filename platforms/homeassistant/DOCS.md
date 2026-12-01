# Berthward

## What this release does

- **Discord:** talk to Claude through your own Discord bot. Anything that
  needs permission is asked with Allow / Deny buttons.
- **Monitoring tasks:** scheduled checks that post to Discord when something
  needs attention.
- **The Claude session:** the *Berthward* panel in the sidebar.

It can **look at Home Assistant**: entities and their history, automations
and their traces, apps, updates, backups, repairs and logs.

It can **operate Home Assistant**, and asks you before each change: call a
service (switch a light, set a temperature, run a script), reload, restart
Home Assistant, update Core, the Supervisor, the operating system or an app,
make a backup, start and stop apps.

It can **build**: create, change and remove automations, scripts, scenes and
helpers, the ones Home Assistant's own editors manage. The request you
approve contains the whole new configuration. On Discord, a change to
something that exists also shows **what changes** above it: the lines that
differ from what Home Assistant has now, `-` as it is and `+` as it would
become. That part is read when the request is posted; what you allow is the
configuration below it. Before every change the old
configuration is saved in `ha-saved` in the app's config folder, and
"restore" brings it back.

It can **edit the YAML files** that have no editor in Home Assistant, such as
`configuration.yaml` and packages. The request you approve shows the text as
it is and the text it becomes. The file is saved first, and Home Assistant's
configuration check runs right after the change: if it fails, or warns of
something new, the file is put back. `secrets.yaml`, `.storage` and the folders Home Assistant or HACS
manage are never edited.

Claude does both with a helper called `hactl`, which uses the Supervisor's
and Home Assistant's own APIs. What only reads, Claude does without asking
you. Everything that changes something is asked on Discord (or in the panel)
with the full command, and nothing happens until you allow it. Files that
hold credentials (`secrets.yaml`, the sign-in data, key files) are closed to
Claude, for reading and for writing.

## Protected entities

Some things should never be switched by an assistant: the relay that feeds a
panel, a door lock, the heater in the bathroom. List them in
`ha-protected.txt` in the app's config folder, one entity per line; `*`
stands for any characters (`lock.*`). A service call that targets one of
them is refused, also after you allowed it on Discord, until you remove the
line. Claude has to ask you before it can edit that file.

This covers calls that name the entity, its area or its device, and it looks
inside scripts, automations and scenes: Claude cannot start one that names a
protected entity, and cannot write one either. With protected entities set,
one that is written in YAML without an id cannot be started at all, because
nobody can see what it switches. What is not caught: a template that puts
the entity's name together from pieces.

## Restarts

Before a restart Claude checks what is active, such as a moving cover or a
running script, and the request you approve lists it. The restart saves the
log and the list of unavailable entities first (in `ha-restarts` in the
config folder) and afterwards reports only what became unavailable.

## Monitoring tasks

A task is a check on a schedule that reports to Discord: a script, or a
question Claude answers. Ask for one in words ("tell me when the garage door
is open for more than an hour") and approve what Claude wrote. Nothing runs
before you approve it, and a changed task waits for a new approval. The
[tasks guide](https://github.com/thecode/berthward/blob/main/docs/tasks.md)
has the details.

A new install starts with three examples, waiting for your approval on
Discord. Approve the ones you want and reject the others:

- **system-health** (every 15 minutes): Home Assistant not running or not
  healthy, a full disk, Supervisor issues, repairs waiting, a backup older
  than 7 days.
- **battery-levels** (hourly): battery sensors below 20%.
- **daily-digest** (08:00): a short morning status, written by Claude. Each
  run uses your Claude plan.

`/run system-health --report` and `/run battery-levels --report` show
everything a check looked at.

A scheduled task that asks Claude a question runs with nobody to approve, so
it can read Home Assistant and never change it. A script task runs the
script you approved, as it is.

## Set up

Apps need Home Assistant OS or a Supervised install.

1. Create a Discord bot and note its token and your own user ID. The steps
   are in the [Discord guide](https://github.com/thecode/berthward/blob/main/docs/discord.md).
2. On the **Configuration** tab, fill in **Discord bot token** and
   **Discord allowed users**, and save.
3. Start the app.
4. Log in to Claude: send `/login` to the bot on Discord, or open the
   **Berthward** panel and follow the prompt there. In the panel:
   - the login link cannot be clicked in the terminal itself. A **Links**
     button appears in the bar above it while a link is on the screen:
     click it and open the link from the list;
   - sign in on the page that opens and copy the code it shows;
   - back in the panel, paste the code with **Shift+Insert** (on Windows at
     least; Ctrl+V does not paste there) and press Enter.

## The sidebar panel

The panel shows the interactive Claude session. Only Home Assistant
administrators see it, and whoever can open it can use that session, which
runs as root inside the app's container. Permission prompts of that session
are answered in the panel itself, not on Discord.

By default the panel has no sign-in of its own: being signed in to Home
Assistant as an administrator is enough. Turn on **Panel needs Discord
approval** to have each browser approved on Discord as well. The panel then
shows a sign-in page with a code, the request on Discord shows the same code,
the browser's address and the Home Assistant user, and only your **Allow**
opens the session. A sign-in lasts for the hours set under **Web terminal
stay signed in**, and **Sign out** in the panel ends it. This needs the
Discord bridge: without it nobody could approve, so the panel is not served.

While the screen shows a link, a **Links** button in the bar lists the links
and opens one in a new tab. Paste with Shift+Insert. When Claude offers "c to copy", the text
reaches your clipboard only if you open Home Assistant over https.

## Where things are kept

- **The app's config folder** holds the workspace: `CLAUDE.md` with Claude's
  rules (your own additions go under `## Custom`), the `tasks` folder and
  Claude's notes. It is part of the app's backup.
- **The app's private storage** holds the Claude login, its settings and the
  conversation history. It is also part of the backup.

## The web terminal on its own port

The same session can be served outside Home Assistant, with its own sign-in:
turn on **Web terminal on its own port** and set port 7682 under **Network**.
A sign-in there is approved on Discord; without the Discord bridge it needs a
password of 12 characters or more.
