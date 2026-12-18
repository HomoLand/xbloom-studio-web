#!/usr/bin/env bash
# Build a PVE 9.1 native OCI image tarball (PVE::RS::OCI compatible) for xBloom Studio.
#
# Uses a clean python:3.13-slim base image (no custom ELF pruning) and removes
# only explicit build/cache/test/doc files.
#
# Usage:
#   bash deploy/oci/build-oci-tar.sh \
#     --brew-dir <path-to-xbloom-studio-brew> \
#     [--web-dir <path-to-xbloom-studio-web>] \
#     [--frontend-dist <path-to-frontend-dist>] \
#     [--supervisor-bin <prebuilt-linux-amd64-binary>] \
#     [--output <dist/xbloom-studio-oci.tar>] \
#     [--compression <zstd-ultra|zstd|gzip>] \
#     [--uid 999] [--gid 991] \
#     [--base-image python:3.13-slim]
#
# Alternative to --brew-dir:
#     --core-wheel <xbloom_studio_core-*.whl> \
#     --knowledge-dir <knowledge-bundle-with-manifest.json> \
#     [--skill-dir <skills/xbloom-studio-brew>]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_WEB_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"

fail() {
  echo "build-oci-tar: $*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: bash deploy/oci/build-oci-tar.sh [options]

Source options (choose --brew-dir OR --core-wheel + --knowledge-dir):
  --brew-dir <path>         Path to xbloom-studio-brew checkout
  --core-wheel <path>       Prebuilt non-editable xbloom_studio_core-*.whl
  --knowledge-dir <path>    Validated knowledge directory (with manifest.json)
  --skill-dir <path>        Optional skill directory to stage under current/skill

Optional options:
  --web-dir <path>          Path to xbloom-studio-web checkout (default: repo root)
  --frontend-dist <path>    Path to built frontend/dist (default: <web-dir>/frontend/dist)
  --supervisor-bin <path>   Prebuilt Linux amd64 xbloom-oci-supervisor binary
  --output <path>           Output OCI tar path (default: <web-dir>/dist/xbloom-studio-oci.tar)
  --compression <mode>      zstd-ultra (default), zstd, or gzip
  --uid <uid>               Unprivileged container user UID (default: 999)
  --gid <gid>               Unprivileged container user GID (default: 991)
  --base-image <image>      Base container image (default: python:3.13-slim)
  -h, --help                Show this help
USAGE
}

WEB_DIR="${DEFAULT_WEB_DIR}"
BREW_DIR=""
CORE_WHEEL=""
KNOWLEDGE_DIR=""
SKILL_DIR=""
FRONTEND_DIST=""
SUPERVISOR_BIN=""
OUTPUT=""
COMPRESSION="zstd-ultra"
APP_UID="999"
APP_GID="991"
BASE_IMAGE="python:3.13-slim"

while (($#)); do
  case "$1" in
    --web-dir|--brew-dir|--core-wheel|--knowledge-dir|--skill-dir|--frontend-dist|--supervisor-bin|--output|--compression|--uid|--gid|--base-image)
      [[ -n "${2:-}" ]] || fail "missing value for $1"
      case "$1" in
        --web-dir) WEB_DIR="$(realpath -e -- "$2")" ;;
        --brew-dir) BREW_DIR="$(realpath -e -- "$2")" ;;
        --core-wheel) CORE_WHEEL="$(realpath -e -- "$2")" ;;
        --knowledge-dir) KNOWLEDGE_DIR="$(realpath -e -- "$2")" ;;
        --skill-dir) SKILL_DIR="$(realpath -e -- "$2")" ;;
        --frontend-dist) FRONTEND_DIST="$(realpath -e -- "$2")" ;;
        --supervisor-bin) SUPERVISOR_BIN="$(realpath -e -- "$2")" ;;
        --output) OUTPUT="$2" ;;
        --compression) COMPRESSION="$2" ;;
        --uid) APP_UID="$2" ;;
        --gid) APP_GID="$2" ;;
        --base-image) BASE_IMAGE="$2" ;;
      esac
      shift 2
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

