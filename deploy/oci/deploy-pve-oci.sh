#!/usr/bin/env bash
# Safe PVE 9.1 deployment, upgrade, verification, and rollback helper for
# xBloom Studio OCI containers (CT rootfs swap without touching persistent state).
#
# Parameterized only — contains zero private IPs, hostnames, domains, or secrets.
#
# Safe upgrade sequence (prevents active-brew races and preserves state):
#   1. Verify bridge idle: running is True and available is True and idle is True.
#   2. Stop ONLY web (SIGUSR1 for xbloom-oci-supervisor, systemctl stop for systemd).
#   3. Re-verify bridge idle (if busy, resume web and abort).
#   4. Run NON-force guarded `python -m xbloom_ble.bridge stop` and confirm exit.
#   5. Create consistent SQLite backups (state.db via `xbloom-state backup` and
#      web/web_auth.sqlite3 via SQLite backup API), excluding bridge.json,
#      bridge.lock, *-shm, and *-wal; verify integrity_check == ok.
#   6. Stop CT, back up /etc/pve/lxc/<ctid>.conf, extract new OCI rootfs into a
#      fresh storage volume using `lxc-usernsexec -m b:0:100000:65536`, and swap
#      ONLY the `rootfs:` line (keeping persistent mp1/mp2 and host D-Bus untouched).
#   7. Start CT and run 3-way verification:
#        (a) Web GET http://127.0.0.1:<port>/api/health == {"status":"ok"}
#        (b) Bridge RPC bridge_client.status() -> running: true, available: true
#        (c) Non-destructive BLE / D-Bus org.bluez check as app UID over /mnt/host-dbus
#
# Usage examples:
#   Upgrade existing CT:
#     bash deploy/oci/deploy-pve-oci.sh --ctid 106 --tar ./xbloom-studio-oci.tar --storage local-lvm
#
#   Initial create (PVE 9.1 OCI import):
#     bash deploy/oci/deploy-pve-oci.sh --mode create --ctid 106 --tar ./xbloom-studio-oci.tar \
#       --storage local-lvm --bridge vmbr0 --ip <CT_IP>/24 --gw <GATEWAY_IP> \
#       --state-mp local-lvm:vm-106-disk-state,mp=/var/lib/xbloom-studio \
#       --etc-mp local-lvm:vm-106-disk-etc,mp=/etc/xbloom-studio \
#       --dbus-uid 100999
#
#   Rollback rootfs config:
#     bash deploy/oci/deploy-pve-oci.sh --mode rollback --ctid 106 \
#       --rollback-conf /var/lib/vz/dump/xbloom-oci/106-<ts>/lxc-106.conf
#
#   Verify running CT only:
#     bash deploy/oci/deploy-pve-oci.sh --mode verify --ctid 106

set -euo pipefail

CTID=""
TAR_PATH=""
STORAGE="local-lvm"
ROOTFS_SIZE="2G"
BRIDGE="vmbr0"
IP_CFG=""
GW_CFG=""
NAMESERVER=""
STATE_MP=""
ETC_MP=""
DBUS_HOST_PATH="/run/dbus"
APP_UID="999"
APP_GID="991"
DBUS_UID="100999"
WEB_PORT="18765"
BACKUP_DIR="/var/lib/vz/dump/xbloom-oci"
MODE="auto"
ROLLBACK_CONF=""
DRY_RUN=0
ID_MAP_BASE="100000"
ID_MAP_COUNT="65536"
VERIFY_TIMEOUT="30"

fail() {
  echo "deploy-pve-oci: ERROR: $*" >&2
  exit 1
}

info() {
  echo "deploy-pve-oci: $*" >&2
}

usage() {
  sed -n '2,39p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'
}

while (($#)); do
  case "$1" in
    --ctid|--tar|--storage|--rootfs-size|--bridge|--ip|--gw|--nameserver|--state-mp|--etc-mp|--dbus-host-path|--uid|--gid|--dbus-uid|--port|--backup-dir|--mode|--rollback-conf|--verify-timeout)
      [[ -n "${2:-}" ]] || fail "missing value for $1"
      case "$1" in
        --ctid) CTID="$2" ;;
        --tar) TAR_PATH="$(realpath -e -- "$2")" ;;
        --storage) STORAGE="$2" ;;
        --rootfs-size) ROOTFS_SIZE="$2" ;;
        --bridge) BRIDGE="$2" ;;
        --ip) IP_CFG="$2" ;;
        --gw) GW_CFG="$2" ;;
        --nameserver) NAMESERVER="$2" ;;
        --state-mp) STATE_MP="$2" ;;
        --etc-mp) ETC_MP="$2" ;;
        --dbus-host-path) DBUS_HOST_PATH="$2" ;;
        --uid) APP_UID="$2" ;;
        --gid) APP_GID="$2" ;;
        --dbus-uid) DBUS_UID="$2" ;;
        --port) WEB_PORT="$2" ;;
        --backup-dir) BACKUP_DIR="$2" ;;
        --mode) MODE="$2" ;;
        --rollback-conf) ROLLBACK_CONF="$(realpath -e -- "$2")" ;;
        --verify-timeout) VERIFY_TIMEOUT="$2" ;;
      esac
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "unknown argument: $1"
      ;;
  esac
