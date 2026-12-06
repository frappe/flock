#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
PREFIX="${TURN_INSTALL_PREFIX:-$ROOT/.dev/turn}"
BUILD=$(mktemp -d "${TURN_BUILD_PARENT:-/dev/shm}/flock-turn-build.XXXXXXXX")
trap 'rm -rf -- "$BUILD"' EXIT
export TURN_BUILD_DIR="$BUILD"
mkdir -p .dev/sources "$PREFIX" "$PREFIX/bin"
export PATH="$HOME/.local/bin:$HOME/.local/opt/system/bin:$PATH"
# Ubuntu 24.04 CI already ships a patched libssl-dev. Building the bundled
# OpenSSL is only needed for hosts without a usable system toolchain.
use_system_openssl="${TURN_USE_SYSTEM_OPENSSL:-0}"
[[ "$use_system_openssl" == 1 ]] || use_system_openssl=0
# Never download sources that will not be compiled, but keep verifying every
# archive that is still built.
export TURN_SKIP_SOURCES=""
[[ "$use_system_openssl" == 0 ]] || export TURN_SKIP_SOURCES=openssl
node --input-type=module <<'JS'
import {readFileSync,existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const skip=new Set((process.env.TURN_SKIP_SOURCES??'').split(',').filter(Boolean));
for(const s of JSON.parse(readFileSync('scripts/turn-sources.json'))){
 if(skip.has(s.name))continue;
 const f=`.dev/sources/${s.name}-${s.version}.tar.gz`;
 if(!existsSync(f)) execFileSync('curl',['--fail','--location','--retry','3',s.url,'-o',f],{stdio:'inherit'});
 if(createHash('sha256').update(readFileSync(f)).digest('hex')!==s.sha256)throw Error(`Checksum mismatch: ${f}`);
 execFileSync('tar',['xf',f,'-C',process.env.TURN_BUILD_DIR],{stdio:'inherit'});
}
JS
export LD_LIBRARY_PATH="$PREFIX/lib:$HOME/.local/opt/system/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
export CC="${CC:-gcc}" CXX="${CXX:-g++}"
export PKGCONFIG="${PKGCONFIG:-$(command -v pkg-config)}"
export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig"
export CFLAGS="-O2 -I$PREFIX/include"
export CPPFLAGS="-I$PREFIX/include" LDFLAGS="-L$PREFIX/lib -Wl,-rpath,$PREFIX/lib"
JOBS="${BUILD_JOBS:-$(nproc 2>/dev/null || echo 4)}"
if [[ "$use_system_openssl" == 0 ]]; then
  (cd "$BUILD"/openssl-3.5.9; ./Configure --prefix="$PREFIX" --libdir=lib no-tests; make -j"$JOBS"; make install_sw)
fi
(cd "$BUILD"/libevent-2.1.13-stable; ./configure --prefix="$PREFIX" --disable-samples --disable-libevent-regress; make -j"$JOBS"; make install)
(cd "$BUILD"/coturn-4.19.2; export TURN_NO_MYSQL=1 TURN_NO_PQ=1 TURN_NO_SQLITE=1 TURN_NO_MONGO=1 TURN_NO_HIREDIS=1 TURN_NO_PROMETHEUS=1; ./configure --prefix="$PREFIX"; make -j"$JOBS"; make install)
if [[ "$use_system_openssl" == 1 ]]; then
  # Callers (configure-turn.mjs, operators) expect a PREFIX-local OpenSSL.
  ln -sfn "$(command -v openssl)" "$PREFIX/bin/openssl"
fi
"$PREFIX/bin/turnserver" --version