case "${COMPRESSION}" in
  gzip) COMPRESSION_CMD="gzip" ;;
  zstd|zstd-ultra) COMPRESSION_CMD="zstd" ;;
  *) fail "unsupported --compression '${COMPRESSION}' (expected zstd-ultra, zstd, or gzip)" ;;
esac

[[ "${APP_UID}" =~ ^[0-9]+$ && "${APP_GID}" =~ ^[0-9]+$ ]] || fail "--uid and --gid must be non-negative integers"
[[ -f "${WEB_DIR}/backend/serve.py" ]] || fail "invalid --web-dir (missing backend/serve.py): ${WEB_DIR}"
[[ -f "${WEB_DIR}/backend/requirements-runtime.txt" ]] || fail "missing backend/requirements-runtime.txt under ${WEB_DIR}"

if [[ -n "${BREW_DIR}" ]]; then
  if [[ -n "${CORE_WHEEL}" || -n "${KNOWLEDGE_DIR}" ]]; then
    fail "--brew-dir cannot be combined with --core-wheel or --knowledge-dir"
  fi
  [[ -f "${BREW_DIR}/packages/core/pyproject.toml" ]] || fail "invalid --brew-dir (missing packages/core/pyproject.toml)"
  [[ -f "${BREW_DIR}/skills/xbloom-studio-brew/SKILL.md" ]] || fail "invalid --brew-dir (missing skills/xbloom-studio-brew/SKILL.md)"
else
  [[ -n "${CORE_WHEEL}" && -n "${KNOWLEDGE_DIR}" ]] || fail "specify --brew-dir OR both --core-wheel and --knowledge-dir"
  [[ -f "${CORE_WHEEL}" && "${CORE_WHEEL}" == *.whl ]] || fail "invalid --core-wheel: ${CORE_WHEEL}"
  [[ -f "${KNOWLEDGE_DIR}/manifest.json" ]] || fail "invalid --knowledge-dir (missing manifest.json): ${KNOWLEDGE_DIR}"
fi

if [[ -z "${FRONTEND_DIST}" ]]; then
  FRONTEND_DIST="${WEB_DIR}/frontend/dist"
fi
[[ -f "${FRONTEND_DIST}/index.html" ]] || fail "missing built frontend/dist/index.html at ${FRONTEND_DIST}"

if [[ -z "${OUTPUT}" ]]; then
  OUTPUT="${WEB_DIR}/dist/xbloom-studio-oci.tar"
fi

for cmd in docker python3 tar sha256sum "${COMPRESSION_CMD}"; do
  command -v "${cmd}" >/dev/null 2>&1 || fail "missing required command: ${cmd}"
done

if [[ -z "${SUPERVISOR_BIN}" ]]; then
  command -v rustc >/dev/null 2>&1 || fail "missing --supervisor-bin and rustc is not installed"
fi

WORK="$(mktemp -d)"
CONTAINER_NAME=""
IMAGE_TAG="xbloom-studio-oci-stage:$(date -u +%s)-$$"
cleanup() {
  if [[ -n "${CONTAINER_NAME}" ]]; then
    docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  fi
  docker image rm -f "${IMAGE_TAG}" >/dev/null 2>&1 || true
  rm -rf "${WORK}"
}
trap cleanup EXIT

CONTEXT="${WORK}/context"
STAGE="${CONTEXT}/stage"
mkdir -p "${STAGE}/wheels" "${STAGE}/backend" "${STAGE}/frontend/dist" "${STAGE}/knowledge" "${STAGE}/bin"

# 1. Supervisor binary
if [[ -n "${SUPERVISOR_BIN}" ]]; then
  install -m 0755 "${SUPERVISOR_BIN}" "${STAGE}/bin/xbloom-oci-supervisor"