done

[[ "${CTID}" =~ ^[0-9]+$ ]] || fail "required --ctid must be a positive integer"
[[ "${APP_UID}" =~ ^[0-9]+$ && "${APP_GID}" =~ ^[0-9]+$ && "${DBUS_UID}" =~ ^[0-9]+$ ]] || fail "UID/GID arguments must be integers"
[[ "${WEB_PORT}" =~ ^[0-9]+$ ]] || fail "--port must be an integer"
[[ "${VERIFY_TIMEOUT}" =~ ^[0-9]+$ ]] || fail "--verify-timeout must be an integer"

case "${MODE}" in
  auto|create|upgrade|verify|rollback) ;;
  *) fail "unsupported --mode '${MODE}' (expected auto, create, upgrade, verify, or rollback)" ;;
esac

if [[ "${DRY_RUN}" -eq 0 ]]; then
  [[ "${EUID}" -eq 0 ]] || fail "run as root on the PVE host (or pass --dry-run)"
fi

CT_CONF="/etc/pve/lxc/${CTID}.conf"
TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"
RUN_BACKUP_DIR="${BACKUP_DIR}/${CTID}-${TIMESTAMP}"
WORK_DIR=""
MOUNT_DIR=""

cleanup() {
  if [[ -n "${MOUNT_DIR}" ]] && mountpoint -q "${MOUNT_DIR}" 2>/dev/null; then
    umount "${MOUNT_DIR}" || true
  fi
  if [[ -n "${WORK_DIR}" && -d "${WORK_DIR}" ]]; then
    rm -rf "${WORK_DIR}"
  fi
}
trap cleanup EXIT

ct_exists() {
  [[ -f "${CT_CONF}" ]]
}

ct_state_checked() {
  local out
  out="$(pct status "${CTID}" 2>&1)" || fail "failed to query CT ${CTID} status: ${out}"
  case "${out}" in
    "status: running") echo "running" ;;
    "status: stopped") echo "stopped" ;;
    *) fail "unexpected CT ${CTID} status output: ${out}" ;;
  esac
}

detect_pid1_kind() {
  pct exec "${CTID}" -- sh -c 'tr "\0" " " </proc/1/cmdline' 2>/dev/null || true
}

check_bridge_idle() {
  local label="$1"
  info "Checking bridge idle state (${label})..."
  pct exec "${CTID}" -- /opt/xbloom-studio/venv/bin/python - \
    "${APP_UID}" "${APP_GID}" <<'PY'
import json
import os
import sys
from pathlib import Path

uid = int(sys.argv[1])
gid = int(sys.argv[2])

env_file = Path("/etc/xbloom-studio/environment")
if env_file.is_file():
    for raw_line in env_file.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))

# Drop to the app user so bridge record/lock checks match runtime ownership.
os.setgroups([])
os.setgid(gid)
os.setuid(uid)

sys.path.insert(0, "/opt/xbloom-studio/current/backend")
import bridge_client  # noqa: E402

st = bridge_client.status()
print("bridge_status:", json.dumps(st, ensure_ascii=False, sort_keys=True))
if not (
    isinstance(st, dict)
    and st.get("running") is True
    and st.get("available") is True
    and st.get("idle") is True
):
    raise SystemExit(
        "Refusing upgrade: bridge must satisfy running is True and available is True and idle is True"
    )
PY
}

stop_web_only() {
  local pid1="$1"
  if [[ "${pid1}" == *"xbloom-oci-supervisor"* ]]; then
    info "Quiescing web only via SIGUSR1 to PID 1 (bridge remains alive)..."
    pct exec "${CTID}" -- sh -c 'kill -USR1 1'
  elif [[ "${pid1}" == *"systemd"* ]]; then
    info "Stopping xbloom-web.service only (xbloom-bridge.service remains alive)..."
    pct exec "${CTID}" -- systemctl stop xbloom-web.service
  else
    fail "unrecognized PID 1 '${pid1}'; refusing unsafe web stop"
  fi

  for _ in $(seq 1 20); do
    if pct exec "${CTID}" -- /opt/xbloom-studio/venv/bin/python - <<'PY'
import pathlib
import sys

for proc in pathlib.Path("/proc").iterdir():
    if not proc.name.isdigit():
        continue
    try:
        cmdline = (proc / "cmdline").read_bytes().decode("utf-8", errors="ignore")
    except OSError:
        continue
    parts = [p for p in cmdline.split("\0") if p]
    if len(parts) >= 3 and "python" in parts[0] and parts[1:3] == ["-m", "serve"]:
        raise SystemExit(1)
raise SystemExit(0)
PY
    then
      info "Web process stopped cleanly."
      return 0
    fi
    sleep 1
  done
  fail "web process did not stop within 20s"
}

