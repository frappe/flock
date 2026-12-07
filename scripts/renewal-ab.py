#!/usr/bin/env python3
"""Compare renewal on one browser at a time using the installed devbox stack."""
import argparse
from contextlib import ExitStack, contextmanager, nullcontext
from hashlib import file_digest
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import subprocess
import tempfile
from threading import Event, Thread
import time
from urllib.error import URLError
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
NODE_MODULES = ROOT / "node_modules"
WORKSPACE_SCOPES = {"@flock", "@finch", "@jetbridge"}
DATA = ROOT / ".dev/data"
ARTIFACTS = ROOT / ".dev/evidence/renewal-gap-artifacts"
KNOWN_INTERMITTENT = ROOT / "tests/known-intermittent.json"
STALL_RUNS = ROOT / ".dev/stall-source-runs"
GATEWAY_PORT, DEMO_PORT, RTC_PORT = 18780, 18781, 51180
WORKERS = 7
TESTS = {
    "scheduled": "scheduled renewal preserves",
    "control": "no-renewal control preserves",
    "reduction": "permission reduction stops",
    "fallback": "a stalled high camera layer falls back",
}


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def command(args, *, cwd=ROOT, env=None, log=None):
    return subprocess.run(args, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT)


def header(log, sha, args):
    log.write(f"HOST: {socket.gethostname()}\nSHA: {sha}\nCOMMAND: {shlex.join(args)}\n")
    log.flush()


def host_load(log, label):
    log.write(f"HOST_LOAD {label} {time.time_ns() // 1_000_000}\n")
    for name in ("loadavg", "pressure/cpu", "pressure/memory"):
        log.write(f"/proc/{name} {(Path('/proc') / name).read_text()}")
    log.write(f"DISK_FREE_BYTES {shutil.disk_usage(ROOT).free}\n")
    log.flush()
    if shutil.disk_usage(ROOT).free < 9 * 1024**3:
        raise RuntimeError("Less than 9 GiB disk free")


def prepare(path, sha, logdir, stack, *, observe_turn_log, revision_tests, worker, mediasoup):
    with (logdir / f"build-{sha[:12]}.log").open("x") as log:
        args = ["git", "worktree", "add", "--detach", "--no-checkout", str(path), sha]
        header(log, sha, args)
        code = 1
        try:
            command(args, log=log).check_returncode()
            stack.callback(remove_worktree, path)
            paths = ["packages", "examples/two-person", "scripts", "workers/recording"]
            if revision_tests:
                paths.append("tests/browser")
            command(["git", "sparse-checkout", "set", *paths], cwd=path, log=log).check_returncode()
            command(["git", "checkout", "--detach", sha], cwd=path, log=log).check_returncode()

            modules = path / "node_modules"
            modules.mkdir()
            for entry in NODE_MODULES.iterdir():
                if entry.name in WORKSPACE_SCOPES:
                    continue
                if entry.name == "mediasoup" and (worker or mediasoup):
                    install_worker(mediasoup or entry, modules / entry.name, worker)
                else:
                    (modules / entry.name).symlink_to(entry)
            for package in (path / "packages").iterdir():
                scope, name = json.loads((package / "package.json").read_text())["name"].split("/")
                (modules / scope).mkdir(exist_ok=True)
                (modules / scope / name).symlink_to(package)
            dev = path / ".dev"
            dev.mkdir()
            (dev / "data").mkdir()
            dev_files = ["turnserver.conf", "turn-health.json"]
            if worker or mediasoup:
                native = worker or mediasoup / "worker/out/Release/mediasoup-worker"
                with native.open("rb") as binary:
                    digest = file_digest(binary, "sha256").hexdigest()
                (dev / "native-worker.sha256").write_text(f"{digest}  mediasoup-worker\n")
                log.write(f"NATIVE_WORKER_SHA256 {digest}\n")
            else:
                dev_files.append("native-worker.sha256")
            if observe_turn_log:
                dev_files.append("turn.log")
            for name in dev_files:
                (dev / name).symlink_to(ROOT / ".dev" / name)
            for name in ("fleet-secret", "turn-secret", "backend-alpha.json"):
                (dev / "data" / name).symlink_to(DATA / name)

            for argv, cwd in [
                (["yarn", "build"], path),
                ([str(ROOT / "examples/two-person/node_modules/.bin/vite"), "build"],
                 path / "examples/two-person"),
            ]:
                log.write(f"COMMAND: {shlex.join(argv)}\n")
                log.flush()
                command(argv, cwd=cwd, log=log).check_returncode()
            code = 0
        finally:
            log.write(f"EXIT: {code}\n")


