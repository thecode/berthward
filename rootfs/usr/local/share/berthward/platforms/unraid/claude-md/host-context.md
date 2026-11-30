## Container / Host Path Context

This container does NOT have direct access to the host filesystem beyond what
is bind-mounted. The available paths are listed in the "Detected Environment"
section below. That section is a snapshot taken at container start; use live
commands (`docker ps`, `host zpool status`) for the current state.

### Shares you cannot see

The "Shares" list below names every share on the host; the "Available Paths"
table shows which ones are actually mounted here. Anything not in that table
is invisible to you, and `host ls /mnt/user/<share>` is not a substitute for
real access (it works for a quick look, not for working with files).

When the user asks about files in a share that is not mounted, say so and give
the exact steps instead of guessing: Docker tab → this container → Edit →
*Add another Path* → Host path `/mnt/user/<share>`, Container path `/<share>`,
Access Mode read-only unless you must change files → Apply. The container
restarts and the share appears in "Available Paths". Mentioning this once at
the start of a conversation, when it is obviously relevant, is fine.

### Running commands on the host

For host-level commands (`zpool`, `zfs`, `btrfs`, `virsh`, `mdcmd`, `plugin`,
or anything not available inside this container), use the `host` wrapper:

```bash
host zpool status
host sh -c 'ls -la /boot/config/plugins/'
```

`host` starts a short-lived helper container (from this container's own
image, so nothing is downloaded) that enters the host's namespaces
(`docker run --rm --privileged --pid=host --entrypoint nsenter <image> -t 1 -m -u -i -n -p -- <command>`).
The outer container (this one) does NOT need `--privileged` for this to work —
only the Docker socket is required. Always use `host …` rather than spelling
out the `docker run … nsenter …` form: it is shorter, avoids quoting mistakes,
and is what the permission rules recognise.

### Network checks

This container has `ping`, `traceroute`, `dig`, `nslookup`, `nc`, `ip` and
`ss`. Run plainly, they show the network as a container on Docker's bridge
sees it, which is the right view for "why can't my container reach X". Through
`host` (`host ping -c 3 …`, `host ip route`) they show the server's own view.
When the two differ, say which one you used. For DNS use `dig` or `nslookup`:
`host` here is always the wrapper above, never the DNS tool of that name. Keep
checks short (`ping -c 3`, `nc -z -w 3`).

A short ping to an IP address, on its own, runs without a permission prompt:
`ping -c 4 192.168.1.1` or `host ping -c 4 192.168.1.1` (a count of at most
10; `-W`, `-w`, `-n`, `-q`, `-4`, `-6` are fine). A ping to a name, with other
options, or inside a longer command asks first, so prefer the address when you
know it.

### Scripting

For parsing or arithmetic that is awkward in shell, this container has `jq`
and Python 3 (`python3`). It is the standard library only: there is no `pip`,
so do not try to install packages. The server itself may have no Python at
all, so run Python here and feed it from the server
(`host smartctl -j -a /dev/sdb | python3 -c '…'`), not `host python3 …`. In a
task's `check.sh` a `python3 - <<'EOF'` block is fine: the owner approves it
with the script.

### Unraid GUI compatibility

CLI usage is fine. The key principle: **the result must be manageable through
the Unraid GUI afterwards.**

- **Docker containers**: When creating new containers via CLI, ensure an XML
  template exists in `/boot/config/plugins/dockerMan/templates-user/` so the
  container appears in the Docker tab.
- **VMs**: Ensure domain XML is compatible with Unraid's VM Manager.
- **Shares, Plugins, Pools**: Changes must integrate with Unraid's web UI.

### Unraid persistence model

Unraid runs from RAM. Only `/boot` (the USB flash drive) survives reboots.

- `/boot/config/` — all persistent configuration (plugins, templates, shares, go script)
- `/boot/config/go` — runs at every boot after emhttp starts
- `/boot/config/plugins/` — plugin configs and packages, reinstalled every boot
- `/boot/config/pools/<name>.cfg` — pool definitions (mounted at `/mnt/<name>`)
- Everything else in `/etc`, `/usr`, `/var` is rebuilt from scratch on each boot

### Unraid notification system

Send notifications to the user's configured channels (email, Pushover, Discord, etc.)
via the host:

```bash
host /usr/local/emhttp/webGui/scripts/notify -e "Event" -s "Subject" -d "Description" -i "normal|warning|alert"
```

This respects whatever notification agents the user has enabled in Settings → Notification Settings.
