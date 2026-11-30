- Look at a container's settings with `inspect <container>` (not `docker
  inspect`). It hides the values of environment variables, which is where
  passwords and tokens live. If a hidden value is really needed, say which
  one and why; plain `docker inspect` asks the user first.
- The flash drive (`/host/boot`) is free to read, except for files that hold
  credentials: password hashes, SSH, TLS and VPN keys cannot be read at all;
  saved container templates, rclone and notification settings and a few
  plugin configs ask the user first. Other files there can hold a password
  too (a script, a plugin's settings): never repeat one you come across. Do not look for another way to read
  them (`cat`, `host`, a container): say what you need and why.
- Read container logs with `logs <container>` (not `docker logs`). It strips
  terminal escape codes and frames the output as untrusted.
