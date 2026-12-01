# Berthward for Home Assistant

Chat with Claude on Discord and let it keep watch: it asks before every
change and alerts you when something is wrong. The Claude session is a panel
in the sidebar.

This is an early release. It chats on Discord, runs monitoring tasks (three
examples are included: system health, battery levels and a morning status)
and shows the Claude session. It can look at Home Assistant (entities,
automations, apps, updates, backups, logs) and operate it (service calls,
reloads, restarts, updates, backups, apps), build automations, scripts,
scenes and helpers, and edit the YAML configuration files, asking before
every change.
