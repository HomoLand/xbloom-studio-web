# PVE 9.1 Native OCI Deployment Guide

This directory packages **xBloom Studio** (`xbloom-bridge` + `xbloom-web`) as an
unprivileged Proxmox VE 9.1 native OCI container (`PVE::RS::OCI` format) with a
zero-crate Rust PID 1 supervisor.

## Architecture

```text
PVE Host (BlueZ + /run/dbus)
  └── read-only bind mount: /run/dbus -> /mnt/host-dbus (never under /run)
      └── Unprivileged OCI CT (rootfs replaced on upgrade)
            ├── Persistent mp1: /var/lib/xbloom-studio  (SQLite state & auth DBs)
            ├── Persistent mp2: /etc/xbloom-studio      (environment + optional design.env)
            └── PID 1: /opt/xbloom-studio/bin/xbloom-oci-supervisor
                  1. Reads base_env (/etc/xbloom-studio/environment) as root
                  2. Reads optional design.env (/etc/xbloom-studio/design.env) as root
                  3. Applies umask(0077)
                  4. Drops permanently: setgroups(0, NULL) -> setgid(991) -> setuid(999)
                  ├── Child 1: python -m xbloom_ble.bridge serve   [base_env only]
                  └── Child 2: python -m serve                     [base_env + design.env, XBLOOM_BRIDGE_MANAGED=1]
```

### Security & Signal Contract

- **Environment isolation**: The optional legacy `design.env` is passed only to
  `xbloom-web` for supervisor compatibility. The web service no longer uses AI
  provider credentials. Remove obsolete provider settings when upgrading.
- **Mandatory privilege drop**: If any of `setgroups`, `setgid`, or `setuid`
  fails, the supervisor logs an error and exits non-zero immediately — it never
  continues running as root.
- **Signals**:
  - `SIGTERM` / `SIGINT` (always takes priority over `SIGHUP` and `SIGUSR1`):
    inhibits all child restarts, sends `SIGTERM` to `web`, runs
    `python -m xbloom_ble.bridge stop --force` with `base_env` (15s timeout),
    waits up to 25s for both children, `SIGKILL`s stragglers, and exits `0`.
  - `SIGHUP` (ignored once stopping): gracefully stops `web` (15s timeout +
    `SIGKILL` fallback) and respawns it with cached `web_env`, also clearing a
    prior `SIGUSR1` quiesce, leaving the `bridge` PID untouched.
  - `SIGUSR1` (ignored once stopping): quiesces `web` only and inhibits `web`
    restarts while leaving `bridge` alive, enabling race-free upgrades to run a
    non-`--force` guarded `bridge stop`.

## Host Prerequisites (PVE)

1. Keep BlueZ and USB/HCI ownership on the PVE host.
2. Create a no-login host account `xbloom-lxc` matching the container user's
   mapped host UID (UID `999` maps to `100999` with the default `100000`
   unprivileged offset). D-Bus closes the connection at `Hello` if NSS cannot
   resolve the UID.
3. Install [`../systemd/host-xbloom-dbus.conf`](../systemd/host-xbloom-dbus.conf)
   into `/etc/dbus-1/system.d/` on the PVE host and reload D-Bus configuration
   (do not restart the bus).
4. Populate persistent `/etc/xbloom-studio/environment` (root-owned, mode `0600`)
   with placeholders replaced for your environment:

   ```ini
   XBLOOM_STATE_DIR=/var/lib/xbloom-studio
   XBLOOM_KNOWLEDGE_DIR=/opt/xbloom-studio/current/knowledge
   XBLOOM_ASSETS_DIR=/opt/xbloom-studio/current/knowledge/assets
   XBLOOM_FRONTEND_DIR=/opt/xbloom-studio/current/frontend/dist
   XBLOOM_WEB_MODE=lan
   XBLOOM_PUBLIC_ORIGIN=<PUBLIC_ORIGIN>
   XBLOOM_TRUSTED_PROXIES=<REVERSE_PROXY_CIDR>
   XBLOOM_BIND_HOST=0.0.0.0
   XBLOOM_BIND_PORT=18765
   DBUS_SYSTEM_BUS_ADDRESS=unix:path=/mnt/host-dbus/system_bus_socket
   BLEAK_DBUS_AUTH_UID=100999
   ```

   Forward `Authorization` unchanged for `/api/mcp` and `/api/mcp/`. Both paths
   require an agent Bearer token in LAN mode even when browser pairing is off.
   Check `/api/mcp/info` with normal browser auth to verify the knowledge bundle.

## Building the OCI Tarball

### GitHub Actions (recommended)

[`.github/workflows/oci.yml`](../../.github/workflows/oci.yml) builds
`frontend/dist`, tests and compiles `xbloom-oci-supervisor`, builds
`xbloom-studio-oci.tar` with `zstd-ultra` compression from a pinned
`HomoLand/xbloom-studio-brew` commit (`brew_ref`), validates the OCI layout,
`zstd` integrity, and secret hygiene, and uploads the artifact (+ `.sha256`).
On `v*` tags, the tarball is also attached to the GitHub Release.

