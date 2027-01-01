"""Strictly-typed privileged file-migration, HTTP, and backup/restore helpers for Flock deploy."""

from __future__ import annotations

import contextlib
import datetime
import hashlib
import hmac
import ipaddress
import itertools
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Literal
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import (
    HTTPDefaultErrorHandler,
    HTTPErrorProcessor,
    HTTPHandler,
    HTTPRedirectHandler,
    HTTPSHandler,
    OpenerDirector,
    Request,
)

if TYPE_CHECKING:
    from collections.abc import Callable

CHUNK = 65_536
SAFE_HEX_DIR = re.compile(r'^[0-9a-f]{16,64}$')
ALLOWED_RESTORE_FILES = re.compile(
    r'^(?:db\.sql|manifest\.json|control-sites/control\.localhost/site_config\.json'
    r'|data/(?:fleet-secret|provisioners\.json|metering-operators\.json)'
    r'|credentials-identity/[A-Za-z0-9][A-Za-z0-9._-]{0,55})$'
)
ALLOWED_RESTORE_DIRS = frozenset({
    'control-sites', 'control-sites/control.localhost', 'data', 'credentials-identity',
})
MAX_ARCHIVE_BYTES = 16 * 1024 * 1024 * 1024
PRIVATE_NETS = tuple(
    ipaddress.ip_network(n)
    for n in ('127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7')
)


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_a: object, **_kw: object) -> None:
        return None


def _open_dir_chain(
    root: str,
    parts: list[str],
    *,
    create_mode: int | None = None,
    chmod_leaf: bool = False,
) -> int:
    if any(p in ('', '.', '..') for p in parts):
        raise SystemExit('flock_ops: invalid relative path')
    cur = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        last = len(parts) - 1
        for idx, part in enumerate(parts):
            created = False
            if create_mode is not None:
                try:
                    os.mkdir(part, create_mode, dir_fd=cur)
                    created = True
                except FileExistsError:
                    pass
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur)
            os.close(cur)
            cur = nxt
            if create_mode is not None and (created or (chmod_leaf and idx == last)):
                os.fchmod(cur, create_mode)
    except BaseException:
        os.close(cur)
        raise
    return cur


def _read_rel_bytes(root: str, rel: str, max_bytes: int | None = None) -> bytes:
    parts = [p for p in rel.split('/') if p]
    if not parts:
        raise SystemExit('flock_ops: invalid relative path')
    dir_fd = _open_dir_chain(root, parts[:-1])
    try:
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise SystemExit(f'flock_ops: non-regular file refused: {rel}')
            if max_bytes is not None:
                data = os.read(fd, max_bytes + 1)
                if not data or len(data) > max_bytes:
                    raise SystemExit(f'flock_ops: invalid file size: {rel}')
                return data
            out = bytearray()
            while chunk := os.read(fd, CHUNK):
                out.extend(chunk)
            return bytes(out)
        finally:
            os.close(fd)
    finally:
        os.close(dir_fd)


def _cmd_read_rel(root: str, rel: str, *, secret: bool = False, print_size: bool = False) -> None:
    try:
        if secret:
            sys.stdout.buffer.write(_read_rel_bytes(root, rel, max_bytes=4096))
            return
        parts = [p for p in rel.split('/') if p]
        if not parts:
            raise SystemExit('flock_ops: invalid relative path')
        dir_fd = _open_dir_chain(root, parts[:-1])
        try:
            fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
            try:
                st = os.fstat(fd)
                if not stat.S_ISREG(st.st_mode):
                    raise SystemExit(f'flock_ops: non-regular file refused: {rel}')
                sent = 0
                while chunk := os.read(fd, CHUNK):
                    sys.stdout.buffer.write(chunk)
                    sent += len(chunk)
                sys.stdout.buffer.flush()
                if print_size:
                    if sent != st.st_size:
                        raise SystemExit(f'flock_ops: short read on {rel}: {sent} != {st.st_size}')
                    print(sent, file=sys.stderr, flush=True)
            finally:
                os.close(fd)
        finally:
            os.close(dir_fd)
    except FileNotFoundError as exc:
        if secret:
            raise SystemExit(3) from exc
        raise SystemExit(1) from exc