def install_worker(installed, destination, binary):
    (destination / "node").mkdir(parents=True)
    shutil.copytree(installed / "node/lib", destination / "node/lib")
    shutil.copyfile(installed / "package.json", destination / "package.json")
    release = destination / "worker/out/Release"
    release.mkdir(parents=True)
    (release / "mediasoup-worker").symlink_to(binary or installed / "worker/out/Release/mediasoup-worker")


def remove_scratch_dir(path):
    if not any(path.iterdir()):
        path.rmdir()


def remove_worktree(path):
    if (path / ".dev/retain-for-metering").exists():
        print(f"Retaining worktree with pending metering: {path}", flush=True)
        return
    command(["git", "worktree", "remove", "--force", str(path)]).check_returncode()


def wait_ready(url, process):
    for _ in range(100):
        if process.poll() is not None:
            break
        try:
            with urlopen(url, timeout=1) as response:
                if response.status == 200:
                    return
        except (URLError, TimeoutError):
            time.sleep(0.1)
    raise RuntimeError(f"Fixture did not start: {url}")


@contextmanager
def service(argv, cwd, env, log, url=None):
    with subprocess.Popen(argv, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT) as process:
        try:
            if url:
                wait_ready(url, process)
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=60)


def drain_metering(gateway, log):
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        with urlopen(gateway + "/health", timeout=3) as response:
            metering = json.load(response)["metering"]
        if metering.get("rejected"):
            break
        if metering["pending"] == 0 and not metering.get("deferred", 0):
            log.write("METERING_DRAIN pending=0 deferred=0\n")
            return True
        time.sleep(0.25)
    return False


@contextmanager
def scratch_gateway(tree, env, label, *, packet_file=None, gateway_cpu=None, spec_gateway=False):
    with ExitStack() as sockets:
        for port in (GATEWAY_PORT, DEMO_PORT):
            listener = sockets.enter_context(socket.socket())
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(("127.0.0.1", port))
        for port in range(RTC_PORT, RTC_PORT + WORKERS):
            sockets.enter_context(socket.socket(type=socket.SOCK_DGRAM)).bind(("127.0.0.1", port))
    fixture_env = dict(
        env, SERVER_PORT=str(GATEWAY_PORT), DEMO_PORT=str(DEMO_PORT),
        RTC_PORT=str(RTC_PORT), FLOCK_WORKERS=str(WORKERS),
        RTC_LISTEN_IP="127.0.0.1", RTC_ANNOUNCED_IP="127.0.0.1",
        CONTROL_URL="http://127.0.0.1:8020", FLOCK_DATA_DIR=str(tree / ".dev/data"),
        FLOCK_CREDENTIALS=str(DATA / "backend-alpha.json"),
        TURN_SECRET_FILE=str(DATA / "turn-secret"),
        TURN_URLS="turn:127.0.0.1:3478?transport=udp,turn:127.0.0.1:3478?transport=tcp,"
                  "turns:127.0.0.1:5349?transport=tcp",
    )
    fixture_env.pop("FLOCK_STALL_TRACE", None)
    gateway_args = ["node", "packages/server/dist/index.js"]
    if packet_file:
        fixture_env.update(NODE_ENV="development", FLOCK_STALL_TRACE=str(packet_file))
    if gateway_cpu is not None:
        gateway_args = ["taskset", "-c", str(gateway_cpu), *gateway_args]
    fixture_env.pop("FLOCK_PROCESSING_POOL", None)
    fixture_env.pop("MEDIASOUP_WORKER_BIN", None)
    gateway = f"http://127.0.0.1:{GATEWAY_PORT}"
    demo = f"http://127.0.0.1:{DEMO_PORT}"
    with (tree / ".dev" / f"{label}.log").open("x") as log:
        if spec_gateway:
            spec_env = dict(fixture_env, SEAMLESS_DEMO=demo, SEAMLESS_TEST_RTC_PORT=str(RTC_PORT))
            spec_env.pop("SEAMLESS_GATEWAY", None)
            spec_env.pop("FLOCK_STALL_TRACE", None)
            if packet_file:
                spec_env["SEAMLESS_PACKET_OUTPUT"] = str(packet_file)
            with service(["node", "backend.mjs"], tree / "examples/two-person", fixture_env, log, demo+"/config"):
                yield spec_env, None
            return

        drained = False
        try:
            with service(gateway_args, tree, fixture_env, log, gateway+"/health") as process:
                try:
                    with service(["node", "backend.mjs"], tree / "examples/two-person", fixture_env, log, demo+"/config"):
                        yield dict(env, SEAMLESS_GATEWAY=gateway, SEAMLESS_DEMO=demo), process.pid
                finally:
                    drained = drain_metering(gateway, log)
                    if not drained:
                        raise RuntimeError("Scratch metering did not drain")
        finally:
            if not drained:
                (tree / ".dev/retain-for-metering").touch()


