# Balance pull request checks across the same seven runners

Pull request CI took a median 3m39s on seven standard 4-core runners. Browser shards and the Node integration job decided that time. We kept the runner count, every test and every assertion, and changed what each runner does.

- **Cached setup.** The control snapshot drops Python packages that Flock never imports and Chromium installs only the headless shell. Framework examples reuse their cached `node_modules`.
- **Go checks run beside lint and unit tests.** Python and Node integration share a runner, and Node integration starts from a clean copy of the control database. That leaves four runners for browser tests.
- **Shards use measured time.** `scripts/test-seconds.json` holds seconds per file. An unlisted file still runs, with an estimate of four seconds.
- **CPU bursts are kept apart.** `browserPlacement` puts the group-call specs on separate shards, and keeps the Worker crash and first-decode tests away from them. `seamless-renewal` has a 300 ms gap budget, so it runs last on its shard with no later spec beside it. With `video-demand` beside it, 2 of 13 runs failed.
- **Media ports are reserved.** Database connections could take a port in 50000–50600 before the gateway started. The kernel no longer assigns those ports automatically.
- **Node setup runs alone, first.** The runner rewrites its event file at the start of each step, and `setup-node` crashes if it reads the file at that moment (actions/runner issue 4675). The other parallel setup steps do not read it.
- **`receive-stats` holds the answer for 600 ms instead of 100 ms.** Silent Opus audio with DTX can go about 400 ms between packets, so two samples 200 ms apart sometimes showed no new bytes. The assertions are unchanged.
- **The group call checks all receivers' pixels at once.** Each receiver still gets ten samples over 2.5 seconds with the same limits. Checking them one after another took 28 of the ten-person test's 44 seconds. Firefox keeps the earlier batches.

## Why not more workers

Four to eight browser workers saturated the four cores. A third worker failed too, even when it ran only specs that mostly wait: it saved about 15 seconds and most runs failed. The failures were timing tests: group joins, speaker switches, renewal gaps and first decode. They measure the runner, so we keep two workers and do not relax any budget.

## Consequences

The suites need more CPU than these runners can supply in one minute. The browser tests add up to about 13 minutes of test time across eight workers, after about 30 seconds of setup. Going below one minute needs larger runners or cheaper tests.

A spec that is slow or CPU-heavy needs an entry in `scripts/test-seconds.json`. If the pruned snapshot lacks a package that Flock starts to import, the job fails with `ModuleNotFoundError`; remove the package from the list in `scripts/ci-control-setup.sh`.
