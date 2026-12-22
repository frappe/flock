#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "$(uname -s):$(uname -m)" != Linux:x86_64 ]]; then
  echo 'The pinned mediasoup worker requires Linux x64.' >&2
  exit 1
fi

mapfile -t pin < <(node -e '
  const p = require("./scripts/mediasoup-release.json");
  console.log([p.version, p.worker.asset, p.worker.sha256].join("\n"));
')
version=${pin[0]}
asset=${pin[1]}
digest=${pin[2]}
module=node_modules/mediasoup
binary=$module/worker/out/Release/mediasoup-worker

node scripts/verify-mediasoup-bindings.cjs "$module"

mkdir -p .dev "$(dirname "$binary")"
exec 9>.dev/mediasoup-install.lock
flock 9
stage=$(mktemp -d .dev/mediasoup-install.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT

cache=${FLOCK_MEDIASOUP_RELEASE_DIR:-.dev/mediasoup-release/$version}
if [[ -f "$cache/$asset" ]]; then
  archive="$cache/$asset"
else
  archive="$stage/$asset"
  curl --fail --silent --show-error --location --retry 3 --connect-timeout 30 --speed-limit 1024 --speed-time 60 --max-time 900 --retry-max-time 900 \
    "https://github.com/versatica/mediasoup/releases/download/$version/$asset" --output "$archive"
fi

tar -xOf "$archive" mediasoup-worker > "$stage/mediasoup-worker"
printf '%s  %s\n' "$digest" "$stage/mediasoup-worker" | sha256sum --check --strict
if [[ "$archive" == "$stage/$asset" && -z "${FLOCK_MEDIASOUP_RELEASE_DIR:-}" ]]; then
  mkdir -p "$cache"
  mv "$archive" "$cache/$asset"
fi
chmod 0755 "$stage/mediasoup-worker"
mv -f "$stage/mediasoup-worker" "$binary"
printf '%s  %s\n' "$digest" "$binary" > "$stage/native-worker.sha256"
mv -f "$stage/native-worker.sha256" .dev/native-worker.sha256
printf 'mediasoup %s worker SHA-256 %s\n' "$version" "$digest"