### Local Build

```bash
bash deploy/oci/build-oci-tar.sh \
  --web-dir /path/to/xbloom-studio-web \
  --brew-dir /path/to/xbloom-studio-brew \
  --frontend-dist /path/to/xbloom-studio-web/frontend/dist \
  --compression zstd-ultra \
  --output dist/xbloom-studio-oci.tar
```

Alternatively pass `--core-wheel <wheel>`, `--knowledge-dir <dir>` (must
contain `manifest.json`), and optionally `--skill-dir <dir>`.

The builder uses a clean `python:3.13-slim` base image without custom ELF
pruning, removing only explicit build/cache/test/doc files (`pip`, `wheel`,
`setuptools`, `__pycache__`, `*.pyc`, `tests/`, apt/man/doc caches).

### Unit Testing the Supervisor

```bash
rustc --edition 2021 --test deploy/oci/supervisor/src/main.rs -o /tmp/supervisor-tests
/tmp/supervisor-tests
```

## Deploying & Upgrading on PVE 9.1

Copy `xbloom-studio-oci.tar` (and verify `.sha256`) to `<PVE_HOST>`.

### Initial Container Create

```bash
bash deploy/oci/deploy-pve-oci.sh \
  --mode create \
  --ctid <CTID> \
  --tar ./xbloom-studio-oci.tar \
  --storage <STORAGE> \
  --bridge vmbr0 \
  --ip <CT_IP>/24 \
  --gw <GATEWAY_IP> \
  --state-mp <STORAGE>:vm-<CTID>-disk-state,mp=/var/lib/xbloom-studio \
  --etc-mp <STORAGE>:vm-<CTID>-disk-etc,mp=/etc/xbloom-studio \
  --dbus-uid 100999
```

Mount BlueZ/D-Bus at `/mnt/host-dbus` (read-only). Do **not** mount below the
container's `/run`, which is hidden by boot-time tmpfs.

### Safe Upgrade (Rootfs Swap Only)

```bash
bash deploy/oci/deploy-pve-oci.sh \
  --ctid <CTID> \
  --tar ./xbloom-studio-oci.tar \
  --storage <STORAGE> \
  --dbus-uid 100999
```

Pass `--dry-run` first to review actions without modifying PVE. During upgrade
the script executes:

1. Verify bridge idle: `running is True and available is True and idle is True`.
2. Stop **only** `web` (`SIGUSR1` for `xbloom-oci-supervisor`, `systemctl stop`
   for legacy systemd units).
3. Re-verify bridge idle (resumes `web` and aborts if a request slipped in).
4. Run non-`--force` guarded `python -m xbloom_ble.bridge stop` and verify exit
   (resumes `web` and aborts if refused).
5. Create consistent SQLite backups (`state.db` via `xbloom-state backup` and
   `web/web_auth.sqlite3` via SQLite backup API), excluding `bridge.json`,
   `bridge.lock`, `*-shm`, and `*-wal`, and verify `PRAGMA integrity_check`.
6. Stop CT, back up `/etc/pve/lxc/<ctid>.conf`, allocate a fresh rootfs volume,
   extract the layer via `lxc-usernsexec -m b:0:100000:65536`, and swap only
   `rootfs:` (preserving `mp1`, `mp2`, and `/mnt/host-dbus`).
7. Start CT and run 3-way verification:
   - Web `GET http://127.0.0.1:<port>/api/health` returns `{"status":"ok"}`.
   - Bridge RPC `bridge_client.status()` returns `running: true, available: true`.
   - Non-destructive `org.bluez` D-Bus `GetManagedObjects` check as UID `999`
     over `/mnt/host-dbus/system_bus_socket`.

## Rollback

### Rootfs Rollback (preserves persistent state)

The previous rootfs volume is intentionally kept on upgrade:

```bash
bash deploy/oci/deploy-pve-oci.sh \
  --mode rollback \
  --ctid <CTID> \
  --rollback-conf /var/lib/vz/dump/xbloom-oci/<CTID>-<TIMESTAMP>/lxc-<CTID>.conf
```

### SQLite Schema Rollback

If a newer release applied a backwards-incompatible SQLite migration, stop the
container before restoring the saved backups (never copy `bridge.json`,
`bridge.lock`, `*-shm`, or `*-wal`):

```bash
pct stop <CTID>
# Mount mp1 (/var/lib/xbloom-studio) or enter recovery, remove stale WAL/SHM
# files alongside the target DB, then copy back:
#   /var/lib/vz/dump/xbloom-oci/<CTID>-<TIMESTAMP>/sqlite/state.db
#   /var/lib/vz/dump/xbloom-oci/<CTID>-<TIMESTAMP>/sqlite/web_auth.sqlite3
# Ensure ownership matches mapped container UID/GID (e.g. 100999:100991) and mode 0600.
```

Then run the rootfs rollback command above and confirm all 3 verification checks
pass.