else
  SUPERVISOR_SRC="${WEB_DIR}/deploy/oci/supervisor/src/main.rs"
  [[ -f "${SUPERVISOR_SRC}" ]] || fail "missing supervisor source: ${SUPERVISOR_SRC}"
  echo "Compiling xbloom-oci-supervisor with rustc..." >&2
  rustc --edition 2021 -O -C strip=symbols "${SUPERVISOR_SRC}" -o "${STAGE}/bin/xbloom-oci-supervisor"
  chmod 0755 "${STAGE}/bin/xbloom-oci-supervisor"
fi

# 2. Core wheel, knowledge bundle (with manifest.json), and skill tree
if [[ -n "${BREW_DIR}" ]]; then
  echo "Building non-editable xbloom-studio-core wheel from ${BREW_DIR}..." >&2
  python3 -m pip wheel --no-deps --no-build-isolation \
    -w "${STAGE}/wheels" "${BREW_DIR}/packages/core"
  wheel_count="$(find "${STAGE}/wheels" -maxdepth 1 -name 'xbloom_studio_core-*.whl' | wc -l)"
  [[ "${wheel_count}" -eq 1 ]] || fail "expected exactly 1 xbloom_studio_core wheel, found ${wheel_count}"

  echo "Generating validated knowledge bundle with manifest.json..." >&2
  python3 - "${BREW_DIR}" "${STAGE}/knowledge" <<'PY'
import importlib.util
import re
import sys
from pathlib import Path

brew_dir = Path(sys.argv[1])
out_dir = Path(sys.argv[2])
core_dir = brew_dir / "packages" / "core"
skill_dir = brew_dir / "skills" / "xbloom-studio-brew"

pyproject = (core_dir / "pyproject.toml").read_text(encoding="utf-8")
m = re.search(r'^version\s*=\s*"([^"]+)"', pyproject, re.MULTILINE)
if not m:
    raise SystemExit("packages/core/pyproject.toml missing version")
version = m.group(1)

spec = importlib.util.spec_from_file_location("xbloom_knowledge", core_dir / "xbloom_knowledge.py")
if spec is None or spec.loader is None:
    raise SystemExit("failed to load xbloom_knowledge.py")
knowledge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(knowledge)

knowledge.copy_knowledge_tree(skill_dir, out_dir)
manifest = knowledge.build_manifest(out_dir, version=version, core_version=version)
knowledge.write_manifest(out_dir / knowledge.MANIFEST_NAME, manifest)
knowledge.validate_bundle(out_dir, expected_version=version)
print(f"Knowledge bundle validated (version={version})")
PY

  mkdir -p "${STAGE}/skill"
  tar -C "${BREW_DIR}/skills/xbloom-studio-brew" \
    --exclude='./.venv' --exclude='./.pytest_cache' --exclude='./__pycache__' \
    --exclude='./.git' --exclude='./vendor' --exclude='./tests' \
    --exclude='*.pyc' --exclude='*.pyo' --exclude='*.tmp' \
    -cf - . | tar -C "${STAGE}/skill" -xf -
else
  cp "${CORE_WHEEL}" "${STAGE}/wheels/$(basename -- "${CORE_WHEEL}")"
  tar -C "${KNOWLEDGE_DIR}" --exclude='__pycache__' --exclude='*.pyc' -cf - . \
    | tar -C "${STAGE}/knowledge" -xf -
  if [[ -n "${SKILL_DIR}" ]]; then
    mkdir -p "${STAGE}/skill"
    tar -C "${SKILL_DIR}" \
      --exclude='./.venv' --exclude='./.pytest_cache' --exclude='./__pycache__' \
      --exclude='./.git' --exclude='./vendor' --exclude='./tests' \
      --exclude='*.pyc' --exclude='*.pyo' --exclude='*.tmp' \
      -cf - . | tar -C "${STAGE}/skill" -xf -
  fi
fi

