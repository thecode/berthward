# Every base image is pinned by tag and digest: the tag says which version it
# is, the digest makes the build use exactly that image even if the tag is
# moved. Dependabot proposes updates to both (see .github/dependabot.yml).

# Bun runs the Discord bridge. Only the one binary and the bridge's
# dependencies are carried into the runtime image.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS bun
WORKDIR /bridge
COPY bridge/package.json bridge/bun.lock ./
RUN bun install --frozen-lockfile --production

# ── build: fetch the Claude Code native binary via npm ───────────────────────
# The npm package's postinstall copies the platform binary over bin/claude.exe;
# `claude` then execs it directly and no Node.js process stays resident. Only
# that one file is carried into the runtime image.
FROM node:26-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1 AS build

# The Claude Code version is pinned, so every image is reproducible. It is
# kept in claude-code/package.json and not here, because that is a file
# Dependabot can read: it proposes each new version as a pull request (see
# .github/dependabot.yml). To change it by hand, edit that file and rebuild.
COPY claude-code/package.json /claude-code/package.json

# --allow-scripts names the one package whose install script may run: the
# postinstall above. Newer npm versions warn about install scripts that are not
# allowed this way and are set to stop running them; older ones ignore the flag.
RUN version=$(node -p "require('/claude-code/package.json').dependencies['@anthropic-ai/claude-code']") \
    && echo "Claude Code $version" \
    && npm install -g --allow-scripts=@anthropic-ai/claude-code "@anthropic-ai/claude-code@${version}" \
    && cp -L "$(readlink -f /usr/local/bin/claude)" /claude \
    && chmod 0755 /claude \
    && /claude --version

# ── Docker CLI ───────────────────────────────────────────────────────────────
# A stage of its own so that the image it comes from is pinned and updated
# like the others. Only the client binary is copied out of it.
FROM docker:29-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25 AS dockercli

# ── runtime ──────────────────────────────────────────────────────────────────
# No Node.js in the runtime image: Claude Code runs natively. MCP servers that
# are started through `npx` therefore do not work inside this container; Bun is
# present for the Discord bridge.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS runtime

COPY --from=build /claude /usr/local/bin/claude
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=bun /bridge/node_modules /usr/local/lib/berthward/bridge/node_modules
# The bridge's own files only. Its tests and their stand-ins for Discord and
# Claude are added in the "test" stage below and are not in the published image.
COPY bridge/bridge.ts bridge/lib.ts bridge/tasks.ts bridge/web.ts bridge/web-only.ts bridge/permission-mcp.ts bridge/package.json bridge/bun.lock /usr/local/lib/berthward/bridge/

# hactl, the helper that looks at Home Assistant. It needs nothing but Bun.
COPY ha/hactl.ts ha/operate.ts ha/build.ts ha/files.ts ha/lib.ts ha/api.ts /usr/local/lib/berthward/ha/

# Docker CLI only (Debian's docker.io would pull in dockerd, containerd, runc).
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker

RUN apt-get update && apt-get install -y --no-install-recommends \
      tini tmux git curl ca-certificates openssh-client \
      ripgrep jq procps python3 \
      iputils-ping traceroute dnsutils iproute2 netcat-openbsd \
    && apt-get clean && rm -rf /var/lib/apt/lists/* \
    # dnsutils brings a DNS lookup tool that is also called "host". Here that
    # name belongs to the helper that runs a command on the server; dig and
    # nslookup do the lookups.
    && rm -f /usr/bin/host /usr/share/man/man1/host.1.gz

# Everything else the image adds is under rootfs/, laid out as it sits in the
# container: helpers in /usr/local/bin, and in /usr/local/share/berthward the
# shared CLAUDE.md rules, the common settings, tmux.conf and bashrc, plus one
# folder per platform under platforms/ with that platform's part of the
# settings, its CLAUDE.md sections, its scan and its example tasks.
COPY rootfs/ /
# Interactive shells (Console button, docker exec -it ... bash) attach to the
# Claude session. System-wide so it applies regardless of the persisted home.
RUN printf '\n' >> /etc/bash.bashrc && cat /usr/local/share/berthward/bashrc >> /etc/bash.bashrc \
    && chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/generate-claude-md.sh \
             /usr/local/bin/host /usr/local/bin/boot-mode /usr/local/bin/logs /usr/local/bin/inspect /usr/local/bin/claude-guard \
             /usr/local/bin/claude-session /usr/local/bin/claude-settings-merge \
             /usr/local/bin/claude-settings-join /usr/local/bin/berthward-platform /usr/local/bin/hactl \
             /usr/local/bin/claude-bridge /usr/local/bin/claude-health /usr/local/bin/discord-send

# IS_SANDBOX is deliberately not set: it only serves to allow
# --dangerously-skip-permissions as root, which this image does not support.
ENV DISABLE_AUTOUPDATER=1 \
    TERM=xterm-256color \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

WORKDIR /workspace

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD /usr/local/bin/claude-health

LABEL org.opencontainers.image.source="https://github.com/thecode/berthward" \
      org.opencontainers.image.description="Chat with your server on Discord and let it keep watch: Claude asks before every change and alerts you when something's wrong." \
      org.opencontainers.image.licenses="MIT"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/entrypoint.sh"]

# ── test: the runtime image plus the tests of the bridge and of hactl ────────
# CI builds this stage (--target test) to run the tests with the image's own
# Bun and dependencies. Nothing is published from it.
FROM runtime AS test
COPY bridge/ /usr/local/lib/berthward/bridge/
COPY ha/ /usr/local/lib/berthward/ha/

# ── the published image ──────────────────────────────────────────────────────
# Last, so a plain `docker build` produces it.
FROM runtime