@contextmanager
def host_heartbeat(log):
    stop = Event()
    pauses = []

    def sample():
        previous = time.time_ns()
        while not stop.wait(0.020):
            at = time.time_ns()
            if at - previous > 75_000_000:
                pauses.append((previous, at))
            previous = at

    thread = Thread(target=sample)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join()
        for start, end in pauses:
            log.write(f"HOST_HEARTBEAT_GAP {start / 1e6:.3f} {end / 1e6:.3f}\n")


@contextmanager
def stall_load(log, gateway_pid):
    """Sample Linux counters independently of the gateway's event loop."""
    stop = Event()
    ticks_per_second = os.sysconf("SC_CLK_TCK")

    def sample():
        start = time.monotonic_ns()
        for index in range(2_000):
            if stop.wait(max(0, (start + index * 100_000_000 - time.monotonic_ns()) / 1e9)):
                break
            at = time.monotonic_ns() / 1e6
            pressure = int(Path("/proc/pressure/cpu").read_text().splitlines()[0].split("total=")[1])
            workers = []
            try:
                children = Path(f"/proc/{gateway_pid}/task/{gateway_pid}/children").read_text().split()
                for pid in children:
                    proc = Path("/proc") / pid
                    if not (proc / "comm").read_text().startswith("mediasoup-work"):
                        continue
                    ticks = (proc / "stat").read_text().rsplit(") ", 1)[1].split()
                    runtime, queued, _ = map(int, (proc / "schedstat").read_text().split())
                    cpu_ms = (int(ticks[11]) + int(ticks[12])) * 1000 / ticks_per_second
                    workers.append([int(pid), cpu_ms, runtime, queued])
            except FileNotFoundError:
                pass
            log.write(json.dumps([at, pressure, workers], separators=(",", ":")) + "\n")

    thread = Thread(target=sample)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join()