resume_web() {
  local pid1="$1"
  info "Resuming web after aborted pre-flight check..."
  if [[ "${pid1}" == *"xbloom-oci-supervisor"* ]]; then
    pct exec "${CTID}" -- sh -c 'kill -HUP 1' || true
  elif [[ "${pid1}" == *"systemd"* ]]; then
    pct exec "${CTID}" -- systemctl start xbloom-web.service || true
  fi
}

guarded_bridge_stop() {
  info "Running non-force guarded bridge stop..."
  pct exec "${CTID}" -- /opt/xbloom-studio/venv/bin/python - \
    "${APP_UID}" "${APP_GID}" <<'PY'
import json
import os
import subprocess
import sys
import time
from pathlib import Path

uid = int(sys.argv[1])
gid = int(sys.argv[2])

env_file = Path("/etc/xbloom-studio/environment")
env = dict(os.environ)
env["PYTHONDONTWRITEBYTECODE"] = "1"
if env_file.is_file():
    for raw_line in env_file.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        env.setdefault(k.strip(), v.strip().strip('"').strip("'"))

os.environ.update(env)
os.setgroups([])
os.setgid(gid)
os.setuid(uid)
proc = subprocess.run(
    ["/opt/xbloom-studio/venv/bin/python", "-m", "xbloom_ble.bridge", "stop"],
    cwd="/opt/xbloom-studio/current",
    env=env,
    capture_output=True,
    text=True,
    timeout=25,
)
print("bridge_stop_stdout:", proc.stdout.strip())
if proc.stderr.strip():
    print("bridge_stop_stderr:", proc.stderr.strip(), file=sys.stderr)
if proc.returncode != 0:
    raise SystemExit(f"guarded bridge stop refused/failed with exit {proc.returncode}")

sys.path.insert(0, "/opt/xbloom-studio/current/backend")
import bridge_client  # noqa: E402

deadline = time.monotonic() + 15.0
while time.monotonic() < deadline:
    st = bridge_client.status()
    if not st.get("running"):
        print("bridge_stopped:", json.dumps(st, ensure_ascii=False))
        raise SystemExit(0)
    time.sleep(0.5)
raise SystemExit("bridge still reports running after guarded stop")
PY
}