# 3. Stage backend and frontend/dist (exclude dev/test/secrets/state)
tar -C "${WEB_DIR}/backend" \
  --exclude='./tests' --exclude='./.pytest_cache' --exclude='./__pycache__' \
  --exclude='./.venv' --exclude='./.env' --exclude='./.env.*' --exclude='./*.env' \
  --exclude='./requirements-dev.txt' --exclude='./*.db' --exclude='./*.db-*' --exclude='./*.sqlite' --exclude='./*.sqlite3*' \
  --exclude='*.pyc' --exclude='*.pyo' --exclude='*.tmp' \
  -cf - . | tar -C "${STAGE}/backend" -xf -
tar -C "${FRONTEND_DIST}" -cf - . | tar -C "${STAGE}/frontend/dist" -xf -

# Verify no forbidden files entered the staging context before docker build.
leaked_stage="$(find "${STAGE}" \( -name 'design.env' -o -name '.env' -o -name '*.db' -o -name '*.db-*' -o -name '*.sqlite' -o -name '*.sqlite3*' -o -name 'bridge.json' -o -name 'bridge.lock' -o -name '*.pem' -o -name '*.key' -o -name 'id_rsa' \) -print)"
[[ -z "${leaked_stage}" ]] || fail "refusing to package secret/state files found in stage: ${leaked_stage}"

# 4. Build clean python:3.13-slim rootfs (no custom ELF BFS pruner)
cat >"${CONTEXT}/Dockerfile" <<EOF
FROM ${BASE_IMAGE}

ARG APP_UID=${APP_UID}
ARG APP_GID=${APP_GID}

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

COPY stage/wheels /tmp/stage-wheels
COPY stage/backend/requirements-runtime.txt /tmp/requirements-runtime.txt

