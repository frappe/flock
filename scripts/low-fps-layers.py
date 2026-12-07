#!/usr/bin/env python3
"""Run matched native-worker measurements with the renewal scratch fixture."""
import argparse
from contextlib import ExitStack, contextmanager
from hashlib import file_digest
import importlib.util
import json
import os
from pathlib import Path
import shutil
import tempfile
import time

spec = importlib.util.spec_from_file_location("renewal_ab", Path(__file__).with_name("renewal-ab.py"))
ab = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ab)


def disk_check():
    ab.command(["df", "-h", "/"]).check_returncode()
    if shutil.disk_usage("/").free < 9 * 1024**3:
        raise SystemExit("Less than 9 GiB free on /")


@contextmanager
def select_worker(tree, package, env):
    installed = tree / "node_modules/mediasoup"
    pin_path = tree / "scripts/mediasoup-release.json"
    pin_text = pin_path.read_text()
    pin = json.loads(pin_text)
    if package is None:
        yield env, pin.get("commit", pin["version"]), pin["worker"]["sha256"]
        return
    commit = (package / "commit").read_text().strip()
    binary = package / "worker/out/Release/mediasoup-worker"
    with binary.open("rb") as stream:
        digest = file_digest(stream, "sha256").hexdigest()
    release = installed.readlink()
    installed.unlink()
    manifest = tree / ".dev/mediasoup-local-build"
    try:
        ab.install_worker(package, installed, binary)
        if "commit" in pin:
            pin["commit"] = commit
            manifest.write_text(f"{commit} {digest}\n")
            env = dict(env, FLOCK_MEDIASOUP_LOCAL_BUILD="1")
        else:
            pin["worker"]["sha256"] = digest
        pin_path.write_text(json.dumps(pin))
        yield env, commit, digest
    finally:
        pin_path.write_text(pin_text)
        manifest.unlink(missing_ok=True)
        if installed.exists():
            shutil.rmtree(installed)
        installed.symlink_to(release)


def firefox_audio(tmp, env, stack):
    lib = ab.ROOT / ".dev/browser-deps/pulse-deps/root/usr/lib"
    pulse_modules = lib / "pulse-17.0+dfsg1/modules"
    env["LD_LIBRARY_PATH"] = ":".join(map(str, [
        lib / "x86_64-linux-gnu", lib / "x86_64-linux-gnu/pulseaudio", pulse_modules,
        ab.ROOT / ".dev/browser-deps/firefox-deps/root/usr/lib/x86_64-linux-gnu",
        env.get("LD_LIBRARY_PATH", ""),
    ])).rstrip(":")
    sock = tmp / "pulse.sock"
    env["PULSE_SERVER"] = f"unix:{sock}"
    log = stack.enter_context((tmp / "pulse.log").open("w"))
    stack.enter_context(ab.service([
        str(lib / "../bin/pulseaudio"), "--daemonize=no", "--exit-idle-time=-1",
        "--use-pid-file=no", f"--dl-search-path={pulse_modules}", "-n",
        f"--load=module-native-protocol-unix socket={sock} auth-anonymous=1",
        "--load=module-null-sink sink_name=flock_low_fps",
    ], ab.ROOT, env, log))
    for _ in range(100):
        if sock.is_socket():
            return
        time.sleep(0.1)
    raise RuntimeError("Firefox audio sink did not start")