backup_sqlite_databases() {
  local dest_dir="${RUN_BACKUP_DIR}/sqlite"
  mkdir -p "${dest_dir}"
  info "Taking consistent SQLite backups into ${dest_dir} (no bridge.json/lock/shm/wal)..."
  pct exec "${CTID}" -- /opt/xbloom-studio/venv/bin/python - \
    "${APP_UID}" "${APP_GID}" "${TIMESTAMP}" <<'PY'
import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

uid = int(sys.argv[1])
gid = int(sys.argv[2])
stamp = sys.argv[3]

env_file = Path("/etc/xbloom-studio/environment")
env = dict(os.environ)
env["PYTHONDONTWRITEBYTECODE"] = "1"
if env_file.is_file():
    for raw_line in env_file.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        env.setdefault(k.strip(), v.strip().strip('"').strip("'"))

state_dir = Path(env.get("XBLOOM_STATE_DIR", "/var/lib/xbloom-studio"))
os.setgroups([])
os.setgid(gid)
os.setuid(uid)

backup_root = state_dir / "backups" / f"pre-oci-{stamp}"
backup_root.mkdir(parents=True, exist_ok=True)
results = []

state_db = state_dir / "state.db"
if state_db.is_file():
    target = backup_root / "state.db"
    proc = subprocess.run(
        [
            "/opt/xbloom-studio/venv/bin/xbloom-state",
            "--state-dir",
            str(state_dir),
            "backup",
            "--destination",
            str(target),
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    if proc.returncode != 0:
        raise SystemExit(f"xbloom-state backup failed: {proc.stderr or proc.stdout}")
    with sqlite3.connect(str(target)) as conn:
        check = conn.execute("PRAGMA integrity_check").fetchone()[0]
        if check != "ok":
            raise SystemExit(f"state.db backup integrity check failed: {check}")
    results.append({"source": str(state_db), "backup": str(target), "integrity": check})

web_auth_db = state_dir / "web" / "web_auth.sqlite3"
if web_auth_db.is_file():
    target = backup_root / "web_auth.sqlite3"
    src = sqlite3.connect(f"file:{web_auth_db}?mode=ro", uri=True)
    dst = sqlite3.connect(str(target))
    try:
        src.backup(dst)
        check = dst.execute("PRAGMA integrity_check").fetchone()[0]
        if check != "ok":
            raise SystemExit(f"web_auth.sqlite3 backup integrity check failed: {check}")
    finally:
        dst.close()
        src.close()
    results.append({"source": str(web_auth_db), "backup": str(target), "integrity": check})

# Never copy bridge.json, bridge.lock, *-shm, or *-wal.
print(json.dumps({"backup_root": str(backup_root), "databases": results}))
PY

  local db_name
  for db_name in state.db web_auth.sqlite3; do
    if pct exec "${CTID}" -- test -f "/var/lib/xbloom-studio/backups/pre-oci-${TIMESTAMP}/${db_name}"; then
      pct exec "${CTID}" -- cat "/var/lib/xbloom-studio/backups/pre-oci-${TIMESTAMP}/${db_name}" >"${dest_dir}/${db_name}"
      chmod 0600 "${dest_dir}/${db_name}"
    fi
  done
  info "SQLite backups copied to host backup directory."
}

resolve_upgrade_resolv_conf() {
  local ct_state="$1"
  local out_file="$2"
  local prev_file="${RUN_BACKUP_DIR}/resolv.conf.prev"

  # Priority 3 candidate: capture live /etc/resolv.conf while CT is still running.
  rm -f -- "${prev_file}"
  if [[ -z "${NAMESERVER}" && "${ct_state}" == "running" ]]; then
    pct exec "${CTID}" -- cat /etc/resolv.conf >"${prev_file}" 2>/dev/null || rm -f -- "${prev_file}"
  fi

  local source_label
  source_label="$(python3 - "${NAMESERVER}" "${CT_CONF}" "${prev_file}" "${out_file}" <<'PY'
import pathlib
import re
import sys

explicit_ns, ct_conf_path, prev_path, out_path = sys.argv[1:5]


def has_nameserver(text: str) -> bool:
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) >= 2 and parts[0] == "nameserver" and not parts[1].startswith("#"):
            return True
    return False


# Priority 1: explicit --nameserver flag (whitespace/comma separated; preserves IPv6).
if explicit_ns.strip():
    addrs = [tok for tok in re.split(r"[\s,]+", explicit_ns.strip()) if tok]
    if addrs:
        content = "\n".join(f"nameserver {addr}" for addr in addrs) + "\n"
        if has_nameserver(content):
            pathlib.Path(out_path).write_text(content, encoding="utf-8")
            print("--nameserver flag")
            raise SystemExit(0)

# Priority 2: active (non-snapshot) nameserver:/searchdomain: from CT_CONF.
# Split on FIRST ':' only so IPv6 nameserver addresses are preserved intact.
conf_file = pathlib.Path(ct_conf_path)
if conf_file.is_file():
    ns_addrs = []
    search_domains = []
    for raw in conf_file.read_text(encoding="utf-8", errors="ignore").splitlines():
        stripped = raw.strip()
        if stripped.startswith("["):
            break
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            continue
        key, val = stripped.split(":", 1)
        key = key.strip()
        val = val.strip()
        if not val:
            continue
        if key == "nameserver":
            ns_addrs.extend(tok for tok in re.split(r"[\s,]+", val) if tok)
        elif key == "searchdomain":
            search_domains.extend(tok for tok in re.split(r"[\s,]+", val) if tok)
    if ns_addrs:
        lines = [f"nameserver {addr}" for addr in ns_addrs]
        if search_domains:
            lines.append("search " + " ".join(search_domains))
        content = "\n".join(lines) + "\n"
        if has_nameserver(content):
            pathlib.Path(out_path).write_text(content, encoding="utf-8")
            print(f"{ct_conf_path}")
            raise SystemExit(0)

# Priority 3: live /etc/resolv.conf captured from the running CT.
prev_file = pathlib.Path(prev_path)
if prev_file.is_file():
    prev_text = prev_file.read_text(encoding="utf-8", errors="ignore")
    if has_nameserver(prev_text):
        pathlib.Path(out_path).write_text(
            prev_text if prev_text.endswith("\n") else prev_text + "\n",
            encoding="utf-8",
        )
        print("running CT /etc/resolv.conf")
        raise SystemExit(0)

raise SystemExit(1)
PY
)" || fail "no valid DNS nameserver found from --nameserver, ${CT_CONF}, or running CT /etc/resolv.conf; aborting before stopping CT. Re-run with --nameserver <ip>."

  info "Resolved DNS config for upgraded rootfs from ${source_label} -> ${out_file}"
}