RUN set -eux; \
    if getent group "\${APP_GID}" >/dev/null 2>&1; then \
      existing_grp="\$(getent group "\${APP_GID}" | cut -d: -f1)"; \
      test "\${existing_grp}" = "xbloom"; \
    else \
      groupadd --system --gid "\${APP_GID}" xbloom; \
    fi; \
    if getent passwd "\${APP_UID}" >/dev/null 2>&1; then \
      existing_usr="\$(getent passwd "\${APP_UID}" | cut -d: -f1)"; \
      test "\${existing_usr}" = "xbloom"; \
    else \
      useradd --system --uid "\${APP_UID}" --gid "\${APP_GID}" \
        --home-dir /var/lib/xbloom-studio --shell /sbin/nologin xbloom; \
    fi; \
    python3 -m venv /opt/xbloom-studio/venv; \
    /opt/xbloom-studio/venv/bin/pip install --no-cache-dir \
      /tmp/stage-wheels/xbloom_studio_core-*.whl \
      -r /tmp/requirements-runtime.txt; \
    rm -rf /tmp/stage-wheels /tmp/requirements-runtime.txt; \
    find /opt/xbloom-studio/venv -type d \( -name '__pycache__' -o -name 'tests' \) \
      -path '*/site-packages/*' -prune -exec rm -rf {} +; \
    rm -rf /opt/xbloom-studio/venv/lib/python*/site-packages/pip* \
           /opt/xbloom-studio/venv/lib/python*/site-packages/setuptools* \
           /opt/xbloom-studio/venv/lib/python*/site-packages/wheel* \
           /opt/xbloom-studio/venv/bin/pip* \
           /opt/xbloom-studio/venv/bin/wheel* \
           /usr/local/lib/python*/site-packages/pip* \
           /usr/local/lib/python*/site-packages/setuptools* \
           /usr/local/lib/python*/site-packages/wheel* \
           /usr/local/bin/pip* \
           /var/lib/apt/lists/* \
           /var/cache/* \
           /usr/share/doc/* \
           /usr/share/man/* \
           /usr/share/info/* \
           /root/.cache/*; \
    find /opt/xbloom-studio/venv /usr/local/lib/python* \( -name '*.pyc' -o -name '*.pyo' \) -delete; \
    install -d -m 0755 /opt/xbloom-studio/bin /opt/xbloom-studio/current /mnt/host-dbus; \
    install -d -m 0700 -o "\${APP_UID}" -g "\${APP_GID}" /var/lib/xbloom-studio; \
    install -d -m 0750 -o 0 -g "\${APP_GID}" /etc/xbloom-studio; \
    install -d -m 1777 /tmp

COPY --chown=0:0 stage/bin/xbloom-oci-supervisor /opt/xbloom-studio/bin/xbloom-oci-supervisor
COPY --chown=0:0 stage/backend /opt/xbloom-studio/current/backend
COPY --chown=0:0 stage/frontend/dist /opt/xbloom-studio/current/frontend/dist
COPY --chown=0:0 stage/knowledge /opt/xbloom-studio/current/knowledge
RUN chmod 0755 /opt/xbloom-studio/bin/xbloom-oci-supervisor \
    && chmod -R u+rwX,go+rX,go-w /opt/xbloom-studio/current /opt/xbloom-studio/venv \
    && /opt/xbloom-studio/venv/bin/python -c "\
import sys; sys.path.insert(0, '/opt/xbloom-studio/current/backend'); \
import serve, main, bridge_client, xbloom_ble.bridge, xbloom_storage, xbloom_knowledge, bleak, yaml, fastapi, uvicorn, mcp, starlette, httpx, PIL, jsonschema; \
print('runtime imports OK')"
EOF

if [[ -d "${STAGE}/skill" ]]; then
  cat >>"${CONTEXT}/Dockerfile" <<'EOF'
COPY --chown=0:0 stage/skill /opt/xbloom-studio/current/skill
RUN chmod -R u+rwX,go+rX,go-w /opt/xbloom-studio/current/skill
EOF
fi

cat >>"${CONTEXT}/Dockerfile" <<'EOF'
# Ensure no bytecode was left behind by import smoke check.
RUN find /opt/xbloom-studio -type d -name '__pycache__' -prune -exec rm -rf {} + \
    && find /opt/xbloom-studio \( -name '*.pyc' -o -name '*.pyo' \) -delete
ENTRYPOINT ["/opt/xbloom-studio/bin/xbloom-oci-supervisor"]
STOPSIGNAL SIGTERM
EOF

echo "Building staging container image ${IMAGE_TAG} from ${BASE_IMAGE}..." >&2
docker build --platform linux/amd64 -t "${IMAGE_TAG}" "${CONTEXT}"

CONTAINER_NAME="$(docker create --platform linux/amd64 "${IMAGE_TAG}")"
echo "Exporting rootfs layer..." >&2
docker export "${CONTAINER_NAME}" -o "${WORK}/layer.tar"

# 5. Audit exported layer tarball for leaked secrets or runtime state
python3 - "${WORK}/layer.tar" <<'PY'
import posixpath
import sys
import tarfile

forbidden_names = {
    "design.env",
    ".env",
    "bridge.json",
    "bridge.lock",
    "id_rsa",
    "id_ed25519",
    "state.db",
    "state.db-wal",
    "state.db-shm",
}
forbidden_suffixes = (".db", ".db-wal", ".db-shm", ".sqlite", ".sqlite3", ".sqlite3-wal", ".sqlite3-shm")
violations = []

with tarfile.open(sys.argv[1], "r:") as tf:
    for member in tf.getmembers():
        norm = posixpath.normpath("/" + member.name.lstrip("./"))
        base = posixpath.basename(norm)
        if norm.startswith("/etc/xbloom-studio/") and norm != "/etc/xbloom-studio":
            violations.append(f"unexpected file under /etc/xbloom-studio: {norm}")
        if norm.startswith("/var/lib/xbloom-studio/") and norm != "/var/lib/xbloom-studio":
            violations.append(f"unexpected file under /var/lib/xbloom-studio: {norm}")
        if base in forbidden_names or base.endswith(forbidden_suffixes):
            violations.append(f"forbidden secret/state filename: {norm}")

if violations:
    for item in violations:
        print(f"SECURITY CHECK FAILED: {item}", file=sys.stderr)
    raise SystemExit(1)
print("Layer secret/state audit OK")
PY

# 6. Compress layer and assemble PVE 9.1 OCI image layout
LAYOUT="${WORK}/oci"
BLOBS="${LAYOUT}/blobs/sha256"
mkdir -p "${BLOBS}" "$(dirname -- "${OUTPUT}")"

DIFF_ID="$(sha256sum "${WORK}/layer.tar" | awk '{print $1}')"
if [[ "${COMPRESSION}" == "zstd-ultra" ]]; then
  zstd --ultra -22 --long=27 -T0 --rm "${WORK}/layer.tar"
  COMPRESSED_LAYER="${WORK}/layer.tar.zst"
  LAYER_MEDIA_KIND="layer.v1.tar+zstd"
elif [[ "${COMPRESSION}" == "zstd" ]]; then
  zstd -19 --long=27 -T0 --rm "${WORK}/layer.tar"
  COMPRESSED_LAYER="${WORK}/layer.tar.zst"
  LAYER_MEDIA_KIND="layer.v1.tar+zstd"
else
  gzip -n -9 "${WORK}/layer.tar"
  COMPRESSED_LAYER="${WORK}/layer.tar.gz"
  LAYER_MEDIA_KIND="layer.v1.tar+gzip"
fi

LAYER_SHA="$(sha256sum "${COMPRESSED_LAYER}" | awk '{print $1}')"
mv "${COMPRESSED_LAYER}" "${BLOBS}/${LAYER_SHA}"

python3 - "${LAYOUT}" "${LAYER_SHA}" "${DIFF_ID}" "${LAYER_MEDIA_KIND}" <<'PY'
import hashlib
import json
import pathlib
import sys

layout, layer_sha, diff_id, layer_media_kind = sys.argv[1:]
layout = pathlib.Path(layout)
blobs = layout / "blobs" / "sha256"
platform = {"os": "linux", "architecture": "amd64"}


def descriptor(kind: str, digest: str) -> dict:
    return {
        "mediaType": "application/vnd.oci.image." + kind,
        "digest": "sha256:" + digest,
        "size": (blobs / digest).stat().st_size,
    }


def write_blob(kind: str, obj: dict) -> dict:
    data = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    digest = hashlib.sha256(data).hexdigest()
    (blobs / digest).write_bytes(data)
    return descriptor(kind, digest)


config_desc = write_blob(
    "config.v1+json",
    {
        **platform,
        "rootfs": {"type": "layers", "diff_ids": ["sha256:" + diff_id]},
        "config": {
            "Entrypoint": ["/opt/xbloom-studio/bin/xbloom-oci-supervisor"],
            "WorkingDir": "/opt/xbloom-studio/current",
            "StopSignal": "SIGTERM",
            "Env": [
                "PATH=/opt/xbloom-studio/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                "PYTHONDONTWRITEBYTECODE=1",
                "PYTHONUNBUFFERED=1",
                "LANG=C.UTF-8",
            ],
            "Volumes": {
                "/var/lib/xbloom-studio": {},
                "/etc/xbloom-studio": {},
            },
        },
    },
)

manifest_desc = write_blob(
    "manifest.v1+json",
    {
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.manifest.v1+json",
        "config": config_desc,
        "layers": [descriptor(layer_media_kind, layer_sha)],
    },
)

(layout / "oci-layout").write_text(
    json.dumps({"imageLayoutVersion": "1.0.0"}, separators=(",", ":")),
    encoding="utf-8",
)
(layout / "index.json").write_text(
    json.dumps(
        {
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": [{**manifest_desc, "platform": platform}],
        },
        separators=(",", ":"),
    ),
    encoding="utf-8",
)
PY

tar -C "${LAYOUT}" -cf "${WORK}/image.tar" oci-layout index.json blobs
mv -f "${WORK}/image.tar" "${OUTPUT}"
echo "Created PVE 9.1 OCI image: ${OUTPUT}"
echo "  layer (${LAYER_MEDIA_KIND}): sha256:${LAYER_SHA} ($(stat -c%s "${OUTPUT}") bytes total tar)"