def run_sample(args, label, rate, arm, tree, base_env, tmp, sha):
    case = args.case
    target = "steady camera layer timing" if case == "steady" else ab.TESTS[case]
    config = "low-fps-layers.config.ts" if case == "steady" else "renewal-ab.config.ts"
    argv = [str(ab.NODE_MODULES / ".bin/playwright"), "test", "-c", str(
        ab.ROOT / "scripts" / config), "-g", target, "--output",
        str(tmp / "test-results")]
    package = args.workers / arm if arm != "A" else None
    capture = args.logs / f"{label}.rtp.csv.gz" if case == "scheduled" else None
    with (args.logs / f"{label}.log").open("x") as log:
        ab.header(log, sha, ["env", f"FAULT_BROWSER={args.browser}", f"TMPDIR={tmp}",
                            f"LAYER_FPS={rate}", f"LAYER_DURATION_MS={args.duration_ms}",
                            f"SEAMLESS_TRACE={int(bool(capture))}",
                            "PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64",
                            f"SEAMLESS_GATEWAY=http://127.0.0.1:{ab.GATEWAY_PORT}",
                            f"SEAMLESS_DEMO=http://127.0.0.1:{ab.DEMO_PORT}", *argv])
        ab.host_load(log, "before")
        code = 1
        try:
            with select_worker(tree, package, base_env) as (env, native_sha, digest):
                log.write(f"NATIVE_COMMIT {native_sha}\nNATIVE_WORKER_SHA256 {digest}\n")
                if case == "steady":
                    preload = ab.ROOT / "scripts/low-fps-feedback.cjs"
                    env = dict(env, NODE_OPTIONS=f"{env.get('NODE_OPTIONS', '')} --require={preload}".strip())
                with ab.scratch_gateway(tree, env, label, packet_file=capture) as (browser_env, pid):
                    browser_env = {**browser_env, "LAYER_FPS": str(rate),
                                   "LAYER_DURATION_MS": str(args.duration_ms)}
                    browser_env.pop("NODE_OPTIONS", None)
                    with ExitStack() as stack:
                        if capture:
                            browser_env["SEAMLESS_TRACE"] = "1"
                            load = stack.enter_context((args.logs / f"{label}.load.jsonl").open("x"))
                            stack.enter_context(ab.stall_load(load, pid))
                        log.write(f"START_MS {time.time_ns() // 1_000_000}\n")
                        ab.host_load(log, "browser-launch")
                        code = ab.command(argv, env=browser_env, log=log).returncode
                with (tree / ".dev" / f"{label}.log").open() as service_log:
                    for line in service_log:
                        if line.startswith(("LAYER_FEEDBACK ", "LAYER_FEEDBACK_READY ",
                                            "LAYER_FEEDBACK_ERROR ", "METERING_DRAIN ")):
                            log.write(line)
                if capture and not capture.is_file():
                    raise RuntimeError("Missing native RTP trace")
        finally:
            log.write(f"EXIT: {code}\n")
            ab.host_load(log, "after")
    print(f"{label} exit {code}", flush=True)
    return code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", choices=("chromium", "firefox"), default="chromium")
    parser.add_argument("--case", choices=("steady", "fallback", "scheduled"), required=True)
    parser.add_argument("--rates", nargs="+", type=float)
    parser.add_argument("--runs", type=int)
    parser.add_argument("--arms", default="ABC")
    parser.add_argument("--duration-ms", type=int, default=120000)
    parser.add_argument("--logs", type=Path, required=True)
    parser.add_argument("--workers", type=Path, required=True, help="parent of local B and C packages")
    args = parser.parse_args()
    if args.case == "scheduled":
        args.arms = "A"
    if not args.arms or any(arm not in "ABC" for arm in args.arms) or len(set(args.arms)) != len(args.arms):
        parser.error("Use a nonempty subset of ABC")
    defaults = {"steady": (5, 3), "fallback": (10, 5), "scheduled": (10, 10)}
    runs = args.runs if args.runs is not None else defaults[args.case][args.browser == "firefox"]
    if runs < 1 or args.duration_ms < 1:
        parser.error("Runs and duration must be positive")
    rates = args.rates or ([30, 7.5] if args.browser == "firefox" else [30, 10, 7.5, 5])
    if args.case != "steady":
        rates = [30]
    args.logs = args.logs.resolve()
    args.workers = args.workers.resolve()
    args.logs.mkdir(parents=True)
    disk_check()
    sha = ab.git("rev-parse", "HEAD")
    with ExitStack() as stack:
        tmp = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="flock-low-fps-browser-", dir="/dev/shm")))
        env = dict(os.environ, TMPDIR=str(tmp), FAULT_BROWSER=args.browser,
                   PLAYWRIGHT_HOST_PLATFORM_OVERRIDE="ubuntu24.04-x64")
        for name in list(env):
            if name.startswith("SEAMLESS_") or name == "FLOCK_MEDIASOUP_LOCAL_BUILD":
                env.pop(name)
        if args.browser == "firefox":
            firefox_audio(tmp, env, stack)
        scratch = Path(tempfile.mkdtemp(prefix="flock-low-fps-gateway-", dir="/dev/shm"))
        stack.callback(ab.remove_scratch_dir, scratch)
        tree = scratch / "checkout"
        disk_check()
        ab.prepare(tree, sha, args.logs, stack, observe_turn_log=False, revision_tests=False,
                   worker=None, mediasoup=None)
        for rate in rates:
            disk_check()
            for repeat in range(runs):
                n = repeat % len(args.arms)
                for arm in args.arms[n:] + args.arms[:n]:
                    label = f"{args.browser}-{args.case}-{rate:g}-{repeat + 1:02d}-{arm}"
                    run_sample(args, label, rate, arm, tree, env, tmp, sha)


if __name__ == "__main__":
    main()