extract_oci_layer_to_volume() {
  local tar_file="$1"
  local resolv_src="$2"
  local new_vol_name="vm-${CTID}-rootfs-${TIMESTAMP}"
  local vol_id="${STORAGE}:${new_vol_name}"

  WORK_DIR="$(mktemp -d)"
  chmod 0755 "${WORK_DIR}"
  MOUNT_DIR="${WORK_DIR}/mnt"
  mkdir -p "${MOUNT_DIR}"
  chmod 0755 "${MOUNT_DIR}"

  info "Reading OCI manifest and layer descriptor from ${tar_file}..."
  local layer_info layer_rel layer_media
  layer_info="$(python3 - "${tar_file}" <<'PY'
import json
import sys
import tarfile

with tarfile.open(sys.argv[1], "r:") as tf:
    index = json.loads(tf.extractfile("index.json").read().decode("utf-8"))
    manifest_desc = index["manifests"][0]
    m_digest = manifest_desc["digest"].split(":", 1)[1]
    manifest = json.loads(tf.extractfile(f"blobs/sha256/{m_digest}").read().decode("utf-8"))
    layer_desc = manifest["layers"][0]
    l_digest = layer_desc["digest"].split(":", 1)[1]
    print(f"blobs/sha256/{l_digest} {layer_desc['mediaType']}")
PY
)"
  layer_rel="${layer_info%% *}"
  layer_media="${layer_info##* }"
  tar -xf "${tar_file}" -C "${WORK_DIR}" "${layer_rel}"
  chmod -R a+rX "${WORK_DIR}/blobs"

  local decompress_cmd
  case "${layer_media}" in
    *+zstd) decompress_cmd="zstd -dc" ;;
    *+gzip) decompress_cmd="gzip -dc" ;;
    *) fail "unsupported OCI layer mediaType: ${layer_media}" ;;
  esac

  info "Allocating fresh rootfs volume ${vol_id} (${ROOTFS_SIZE})..."
  pvesm alloc "${STORAGE}" "${CTID}" "${new_vol_name}" "${ROOTFS_SIZE}" >/dev/null
  local dev_path
  dev_path="$(pvesm path "${vol_id}")"
  [[ -n "${dev_path}" ]] || fail "could not resolve block/path for ${vol_id}"

  mkfs.ext4 -F -L "xbloom-rootfs" "${dev_path}" >/dev/null
  mount "${dev_path}" "${MOUNT_DIR}"
  chown "${ID_MAP_BASE}:${ID_MAP_BASE}" "${MOUNT_DIR}"

  info "Extracting rootfs via lxc-usernsexec -m b:0:${ID_MAP_BASE}:${ID_MAP_COUNT}..."
  # Stream decompressed layer into user-namespaced tar so container UIDs map cleanly.
  ${decompress_cmd} "${WORK_DIR}/${layer_rel}" \
    | lxc-usernsexec -m "b:0:${ID_MAP_BASE}:${ID_MAP_COUNT}" -- \
      tar --numeric-owner --exclude='./dev/*' -C "${MOUNT_DIR}" -xf -

  [[ -f "${resolv_src}" ]] || fail "resolved resolv.conf missing at ${resolv_src}"
  if [[ -L "${MOUNT_DIR}/etc" || ! -d "${MOUNT_DIR}/etc" ]]; then
    fail "extracted rootfs ${MOUNT_DIR}/etc is missing or is a symlink; refusing to write resolv.conf"
  fi
  local mount_real etc_real tmp_resolv
  mount_real="$(realpath -e -- "${MOUNT_DIR}")"
  etc_real="$(realpath -e -- "${MOUNT_DIR}/etc")"
  [[ "${etc_real}" == "${mount_real}/etc" ]] || fail "extracted rootfs etc escapes mount (${etc_real})"
  tmp_resolv="${MOUNT_DIR}/etc/.resolv.conf.tmp.$$"
  rm -f -- "${tmp_resolv}"
  cat -- "${resolv_src}" >"${tmp_resolv}"
  chown "${ID_MAP_BASE}:${ID_MAP_BASE}" "${tmp_resolv}"
  chmod 0644 "${tmp_resolv}"
  mv -fT -- "${tmp_resolv}" "${MOUNT_DIR}/etc/resolv.conf"
  info "Installed /etc/resolv.conf into extracted rootfs (0644, ${ID_MAP_BASE}:${ID_MAP_BASE})."

  sync
  umount "${MOUNT_DIR}"
  MOUNT_DIR=""

  EXTRACTED_VOL_ID="${vol_id}"
}

