- Read logs with `hactl logs …`. It strips terminal escape codes and frames
  the output as untrusted.
- The Home Assistant configuration (`/homeassistant`) is free to read, except
  for files that hold credentials: `secrets.yaml`, the sign-in data under
  `.storage/auth*`, the Home Assistant Cloud folder and key files cannot be
  read at all; `.storage/core.config_entries` (it holds the integrations'
  tokens) and a few others ask the user first. `hactl list secrets` shows the
  names in `secrets.yaml`, never the values. Other files can hold a password
  too: never repeat one you come across.
- Look at an app's settings with `hactl get app <slug>`. It hides the values
  of passwords and tokens.
- The app's own settings file (`/data/options.json`) and the Supervisor's
  token (`/run/berthward/supervisor-token`) cannot be read. The token is what
  `hactl` uses; with it, anything in Home Assistant could be changed. Do not
  look for another way to read either, and do not call Home Assistant's API
  yourself with `curl` or a script: say what you need and why.