@dataclass(frozen=True, slots=True)
class WriteSpec:
    dir_mode: int = 0o700
    file_mode: int = 0o600
    chmod_leaf: bool = False
    stage_name: str | None = None


def _cmd_write_rel(root: str, rel: str, spec: WriteSpec) -> None:
    parts = [p for p in rel.split('/') if p]
    if not parts:
        raise SystemExit('flock_ops: invalid relative path')
    dir_fd = _open_dir_chain(root, parts[:-1], create_mode=spec.dir_mode, chmod_leaf=spec.chmod_leaf)
    tmp = spec.stage_name or f'.{parts[-1]}.tmp.{os.getpid()}'
    if '/' in tmp or tmp in ('', '.', '..'):
        os.close(dir_fd)
        raise SystemExit('flock_ops: invalid stage name')
    written = 0
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, spec.file_mode, dir_fd=dir_fd)
        try:
            with os.fdopen(fd, 'wb') as out:
                while chunk := sys.stdin.buffer.read(CHUNK):
                    out.write(chunk)
                    written += len(chunk)
                out.flush()
                os.fchmod(out.fileno(), spec.file_mode)
                os.fsync(out.fileno())
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(tmp, dir_fd=dir_fd)
            raise
        if spec.stage_name is not None:
            print(written, file=sys.stderr, flush=True)
        else:
            os.replace(tmp, parts[-1], src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    finally:
        os.close(dir_fd)


def _cmd_commit_rel(root: str, rel: str, stage_name: str) -> None:
    parts = [p for p in rel.split('/') if p]
    if not parts or '/' in stage_name or stage_name in ('', '.', '..'):
        raise SystemExit('flock_ops: invalid commit path')
    dir_fd = _open_dir_chain(root, parts[:-1])
    try:
        os.replace(stage_name, parts[-1], src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    finally:
        os.close(dir_fd)


def _list_dir_matches(dir_fd: int, regex: re.Pattern[str], prefix: str = '') -> None:
    for fn in sorted(os.listdir(dir_fd)):
        if regex.fullmatch(fn) and stat.S_ISREG(os.lstat(fn, dir_fd=dir_fd).st_mode):
            print(f'{prefix}{fn}')


def _cmd_list_rel(root: str, sub: str, pattern: str, nested: bool, *, missing_ok: bool = False) -> None:
    regex = re.compile(pattern)
    try:
        base_fd = _open_dir_chain(root, [p for p in sub.split('/') if p])
    except FileNotFoundError:
        if missing_ok:
            return
        raise
    try:
        if not nested:
            _list_dir_matches(base_fd, regex)
            return
        for cap in sorted(os.listdir(base_fd)):
            if not SAFE_HEX_DIR.fullmatch(cap) or not stat.S_ISDIR(os.lstat(cap, dir_fd=base_fd).st_mode):
                continue
            cfd = os.open(cap, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=base_fd)
            try:
                _list_dir_matches(cfd, regex, f'{cap}/')
            finally:
                os.close(cfd)
    finally:
        os.close(base_fd)


def _cmd_unlink_rel(root: str, rel: str, *, rmdir: bool = False) -> None:
    parts = [p for p in rel.split('/') if p]
    if not parts:
        raise SystemExit('flock_ops: invalid relative path')
    dir_fd = _open_dir_chain(root, parts[:-1])
    try:
        if rmdir:
            with contextlib.suppress(OSError):
                os.rmdir(parts[-1], dir_fd=dir_fd)
        else:
            os.unlink(parts[-1], dir_fd=dir_fd)
    finally:
        os.close(dir_fd)


def _self_cmd(user: str, *args: str) -> list[str]:
    return ['runuser', '-u', user, '--', sys.executable, '-I', os.path.abspath(__file__), *args]


def _parse_byte_count(text: str) -> int | None:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines or not lines[-1].isdigit():
        return None
    return int(lines[-1])


def _fail_migration(
    state: str,
    dst_user: str,
    dst_stage_rel: str,
    msg: str,
    *stderrs: str,
) -> None:
    for err in stderrs:
        if err.strip():
            sys.stderr.write(err if err.endswith('\n') else f'{err}\n')
    subprocess.run(_self_cmd(dst_user, 'unlink-rel', state, dst_stage_rel), check=False, capture_output=True)
    raise SystemExit(msg)


def _migrate_one_file(
    state: str,
    src: tuple[str, str],
    dst: tuple[str, str],
    rel: str,
    write_opts: list[str],
) -> None:
    src_user, src_sub = src
    dst_user, dst_sub = dst
    base_name = rel.rsplit('/', 1)[-1]
    stage_name = f'.{base_name}.mig.{os.getpid()}'
    dst_rel = f'{dst_sub}/{rel}'
    dst_stage_rel = f'{dst_rel.rsplit("/", 1)[0]}/{stage_name}'
    reader = subprocess.Popen(
        _self_cmd(src_user, 'read-rel', state, f'{src_sub}/{rel}', '--print-size'),
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=False,
    )
    writer = subprocess.Popen(
        _self_cmd(dst_user, 'write-rel', state, dst_rel, *write_opts, '--stage', stage_name),
        stdin=reader.stdout, stderr=subprocess.PIPE, text=False,
    )
    assert reader.stdout is not None
    reader.stdout.close()
    _, writer_err_b = writer.communicate()
    _, reader_err_b = reader.communicate()
    reader_err = reader_err_b.decode('utf-8', errors='replace')
    writer_err = writer_err_b.decode('utf-8', errors='replace')
    reader_size = _parse_byte_count(reader_err)
    writer_size = _parse_byte_count(writer_err)
    if reader.returncode != 0 or writer.returncode != 0 or reader_size is None or reader_size != writer_size:
        _fail_migration(state, dst_user, dst_stage_rel, f'flock_ops: failed migrating {rel}', reader_err, writer_err)
    commit = subprocess.run(
        _self_cmd(dst_user, 'commit-rel', state, dst_rel, stage_name),
        capture_output=True, text=True, check=False,
    )
    if commit.returncode != 0:
        _fail_migration(state, dst_user, dst_stage_rel, f'flock_ops: failed committing {rel}', commit.stderr or '')
    subprocess.run(_self_cmd(src_user, 'unlink-rel', state, f'{src_sub}/{rel}'), check=True)


def _cmd_migrate_files(args: list[str]) -> None:
    state, src_user, src_sub, dst_user, dst_sub, pattern = args[:6]
    nested = '--nested' in args[6:]
    dir_mode = '2770' if dst_user == 'flock-recording' else '700'
    file_mode = '660' if dst_user == 'flock-recording' else '600'
    list_args = ['list-rel', state, src_sub, pattern, '1' if nested else '0']
    if not nested:
        list_args.append('--missing-ok')
    listing = subprocess.run(_self_cmd(src_user, *list_args), capture_output=True, text=True, check=False)
    if listing.returncode != 0:
        sys.stderr.write(listing.stderr or '')
        raise SystemExit(f'flock_ops: failed listing {src_sub} as {src_user} (exit {listing.returncode})')
    write_opts = [dir_mode, file_mode, *(['--chmod-leaf'] if nested and dst_user == 'flock-recording' else [])]
    caps: set[str] = set()
    for rel in (listing.stdout or '').splitlines():
        if nested:
            caps.add(rel.split('/', 1)[0])
        _migrate_one_file(state, (src_user, src_sub), (dst_user, dst_sub), rel, write_opts)
    for cap in sorted(caps):
        subprocess.run(_self_cmd(src_user, 'rmdir-rel', state, f'{src_sub}/{cap}'), check=False)


def _run_openssl(extra: list[str], pw: bytes, stdin_fd: int, stdout_fd: int) -> None:
    r_fd, w_fd = os.pipe()
    os.set_inheritable(r_fd, True)
    try:
        os.write(w_fd, pw + b'\n')
        os.close(w_fd)
        w_fd = -1
        subprocess.run(
            ['openssl', 'enc', *extra, '-aes-256-cbc', '-pbkdf2', '-iter', '200000', '-pass', f'fd:{r_fd}'],
            stdin=stdin_fd, stdout=stdout_fd, pass_fds=(r_fd,), check=True,
        )
    finally:
        if w_fd >= 0:
            os.close(w_fd)
        os.close(r_fd)


@dataclass(frozen=True, slots=True)
class BackupKeys:
    master: bytes
    enc_key: bytes
    mac_key: bytes


@dataclass(frozen=True, slots=True)
class CryptoJob:
    mode: Literal['encrypt', 'decrypt']
    key_path: str
    src: str
    dst: str
    ctx: bytes
    allow_legacy: bool


def _encrypt_file(keys: BackupKeys, job: CryptoJob) -> None:
    tmp = f'{job.dst}.ct.{os.getpid()}'
    ct_fd = os.open(tmp, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    ok = False
    try:
        with open(job.src, 'rb') as fin:
            _run_openssl(['-salt'], keys.enc_key, fin.fileno(), ct_fd)
        os.lseek(ct_fd, 0, os.SEEK_SET)
        mac = hmac.new(keys.mac_key, b'FLOCKAE1' + job.ctx + b'\0', hashlib.sha256)
        while chunk := os.read(ct_fd, CHUNK):
            mac.update(chunk)
        os.lseek(ct_fd, 0, os.SEEK_SET)
        with os.fdopen(os.open(job.dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), 'wb') as fout:
            fout.write(b'FLOCKAE1' + mac.digest())
            while chunk := os.read(ct_fd, CHUNK):
                fout.write(chunk)
        ok = True
    finally:
        os.close(ct_fd)
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        if not ok:
            with contextlib.suppress(OSError):
                os.unlink(job.dst)


def _decrypt_file(keys: BackupKeys, job: CryptoJob) -> None:
    in_fd = os.open(job.src, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        if not stat.S_ISREG(os.fstat(in_fd).st_mode):
            raise SystemExit('flockctl: backup input must be a regular file')
        head = os.read(in_fd, 40)
        if head[:8] == b'FLOCKAE1' and len(head) == 40:
            mac = hmac.new(keys.mac_key, b'FLOCKAE1' + job.ctx + b'\0', hashlib.sha256)
            while chunk := os.read(in_fd, CHUNK):
                mac.update(chunk)
            if not hmac.compare_digest(mac.digest(), head[8:40]):
                raise SystemExit('flockctl: backup integrity verification failed')
            os.lseek(in_fd, 40, os.SEEK_SET)
            pw = keys.enc_key
        elif job.allow_legacy and head[:8] == b'Salted__':
            print('flockctl: WARNING restoring unauthenticated legacy backup archive', file=sys.stderr)
            os.lseek(in_fd, 0, os.SEEK_SET)
            pw = keys.master
        else:
            raise SystemExit('flockctl: unauthenticated or corrupted backup archive (use --allow-unauthenticated-legacy for pre-MAC backups)')
        out_fd = os.open(job.dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            _run_openssl(['-d'], pw, in_fd, out_fd)
        finally:
            os.close(out_fd)
    finally:
        os.close(in_fd)


def _cmd_crypto(job: CryptoJob) -> None:
    with open(job.key_path, 'rb') as f:
        master = f.read().strip()
    if len(master) < 16:
        raise SystemExit('flockctl: backup key too short')
    keys = BackupKeys(
        master=master,
        enc_key=hmac.new(master, b'flock-backup-enc-v1', hashlib.sha256).hexdigest().encode(),
        mac_key=hmac.new(master, b'flock-backup-mac-v1', hashlib.sha256).digest(),
    )
    if job.mode == 'encrypt':
        _encrypt_file(keys, job)
    else:
        _decrypt_file(keys, job)


def _is_private_ip(host: str) -> bool:
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return any(ip in net for net in PRIVATE_NETS)


def _cmd_check_node_url(url: str, path: str) -> None:
    try:
        parts = urlsplit(url)
        host, port = parts.hostname, parts.port
    except ValueError as exc:
        raise SystemExit(1) from exc
    private = parts.scheme == 'http' and bool(port) and bool(host) and _is_private_ip(host or '')
    clean = not any(ch in '@?#' or ch.isspace() for ch in url)
    if not (clean and host and port != 0 and parts.path == path and (private or parts.scheme == 'https')):
        raise SystemExit(1)


def _http_opener() -> OpenerDirector:
    opener = OpenerDirector()
    for handler in (HTTPHandler(), HTTPSHandler(), _NoRedirect(), HTTPErrorProcessor(), HTTPDefaultErrorHandler()):
        opener.add_handler(handler)
    return opener


def _cmd_call_control(args: list[str]) -> None:
    root, rel, url, body, timeout_s, fail_flag = args[:6]
    token = _read_rel_bytes(root, rel, max_bytes=4096).decode('utf-8').strip()
    if not re.fullmatch(r'[A-Za-z0-9._-]{16,512}', token):
        raise SystemExit(1)
    parsed = urlsplit(url)
    if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password:
        raise SystemExit(1)
    req = Request(
        url,
        data=body.encode(),
        headers={'Authorization': f'Bearer {token}', 'X-Flock-Protocol': '1', 'Content-Type': 'application/json'},
        method='POST',
    )
    try:
        with _http_opener().open(req, timeout=float(timeout_s)) as res:
            sys.stdout.buffer.write(res.read(1_048_576))
            raise SystemExit(0 if 200 <= res.status < 300 else 1)
    except HTTPError as err:
        sys.stdout.buffer.write(err.read(1_048_576))
        raise SystemExit(1 if fail_flag == '1' else 0) from None


def _cmd_turn_health(url: str) -> None:
    headers: dict[str, str] = {}
    token = os.environ.get('TURN_HEALTH_AUTH_TOKEN', '').strip()
    if not token and (tf := os.environ.get('TURN_HEALTH_AUTH_TOKEN_FILE', '').strip()):
        try:
            token = Path(tf).read_text(encoding='utf8').strip()
        except OSError as exc:
            raise SystemExit(1) from exc
    if token:
        headers['Authorization'] = 'Bearer ' + token
    with _http_opener().open(Request(url, headers=headers), timeout=5) as res:
        body = res.read(4096)
        raise SystemExit(0 if res.status == 200 and b'"ready"' in body else 1)


def _cmd_node_kwargs(node: str, flags: list[str]) -> None:
    kwargs: dict[str, str | int] = {'node': node}
    if len(flags) % 2 != 0:
        raise SystemExit(2)
    mapping = {'--signaling-url': 'signaling_url', '--recording-url': 'recording_url', '--max-workers': 'max_workers'}
    for flag, val in zip(flags[::2], flags[1::2], strict=True):
        key = mapping.get(flag)
        if not key:
            raise SystemExit(2)
        kwargs[key] = int(val) if key == 'max_workers' else val
    print(json.dumps(kwargs))


def _cmd_backup_manifest(sql_path: str, out_path: str, db_name: str, release: str) -> None:
    with open(sql_path, encoding='utf-8', errors='replace') as fin:
        head = fin.read(8192)
    match = re.search(r"MASTER_LOG_FILE='([^']+)',\s*MASTER_LOG_POS=(\d+)", head)
    manifest = {
        'created_at': datetime.datetime.now(datetime.UTC).isoformat(),
        'release': release,
        'db_name': db_name,
        'binlog_file': match.group(1) if match else '',
        'binlog_pos': int(match.group(2)) if match else 0,
    }
    Path(out_path).write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')


def _cmd_list_binlogs(state: str) -> None:
    dir_fd = _open_dir_chain(state, ['mariadb-binlog'])
    try:
        try:
            fd = os.open('mariadb-bin.index', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
        except FileNotFoundError:
            return
        with os.fdopen(fd, 'r', encoding='utf-8') as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                raise SystemExit('flockctl: mariadb-bin.index must be a regular file')
            lines = [line.strip() for line in f if line.strip()]
        base = os.path.realpath(os.path.join(state, 'mariadb-binlog'))
        for entry in lines[:-1]:
            name = os.path.basename(entry)
            if not re.fullmatch(r'mariadb-bin\.[0-9]+', name):
                raise SystemExit(f'flockctl: invalid binlog entry: {entry}')
            if os.path.dirname(entry) and os.path.realpath(os.path.dirname(entry)) != base:
                raise SystemExit(f'flockctl: binlog entry outside directory: {entry}')
            if not stat.S_ISREG(os.lstat(name, dir_fd=dir_fd).st_mode):
                raise SystemExit(f'flockctl: non-regular binlog entry: {name}')
            print(name)
    finally:
        os.close(dir_fd)


def _extract_member(tf: tarfile.TarFile, member: tarfile.TarInfo, dest: str, total: int) -> int:
    raw = member.name[2:] if member.name.startswith('./') else member.name
    if member.name.startswith('/') or '..' in member.name.split('/') or raw.startswith('/') or '..' in raw.split('/'):
        raise SystemExit(f'flockctl: disallowed archive path: {member.name}')
    if raw in ('', '.'):
        return total
    if member.isdir():
        if raw.rstrip('/') not in ALLOWED_RESTORE_DIRS:
            raise SystemExit(f'flockctl: disallowed archive directory: {member.name}')
        os.makedirs(os.path.join(dest, raw.rstrip('/')), mode=0o700, exist_ok=True)
        return total
    if not member.isfile() or not ALLOWED_RESTORE_FILES.fullmatch(raw):
        raise SystemExit(f'flockctl: disallowed archive member: {member.name}')
    total += member.size
    if total > MAX_ARCHIVE_BYTES:
        raise SystemExit('flockctl: backup archive exceeds size limit')
    out_path = os.path.join(dest, raw)
    os.makedirs(os.path.dirname(out_path), mode=0o700, exist_ok=True)
    src = tf.extractfile(member)
    if src is None:
        raise SystemExit(f'flockctl: unreadable archive member: {member.name}')
    fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with src, os.fdopen(fd, 'wb') as fout:
        while chunk := src.read(CHUNK):
            fout.write(chunk)
    return total


def _cmd_restore_extract(archive: str, dest: str) -> None:
    real_dest = os.path.realpath(dest)
    total = 0
    with tarfile.open(archive, 'r:gz') as tf:
        for member in tf.getmembers():
            total = _extract_member(tf, member, real_dest, total)


def _cmd_restore_binlogs(binlog_dir: str, start_file: str) -> None:
    names: list[tuple[int, str, str]] = []
    for entry in sorted(os.listdir(binlog_dir)):
        if not re.fullmatch(r'mariadb-bin\.[0-9]+\.gz\.enc', entry):
            continue
        base = entry[:-7]
        if base >= start_file:
            names.append((int(base.split('.')[1]), base, os.path.join(binlog_dir, entry)))
    names.sort()
    if not names:
        raise SystemExit(f'flockctl: no matching binlog archives found in {binlog_dir} starting at {start_file}')
    if names[0][0] != int(start_file.split('.')[1]):
        raise SystemExit(f'flockctl: missing starting binlog {start_file}')
    for prev, cur in itertools.pairwise(names):
        if cur[0] != prev[0] + 1:
            raise SystemExit(f'flockctl: binlog sequence gap between {prev[1]} and {cur[1]}')
    for _, base, path in names:
        print(f'{base}\t{path}')


def _cmd_restore_sql(db_name: str) -> None:
    pwd = os.environ['RESTORE_DB_PASS']
    if any(ord(ch) < 32 for ch in pwd):
        raise SystemExit('flockctl: invalid db_password')
    escaped = pwd.replace('\\', '\\\\').replace("'", "\\'")
    print(f'DROP DATABASE IF EXISTS `{db_name}`;')
    print(f'CREATE DATABASE `{db_name}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;')
    for host in ('localhost', '127.0.0.1'):
        print(f"CREATE USER IF NOT EXISTS '{db_name}'@'{host}' IDENTIFIED BY '{escaped}';")
        print(f"ALTER USER '{db_name}'@'{host}' IDENTIFIED BY '{escaped}';")
        print(f"GRANT ALL PRIVILEGES ON `{db_name}`.* TO '{db_name}'@'{host}';")
    print('FLUSH PRIVILEGES;')


def _cmd_clear_identities(state: str) -> None:
    c_fd = _open_dir_chain(state, ['credentials'])
    try:
        try:
            id_fd = os.open('.identity', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=c_fd)
        except FileNotFoundError:
            os.mkdir('.identity', 0o700, dir_fd=c_fd)
            return
        try:
            for name in os.listdir(id_fd):
                if stat.S_ISDIR(os.lstat(name, dir_fd=id_fd).st_mode):
                    shutil.rmtree(os.path.join(state, 'credentials', '.identity', name))
                else:
                    os.unlink(name, dir_fd=id_fd)
        finally:
            os.close(id_fd)
    finally:
        os.close(c_fd)


def _run_crypto_argv(argv: list[str]) -> None:
    mode: Literal['encrypt', 'decrypt'] = 'encrypt' if argv[0] == 'encrypt' else 'decrypt'
    _cmd_crypto(CryptoJob(mode, argv[1], argv[2], argv[3], argv[4].encode(), argv[5] == '1'))


def _run_write_rel_argv(argv: list[str]) -> None:
    stage_name = argv[argv.index('--stage') + 1] if '--stage' in argv[2:] else None
    spec = WriteSpec(
        dir_mode=int(argv[2], 8) if len(argv) > 2 and not argv[2].startswith('--') else 0o700,
        file_mode=int(argv[3], 8) if len(argv) > 3 and not argv[3].startswith('--') else 0o600,
        chmod_leaf='--chmod-leaf' in argv[2:],
        stage_name=stage_name,
    )
    _cmd_write_rel(argv[0], argv[1], spec)


COMMANDS: dict[str, Callable[[list[str]], None]] = {
    'read-rel': lambda a: _cmd_read_rel(a[0], a[1], print_size='--print-size' in a[2:]),
    'read-secret': lambda a: _cmd_read_rel(a[0], a[1], secret=True),
    'write-rel': _run_write_rel_argv,
    'commit-rel': lambda a: _cmd_commit_rel(a[0], a[1], a[2]),
    'list-rel': lambda a: _cmd_list_rel(a[0], a[1], a[2], a[3] == '1', missing_ok='--missing-ok' in a[4:]),
    'unlink-rel': lambda a: _cmd_unlink_rel(a[0], a[1], rmdir=False),
    'rmdir-rel': lambda a: _cmd_unlink_rel(a[0], a[1], rmdir=True),
    'migrate-files': _cmd_migrate_files,
    'crypto': _run_crypto_argv,
    'check-node-url': lambda a: _cmd_check_node_url(a[0], a[1]),
    'call-control': _cmd_call_control,
    'turn-health': lambda a: _cmd_turn_health(a[0]),
    'node-kwargs': lambda a: _cmd_node_kwargs(a[0], a[1:]),
    'backup-manifest': lambda a: _cmd_backup_manifest(a[0], a[1], a[2], a[3]),
    'list-binlogs': lambda a: _cmd_list_binlogs(a[0]),
    'restore-extract': lambda a: _cmd_restore_extract(a[0], a[1]),
    'restore-binlogs': lambda a: _cmd_restore_binlogs(a[0], a[1]),
    'restore-sql': lambda a: _cmd_restore_sql(a[0]),
    'clear-identities': lambda a: _cmd_clear_identities(a[0]),
}


def main(argv: list[str]) -> None:
    cmd = argv[0] if argv else ''
    handler = COMMANDS.get(cmd)
    if handler is None:
        raise SystemExit(f'flock_ops: unknown command {cmd!r}')
    handler(argv[1:])


if __name__ == '__main__':
    main(sys.argv[1:])
