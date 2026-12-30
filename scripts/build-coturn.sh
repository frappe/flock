#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
PREFIX="${TURN_INSTALL_PREFIX:-$ROOT/.dev/turn}"
BUILD=$(mktemp -d "${TURN_BUILD_PARENT:-/dev/shm}/flock-turn-build.XXXXXXXX")
trap 'rm -rf -- "$BUILD"' EXIT
export TURN_BUILD_DIR="$BUILD"
mkdir -p .dev/sources "$PREFIX" "$PREFIX/bin"
export PATH="${HOME:+$HOME/.local/bin:$HOME/.local/opt/system/bin:}$PATH"
use_system_openssl="${TURN_USE_SYSTEM_OPENSSL:-0}"
[[ "$use_system_openssl" == 1 ]] || use_system_openssl=0
export TURN_SKIP_SOURCES=""
[[ "$use_system_openssl" == 0 ]] || export TURN_SKIP_SOURCES=openssl
node --input-type=module <<'JS'
import {readFileSync,existsSync,renameSync,unlinkSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const skip=new Set((process.env.TURN_SKIP_SOURCES??'').split(',').filter(Boolean));
for(const s of JSON.parse(readFileSync('scripts/turn-sources.json'))){
 if(skip.has(s.name))continue;
 const f=`.dev/sources/${s.name}-${s.version}.tar.gz`;
 if(!existsSync(f)){
  const tmp=`${f}.${process.pid}.tmp`;
  try{
   execFileSync('curl',['--fail','--location','--proto','=https','--proto-redir','=https','--tlsv1.2','--retry','3','--connect-timeout','30','--speed-limit','1024','--speed-time','60','--max-time','900','--retry-max-time','900',s.url,'-o',tmp],{stdio:'inherit'});
   if(createHash('sha256').update(readFileSync(tmp)).digest('hex')!==s.sha256)throw Error(`Checksum mismatch: ${f}`);
   renameSync(tmp,f);
  }catch(err){
   try{unlinkSync(tmp);}catch{}
   throw err;
  }
 }
 if(createHash('sha256').update(readFileSync(f)).digest('hex')!==s.sha256)throw Error(`Checksum mismatch: ${f}`);
 execFileSync('tar',['xf',f,'-C',process.env.TURN_BUILD_DIR],{stdio:'inherit'});
}
JS
export LD_LIBRARY_PATH="$PREFIX/lib${HOME:+:$HOME/.local/opt/system/usr/lib/x86_64-linux-gnu}:${LD_LIBRARY_PATH:-}"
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
python3 - "$BUILD/coturn-4.19.2/src/apps/relay/turn_admin_server.c" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
src = path.read_text(encoding='utf-8')
target = '''        if (tsi->origin[0]) {
          myprintf(cs, "      origin: %s\\n", tsi->origin);
        }'''
replacement = '''        if (tsi->origin[0]) {
          char safe_origin[sizeof(tsi->origin)];
          size_t oi = 0;
          for (; oi + 1 < sizeof(safe_origin) && tsi->origin[oi]; ++oi) {
            unsigned char ch = (unsigned char)tsi->origin[oi];
            safe_origin[oi] = (ch < 0x20 || ch >= 0x7f) ? '_' : (char)ch;
          }
          safe_origin[oi] = '\\0';
          myprintf(cs, "      origin: %s\\n", safe_origin);
        }'''
if target not in src:
    raise SystemExit('Expected origin print block not found in turn_admin_server.c')
path.write_text(src.replace(target, replacement, 1), encoding='utf-8')
PY
(cd "$BUILD"/coturn-4.19.2; export TURN_NO_MYSQL=1 TURN_NO_PQ=1 TURN_NO_SQLITE=1 TURN_NO_MONGO=1 TURN_NO_HIREDIS=1 TURN_NO_PROMETHEUS=1; ./configure --prefix="$PREFIX"; make -j"$JOBS"; make install)
if [[ "$use_system_openssl" == 1 ]]; then
  ln -sfn "$(command -v openssl)" "$PREFIX/bin/openssl"
fi
"$PREFIX/bin/turnserver" --version