swap_rootfs_conf() {
  local new_vol_id="$1"
  local tmp_conf="${WORK_DIR}/lxc-${CTID}.conf.new"

  python3 - "${CT_CONF}" "${tmp_conf}" "${new_vol_id}" "${DBUS_HOST_PATH}" <<'PY'
import pathlib
import sys

src = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
dst = pathlib.Path(sys.argv[2])
new_vol = sys.argv[3]
dbus_host = sys.argv[4]

lines = src.splitlines()
active = []
snapshot_tail = []
in_snapshot = False
for line in lines:
    if not in_snapshot and line.strip().startswith("["):
        in_snapshot = True
    if in_snapshot:
        snapshot_tail.append(line)
    else:
        active.append(line)

out = []
replaced_rootfs = False
has_entrypoint = False
has_ostype = False
has_dbus_mount = False

for line in active:
    stripped = line.strip()
    if stripped.startswith("rootfs:"):
        # Preserve optional size/mount options after the first comma if present.
        rest = stripped.split(":", 1)[1].strip()
        opts = ""
        if "," in rest:
            _, opts = rest.split(",", 1)
            opts = "," + opts
        out.append(f"rootfs: {new_vol}{opts}")
        replaced_rootfs = True
    elif stripped.startswith("entrypoint:") or stripped.startswith("lxc.init.cmd:"):
        out.append("entrypoint: /opt/xbloom-studio/bin/xbloom-oci-supervisor")
        has_entrypoint = True
    elif stripped.startswith("ostype:"):
        out.append("ostype: unmanaged")
        has_ostype = True
    else:
        if "mnt/host-dbus" in stripped:
            has_dbus_mount = True
        out.append(line)

if not replaced_rootfs:
    out.insert(0, f"rootfs: {new_vol}")
if not has_ostype:
    out.append("ostype: unmanaged")
if not has_entrypoint:
    out.append("entrypoint: /opt/xbloom-studio/bin/xbloom-oci-supervisor")
if not has_dbus_mount:
    out.append(f"lxc.mount.entry: {dbus_host} mnt/host-dbus none bind,ro,create=dir 0 0")

out.extend(snapshot_tail)
dst.write_text("\n".join(out) + "\n", encoding="utf-8")
PY

  # /etc/pve is pmxcfs (FUSE) which rejects fchmod from cp -a; stream contents in place.
  cat "${tmp_conf}" >"${CT_CONF}"
  info "Updated ${CT_CONF}: rootfs -> ${new_vol_id} (mp1/mp2 and /mnt/host-dbus preserved)."
}

verify_three_way() {
  info "Running 3-way post-deploy verification (timeout=${VERIFY_TIMEOUT}s)..."
  pct exec "${CTID}" -- /opt/xbloom-studio/venv/bin/python - \
    "${APP_UID}" "${APP_GID}" "${WEB_PORT}" "${DBUS_UID}" "${VERIFY_TIMEOUT}" <<'PY'
import asyncio
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

uid = int(sys.argv[1])
gid = int(sys.argv[2])
default_port = sys.argv[3]
expected_dbus_uid = sys.argv[4]
timeout_s = int(sys.argv[5])

env_file = Path("/etc/xbloom-studio/environment")
if env_file.is_file():
    for raw_line in env_file.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))

port = os.environ.get("XBLOOM_BIND_PORT", default_port) or default_port
health_url = f"http://127.0.0.1:{port}/api/health"

# Drop to unprivileged app user for all checks.
os.setgroups([])
os.setgid(gid)
os.setuid(uid)

# (a) Web /api/health
deadline = time.monotonic() + timeout_s
last_err = "unknown"
while time.monotonic() < deadline:
    try:
        with urllib.request.urlopen(health_url, timeout=3.0) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            if resp.status == 200 and body == {"status": "ok"}:
                print(f"[OK 1/4] Web health: {health_url} -> {body}")
                break
            last_err = f"status={resp.status} body={body}"
    except (urllib.error.URLError, OSError, ValueError) as exc:
        last_err = str(exc)
    time.sleep(0.5)
else:
    raise SystemExit(f"[FAIL 1/4] Web health check failed for {health_url}: {last_err}")

# (b) Bridge RPC status
sys.path.insert(0, "/opt/xbloom-studio/current/backend")
import bridge_client  # noqa: E402

deadline = time.monotonic() + timeout_s
while time.monotonic() < deadline:
    st = bridge_client.status()
    if isinstance(st, dict) and st.get("running") is True and st.get("available") is True:
        print(f"[OK 2/4] Bridge RPC: running={st['running']} available={st['available']} phase={st.get('phase')!r}")
        break
    last_err = json.dumps(st, ensure_ascii=False)
    time.sleep(0.5)
else:
    raise SystemExit(f"[FAIL 2/4] Bridge RPC status check failed: {last_err}")

# (c) Non-destructive BLE / D-Bus org.bluez access as app UID over /mnt/host-dbus
dbus_addr = os.environ.get("DBUS_SYSTEM_BUS_ADDRESS", "unix:path=/mnt/host-dbus/system_bus_socket")
os.environ["DBUS_SYSTEM_BUS_ADDRESS"] = dbus_addr
os.environ.setdefault("BLEAK_DBUS_AUTH_UID", expected_dbus_uid)


