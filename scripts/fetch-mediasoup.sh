#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

case "$(uname -s):$(uname -m)" in
  Linux:x86_64) arch=x64 ;;
  Linux:aarch64) arch=arm64 ;;
  *) echo 'The pinned mediasoup worker requires Linux on x64 or ARM64.' >&2; exit 1 ;;
esac

mapfile -t pin < <(node -e '
  const p = require("./scripts/mediasoup-release.json");
  const worker = p.worker[process.argv[1]];
  console.log([p.version, worker.asset, worker.sha256].join("\n"));
' "$arch")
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
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 --connect-timeout 30 --speed-limit 1024 --speed-time 60 --max-time 900 --retry-max-time 900 \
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