def run(sha, case, label, env, logdir, *, test_root=ROOT, gateway_pid=None, browser_cpus=None):
    args = ["node_modules/.bin/playwright", "test", "-c", "scripts/renewal-ab.config.ts",
            "-g", TESTS[case], "--output", str(Path(env["TMPDIR"]) / "test-results")]
    if browser_cpus:
        args = ["taskset", "-c", browser_cpus, *args]
    public_env = [f"{name}={env[name]}" for name in (
        "PLAYWRIGHT_HOST_PLATFORM_OVERRIDE", "FAULT_BROWSER", "SEAMLESS_GATEWAY",
        "SEAMLESS_DEMO", "SEAMLESS_ICE", "SEAMLESS_TRACE", "SEAMLESS_GAP_INTERVALS",
        "SEAMLESS_CONTROL_MS", "SEAMLESS_PACKET_OUTPUT", "SEAMLESS_TEST_RTC_PORT", "TMPDIR",
    ) if name in env]
    with (logdir / f"{label}.log").open("x") as log:
        header(log, sha, ["env", *public_env, *args])
        log.write(f"START_MS {time.time_ns() // 1_000_000}\n")
        host_load(log, "before")
        code = 1
        try:
            heartbeat = host_heartbeat(log) if env.get("SEAMLESS_TRACE") == "1" else nullcontext()
            with ExitStack() as stack:
                stack.enter_context(heartbeat)
                if gateway_pid:
                    load = stack.enter_context((logdir / f"{label}.load.jsonl").open("x"))
                    stack.enter_context(stall_load(load, gateway_pid))
                code = command(args, cwd=test_root, env=env, log=log).returncode
        finally:
            log.write(f"EXIT: {code}\n")
            host_load(log, "after")
    print(f"{label} {sha[:12]} exit {code}", flush=True)
    return code