async def check_bluez_dbus() -> None:
    from dbus_fast import Message, MessageType
    from dbus_fast.aio import MessageBus
    from dbus_fast.auth import AuthExternal
    from dbus_fast.constants import BusType

    auth_uid_raw = os.environ.get("BLEAK_DBUS_AUTH_UID", "").strip()
    auth = AuthExternal(uid=int(auth_uid_raw)) if auth_uid_raw else None
    bus = await MessageBus(bus_type=BusType.SYSTEM, auth=auth).connect()
    try:
        reply = await bus.call(
            Message(
                destination="org.bluez",
                path="/",
                interface="org.freedesktop.DBus.ObjectManager",
                member="GetManagedObjects",
            )
        )
        if reply.message_type == MessageType.ERROR:
            raise RuntimeError(f"org.bluez GetManagedObjects error: {reply.error_name} {reply.body}")
        adapters = [
            path
            for path, ifaces in (reply.body[0] if reply.body else {}).items()
            if isinstance(ifaces, dict) and "org.bluez.Adapter1" in ifaces
        ]
        if not adapters:
            raise RuntimeError("org.bluez reachable but no Bluetooth adapter (org.bluez.Adapter1) found")
        print(f"[OK 3/4] D-Bus org.bluez access OK as uid={uid} (addr={dbus_addr}, adapters={adapters})")
    finally:
        bus.disconnect()


asyncio.run(check_bluez_dbus())

# (d) DNS resolver configuration readable as app UID
resolv_path = Path("/etc/resolv.conf")
try:
    resolv_text = resolv_path.read_text(encoding="utf-8")
except OSError as exc:
    raise SystemExit(f"[FAIL 4/4] Cannot read {resolv_path} as uid={uid}: {exc}")
nameservers = [
    parts[1]
    for raw in resolv_text.splitlines()
    if (line := raw.strip())
    and not line.startswith("#")
    and len(parts := line.split()) >= 2
    and parts[0] == "nameserver"
    and not parts[1].startswith("#")
]
if not nameservers:
    raise SystemExit(f"[FAIL 4/4] {resolv_path} contains no non-comment nameserver entries")
print(f"[OK 4/4] DNS resolv.conf readable as uid={uid} (nameservers={nameservers})")
PY
}

do_create() {
  [[ -n "${TAR_PATH}" ]] || fail "--mode create requires --tar"
  [[ -n "${IP_CFG}" ]] || fail "--mode create requires --ip (e.g. <CT_IP>/24 or dhcp)"
  [[ -n "${STATE_MP}" ]] || fail "--mode create requires --state-mp (persistent /var/lib/xbloom-studio)"
  [[ -n "${ETC_MP}" ]] || fail "--mode create requires --etc-mp (persistent /etc/xbloom-studio)"

  local net0="name=eth0,bridge=${BRIDGE},ip=${IP_CFG}"
  [[ -n "${GW_CFG}" ]] && net0="${net0},gw=${GW_CFG}"

  local cmd=(
    pct create "${CTID}" "${TAR_PATH}"
    --unprivileged 1
    --ostype unmanaged
    --rootfs "${STORAGE}:${ROOTFS_SIZE}"
    --net0 "${net0}"
    --mp1 "${STATE_MP}"
    --mp2 "${ETC_MP}"
    --onboot 1
    --start 0
  )
  [[ -n "${NAMESERVER}" ]] && cmd+=(--nameserver "${NAMESERVER}")

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    info "[dry-run] Would run: ${cmd[*]}"
    info "[dry-run] Would append: lxc.mount.entry: ${DBUS_HOST_PATH} mnt/host-dbus none bind,ro,create=dir 0 0"
    info "[dry-run] Populate /etc/xbloom-studio/environment (mode 0600, root-owned) before starting CT."
    return 0
  fi

  info "Creating unprivileged PVE 9.1 OCI CT ${CTID}..."
  "${cmd[@]}"
  printf 'lxc.mount.entry: %s mnt/host-dbus none bind,ro,create=dir 0 0\n' "${DBUS_HOST_PATH}" >>"${CT_CONF}"
  info "Created CT ${CTID}. Populate /etc/xbloom-studio/environment (and optional design.env) before starting."
}

