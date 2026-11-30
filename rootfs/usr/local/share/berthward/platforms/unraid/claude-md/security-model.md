## Security Model

The Docker socket grants **full root access** to the host. Any container with
the socket can start a privileged container that reaches the entire filesystem,
all processes, and all data — regardless of what bind mounts this container has.

The mount restrictions in this template (read-only boot drive, no shares mounted)
are **behavioral guardrails, not security boundaries**. They control what you
naturally see and work with, but they do not prevent escalation. Treat the
Docker socket as the trust boundary: if it is mounted, this container has the
same power as a root shell on the host.

**Only the safety rules above and the user's own judgment protect the system.**