def observation_duration(path):
    times = {}
    for line in path.read_text().splitlines():
        if line.startswith(("SEAMLESS_WAIT_MS ", "SEAMLESS_OBSERVED_MS ")):
            phase, elapsed = line.split()
            times[phase] = round(float(elapsed))
    duration = times.get("SEAMLESS_OBSERVED_MS", times.get("SEAMLESS_WAIT_MS"))
    if duration is None:
        raise RuntimeError(f"No observation duration in {path.name}")
    return duration


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("a", nargs="?")
    parser.add_argument("b", nargs="?")
    parser.add_argument("--runs", type=int, default=20)
    parser.add_argument("--browser", choices=["chromium", "firefox"], default="chromium")
    parser.add_argument("--case", choices=[case for case in TESTS if case != "control"], action="append")
    parser.add_argument("--mode", choices=["fair", "historical"], default="fair",
                        help="historical runs A on the existing live stack, then B on scratch")
    parser.add_argument("--worker-a", type=Path)
    parser.add_argument("--worker-b", type=Path)
    parser.add_argument("--mediasoup-a", type=Path,
                        help="use this baseline's installed mediasoup package, including its Worker and bindings")
    parser.add_argument("--with-controls", action="store_true",
                        help="match each renewal sample with a duration-matched no-renewal run on the same revision")
    parser.add_argument("--artifacts", type=Path,
                        help="write evidence logs under this directory")
    parser.add_argument("--revision-tests", action="store_true",
                        help="use each revision's observer and test config when qualifying a test fix")
    parser.add_argument("--paired-control", action="store_true",
                        help="run scheduled then no-renewal on one build, matching each observation duration")
    parser.add_argument("--stall-trace", action="store_true",
                        help="record native RTP and 100 ms load samples in the paired control runs")
    parser.add_argument("--spec-gateway", action="store_true",
                        help="let the continuity spec own the scratch gateway and assert its native trace")
    parser.add_argument("--split-cpus", action="store_true",
                        help="reserve the last allowed CPU for the scratch gateway and its workers")
    parser.add_argument("--label")
    parser.add_argument("--list-known-intermittent", action="store_true",
                        help="list the merge gate's known intermittent cases without running any tests")
    args = parser.parse_args()
    known_intermittent = json.loads(KNOWN_INTERMITTENT.read_text())
    if args.list_known_intermittent:
        for entry in known_intermittent:
            print(f"{entry['browser']}\t{entry['file']}\t{entry['case']}")
        return
    if args.a is None or args.b is None or args.label is None:
        parser.error("a, b and --label are required for a comparison")
    if args.runs < 1 or not args.label.replace("-", "").isalnum():
        parser.error("Use positive repeats and an alphanumeric or hyphenated label")
    revisions = [git("rev-parse", "--verify", rev+"^{commit}") for rev in (args.a, args.b)]
    if args.mode == "historical":
        if args.revision_tests:
            parser.error("--revision-tests requires the fair mode")
        app_diff = command(["git", "diff", "--quiet", revisions[0], "--",
                            "packages", "apps", "examples/two-person", "workers"])
        if app_diff.returncode:
            parser.error("Historical A must match the application source deployed to the live stack")
    workers = [path.resolve(strict=True) if path else None for path in (args.worker_a, args.worker_b)]
    if revisions[0] == revisions[1] and workers[0] != workers[1]:
        parser.error("Distinct native binaries require distinct revision labels")
    cases = args.case or ["scheduled", "reduction"]
    baseline = args.mediasoup_a.resolve(strict=True) if args.mediasoup_a else None
    if baseline and (args.mode != "fair" or revisions[0] == revisions[1]):
        parser.error("--mediasoup-a requires two different revisions in fair mode")
    if args.with_controls and (args.paired_control or args.mode != "fair" or "fallback" in cases):
        parser.error("--with-controls requires scheduled or reduction cases in fair mode")
    if args.paired_control and (args.mode != "fair" or revisions[0] != revisions[1] or
                                (args.case and any(case not in ("scheduled", "reduction") for case in args.case))):
        parser.error("--paired-control requires one revision in fair mode and scheduled or reduction cases")
    if args.spec_gateway and (not args.revision_tests or args.mode != "fair" or args.split_cpus or
                              ("fallback" in cases and not args.paired_control)):
        parser.error("--spec-gateway requires fair revision tests with the continuity spec")
    if args.split_cpus and not args.paired_control:
        parser.error("--split-cpus requires --paired-control")
    if args.stall_trace and not (args.paired_control or (args.with_controls and args.spec_gateway)):
        parser.error("--stall-trace requires paired controls and a trace-capable gateway")
    cpus = sorted(os.sched_getaffinity(0)) if args.split_cpus else []
    if args.split_cpus and len(cpus) < 2:
        parser.error("--split-cpus requires two or more allowed CPUs")
    gateway_cpu = cpus[-1] if cpus else None
    browser_cpus = ",".join(map(str, cpus[:-1])) if cpus else None
    logdir = (args.artifacts.resolve() if args.artifacts else STALL_RUNS if args.paired_control else ARTIFACTS) / args.label
    logdir.mkdir(parents=True)
    relevant_flakes = [entry for entry in known_intermittent
                       if entry["browser"] == args.browser
                       and entry["file"] in {"seamless-renewal.spec.ts", "simulcast-fallback.spec.ts"}]
    (logdir / "known-intermittent.json").write_text(json.dumps(relevant_flakes, indent=2) + "\n")
    with ExitStack() as stack:
        tmp = stack.enter_context(tempfile.TemporaryDirectory(prefix="flock-renewal-", dir="/dev/shm"))
        env = dict(os.environ, TMPDIR=tmp, FAULT_BROWSER=args.browser,
                   PLAYWRIGHT_HOST_PLATFORM_OVERRIDE="ubuntu24.04-x64")
        for name in ("SEAMLESS_GATEWAY", "SEAMLESS_DEMO", "SEAMLESS_CONSUMER_DIR", "SEAMLESS_CONTROL_MS",
                     "SEAMLESS_GAP_INTERVALS", "SEAMLESS_PACKET_OUTPUT", "SEAMLESS_TEST_RTC_PORT", "SEAMLESS_TEST_STALL"):
            env.pop(name, None)
        if args.browser == "firefox":
            lib = ROOT / ".dev/browser-deps/pulse-deps/root/usr/lib"
            pulse_modules = lib / "pulse-17.0+dfsg1/modules"
            env["LD_LIBRARY_PATH"] = ":".join(map(str, [
                lib / "x86_64-linux-gnu", lib / "x86_64-linux-gnu/pulseaudio", pulse_modules,
                ROOT / ".dev/browser-deps/firefox-deps/root/usr/lib/x86_64-linux-gnu",
                env.get("LD_LIBRARY_PATH", ""),
            ])).rstrip(":")
            sock = Path(tmp) / "pulse.sock"
            env["PULSE_SERVER"] = f"unix:{sock}"
            pulse_log = stack.enter_context((Path(tmp) / "pulse.log").open("w"))
            stack.enter_context(service(
                [str(lib / "../bin/pulseaudio"), "--daemonize=no", "--exit-idle-time=-1",
                 "--use-pid-file=no", f"--dl-search-path={pulse_modules}", "-n",
                 f"--load=module-native-protocol-unix socket={sock} auth-anonymous=1",
                 "--load=module-null-sink sink_name=flock_renewal"], ROOT, env, pulse_log,
            ))
            for _ in range(100):
                if sock.is_socket():
                    break
                time.sleep(0.1)
            if not sock.is_socket():
                raise RuntimeError("Firefox audio sink did not start")

        trees = {}
        native_for = dict(zip(revisions, workers, strict=True))
        for sha in dict.fromkeys(revisions if args.mode == "fair" else revisions[1:]):
            scratch = Path(tempfile.mkdtemp(prefix="renewal-ab-", dir=ROOT / ".dev"))
            stack.callback(remove_scratch_dir, scratch)
            trees[sha] = scratch / "checkout"
            prepare(trees[sha], sha, logdir, stack,
                    observe_turn_log=args.mode == "fair", revision_tests=args.revision_tests,
                    worker=native_for[sha], mediasoup=baseline if sha == revisions[0] else None)

        if args.mode == "historical":
            for i in range(1, args.runs + 1):
                for case in cases:
                    run(revisions[0], case, f"{i:02d}-{case}-A", env, logdir)
            with scratch_gateway(trees[revisions[1]], env, "historical-B") as (fixture_env, _):
                for i in range(1, args.runs + 1):
                    for case in cases:
                        run(revisions[1], case, f"{i:02d}-{case}-B", fixture_env, logdir)
        elif args.paired_control:
            sha = revisions[0]
            test_root = trees[sha] if args.revision_tests else ROOT
            for scenario in args.case or ["scheduled"]:
                for i in range(1, args.runs + 1):
                    duration = None
                    for case in (scenario, "control"):
                        label = f"{i:02d}-{case}" if not args.case else f"{i:02d}-{scenario}-{case}"
                        packet_file = logdir / f"{label}.rtp.csv.gz" if args.stall_trace else None
                        with scratch_gateway(trees[sha], env, label, packet_file=packet_file,
                                             gateway_cpu=gateway_cpu, spec_gateway=args.spec_gateway) as (fixture_env, pid):
                            fixture_env["SEAMLESS_GAP_INTERVALS"] = "1"
                            if duration is not None:
                                fixture_env["SEAMLESS_CONTROL_MS"] = str(duration)
                            run(sha, case, label, fixture_env, logdir, test_root=test_root,
                                gateway_pid=pid if args.stall_trace else None, browser_cpus=browser_cpus)
                        if packet_file and not packet_file.is_file():
                            raise RuntimeError(f"Missing RTP capture for {label}")
                        if case == scenario:
                            duration = observation_duration(logdir / f"{label}.log")
        else:
            for case in cases:
                for i in range(1, args.runs + 1):
                    for side, sha in zip("AB", revisions, strict=True):
                        label = f"{i:02d}-{case}-{side}"
                        test_root = trees[sha] if args.revision_tests else ROOT
                        duration = None
                        samples = [(case, label)]
                        if args.with_controls:
                            samples.append(("control", f"{i:02d}-{case}-control-{side}"))
                        for sample, name in samples:
                            packet_file = logdir / f"{name}.rtp.csv.gz" if args.stall_trace else None
                            with scratch_gateway(trees[sha], env, name, spec_gateway=args.spec_gateway,
                                                 packet_file=packet_file) as (fixture_env, _):
                                if duration is not None:
                                    fixture_env["SEAMLESS_CONTROL_MS"] = str(duration)
                                run(sha, sample, name, fixture_env, logdir, test_root=test_root)
                            if args.with_controls and sample != "control":
                                try:
                                    duration = observation_duration(logdir / f"{name}.log")
                                except RuntimeError as error:
                                    print(error, flush=True)
                                    break


if __name__ == "__main__":
    main()