do_upgrade() {
  [[ -n "${TAR_PATH}" ]] || fail "--mode upgrade requires --tar"
  ct_exists || fail "CT ${CTID} does not exist at ${CT_CONF}"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    info "[dry-run] Upgrade plan for CT ${CTID}:"
    info "  1. Check running is True and available is True and idle is True"
    info "  2. Stop web only (SIGUSR1 for xbloom-oci-supervisor, systemctl stop for systemd)"
    info "  3. Re-check running is True and available is True and idle is True"
    info "  4. Run non-force guarded python -m xbloom_ble.bridge stop"
    info "  5. Backup state.db (xbloom-state backup) and web/web_auth.sqlite3 (SQLite backup API)"
    info "  6. Stop CT, back up ${CT_CONF}, extract ${TAR_PATH} via lxc-usernsexec -m b:0:${ID_MAP_BASE}:${ID_MAP_COUNT} (writing resolved /etc/resolv.conf), swap rootfs LV only"
    info "  7. Start CT and run post-deploy verification (web /api/health, bridge RPC, D-Bus org.bluez, /etc/resolv.conf as uid=${APP_UID})"
    return 0
  fi

  for cmd in pct pvesm lxc-usernsexec mkfs.ext4 python3 tar; do
    command -v "${cmd}" >/dev/null 2>&1 || fail "missing required host command: ${cmd}"
  done

  mkdir -p "${RUN_BACKUP_DIR}"
  local was_running=0
  local pid1="" ct_state
  local resolv_file="${RUN_BACKUP_DIR}/resolv.conf.resolved"
  ct_state="$(ct_state_checked)"
  resolve_upgrade_resolv_conf "${ct_state}" "${resolv_file}"
  if [[ "${ct_state}" == "running" ]]; then
    was_running=1
    pid1="$(detect_pid1_kind)"
    check_bridge_idle "pre-stop"
    stop_web_only "${pid1}"
    if ! check_bridge_idle "post-web-stop"; then
      resume_web "${pid1}"
      fail "bridge became busy while stopping web; web resumed and upgrade aborted"
    fi
    if ! guarded_bridge_stop; then
      resume_web "${pid1}"
      fail "guarded bridge stop failed; web resumed and upgrade aborted"
    fi
    backup_sqlite_databases
  else
    info "CT ${CTID} is currently stopped; skipping live idle/stop checks and backing up conf only."
  fi

  cp -a "${CT_CONF}" "${RUN_BACKUP_DIR}/lxc-${CTID}.conf"
  info "Backed up ${CT_CONF} -> ${RUN_BACKUP_DIR}/lxc-${CTID}.conf"

  if [[ "${was_running}" -eq 1 ]]; then
    info "Stopping CT ${CTID}..."
    pct stop "${CTID}"
  fi

  EXTRACTED_VOL_ID=""
  extract_oci_layer_to_volume "${TAR_PATH}" "${resolv_file}"
  swap_rootfs_conf "${EXTRACTED_VOL_ID}"

  info "Starting CT ${CTID}..."
  pct start "${CTID}"

  if ! verify_three_way; then
    fail "3-way verification failed! Roll back rootfs with: bash deploy/oci/deploy-pve-oci.sh --mode rollback --ctid ${CTID} --rollback-conf ${RUN_BACKUP_DIR}/lxc-${CTID}.conf"
  fi

  info "Upgrade succeeded for CT ${CTID}."
  info "  Previous rootfs preserved; rollback conf: ${RUN_BACKUP_DIR}/lxc-${CTID}.conf"
  info "  SQLite backups (if taken): ${RUN_BACKUP_DIR}/sqlite/"
}

do_rollback() {
  [[ -n "${ROLLBACK_CONF}" ]] || fail "--mode rollback requires --rollback-conf <path>"
  ct_exists || fail "CT ${CTID} does not exist at ${CT_CONF}"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    info "[dry-run] Would stop CT ${CTID}, restore ${ROLLBACK_CONF} -> ${CT_CONF}, start CT, and run 3-way verification."
    info "[dry-run] Note: SQLite schema rollback requires restoring state.db/web_auth.sqlite3 from the saved backup separately."
    return 0
  fi

  local state
  state="$(ct_state_checked)"
  if [[ "${state}" == "running" ]]; then
    local pid1
    pid1="$(detect_pid1_kind)"
    check_bridge_idle "pre-rollback"
    stop_web_only "${pid1}"
    if ! check_bridge_idle "post-web-stop-rollback"; then
      resume_web "${pid1}"
      fail "bridge became busy while stopping web for rollback; web resumed and rollback aborted"
    fi
    if ! guarded_bridge_stop; then
      resume_web "${pid1}"
      fail "guarded bridge stop failed during rollback; web resumed and rollback aborted"
    fi
    info "Stopping CT ${CTID} for rollback..."
    pct stop "${CTID}"
  fi

  local failed_conf="${BACKUP_DIR}/lxc-${CTID}-before-rollback-${TIMESTAMP}.conf"
  mkdir -p "${BACKUP_DIR}"
  cp -a "${CT_CONF}" "${failed_conf}"
  cat "${ROLLBACK_CONF}" >"${CT_CONF}"
  info "Restored ${ROLLBACK_CONF} -> ${CT_CONF} (saved previous conf at ${failed_conf})."
  info "NOTE: If the failed release migrated SQLite schema, restore state.db / web_auth.sqlite3 from backup before starting."

  pct start "${CTID}"
  verify_three_way
  info "Rollback succeeded for CT ${CTID}."
}

if [[ "${MODE}" == "auto" ]]; then
  if ct_exists; then
    MODE="upgrade"
  else
    MODE="create"
  fi
fi

case "${MODE}" in
  create) do_create ;;
  upgrade) do_upgrade ;;
  verify)
    if [[ "${DRY_RUN}" -eq 1 ]]; then
      info "[dry-run] Would run 3-way verification on CT ${CTID} (port=${WEB_PORT}, uid=${APP_UID}, dbus_uid=${DBUS_UID})."
    else
      verify_three_way
    fi
    ;;
  rollback) do_rollback ;;
esac
