# ADR 0008 — Podman and Docker alongside Apple's container tool

## Status
Accepted.

## Context
ADR 0004 runs Peers' backend inside one Linux container using Apple's `container` tool on
macOS 26+. Owners also run Peers on Linux hosts (such as home servers or Proxmox VMs) and on
older macOS setups where Apple's `container` tool is unavailable, using Podman or Docker.
`container/Containerfile` already builds a standard Linux image (`linux/arm64` and `linux/amd64`),
so only the host launcher (`src/vault/box.ts`) was tied to Apple's CLI.

## Decision
1. **Runtime selection (`--runtime apple|podman|docker`).** `peers` accepts `--runtime` and
   `PEERS_CONTAINER_RUNTIME`. When only `PEERS_CONTAINER_BIN` is set, the runtime is inferred
   from the executable's name (`podman*`, `docker*`, else `apple`). Otherwise Peers auto-detects
   the first installed runtime on `PATH`: `container` → `podman` → `docker` on macOS;
   `podman` → `docker` on Linux.
2. **Same isolation invariants across all runtimes (CONTRACT_TESTS #10).** Every runtime
   publishes only on host loopback (`127.0.0.1:<port>:<port>`), mounts only `/vault` and `/state`,
   never enables privileged mode, host sockets, SSH agent forwarding or nested virtualization,
   and keeps default seccomp/AppArmor profiles intact. Podman and Docker both add
   `--security-opt no-new-privileges:true`.
3. **Non-root UID mapping on Linux.** The image runs as unprivileged user `node` (`1000:1000`).
   On Linux, when the invoking host user is non-root (`uid > 0`):
   - **Rootless Podman** passes `--userns=keep-id:uid=1000,gid=1000` so files written in
     `/vault` and `/state` match the host user while the container user stays `node`.
   - **Docker** passes `--user <uid>:<gid>` and `--env HOME=/state/home` (pre-created mode
     `0700` on the host) so vault and state files keep host ownership without running as root.
4. **App servers (ADR 0007) under Podman/Docker.** Static and data-API app pages
   (`peers.tasks()`, `peers.page()`, etc.) work identically across all runtimes. Bubblewrap
   app servers inside the container require a container policy that permits unprivileged user
   namespaces; Peers never weakens default seccomp/AppArmor settings to force it, so on hosts
   where nested user namespaces are blocked, app servers report `unavailable` cleanly.

## Consequences
- `peers up`, `down`, `status`, `logs`, `build`, `pair` and `login` work on Linux hosts and
  macOS setups with Podman or Docker using the same `Containerfile` and state layout.
- Container inspection and removal adapt to the chosen runtime (`State.Status` / `rm` for
  Docker and Podman; `status` / `delete` for Apple's `container`).
- Every runtime's isolation rules are verified by pure unit tests on `runArgs` (`#10`).
