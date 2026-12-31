# Balance pull request checks across the same seven runners

Pull request CI took a median 3m39s on seven standard 4-core runners. Browser shards and the Node integration job decided that time. We kept the runner count, every test and every assertion, and changed what each runner does.

- **Cached setup.** The control snapshot drops Python packages that Flock never imports and Chromium installs only the headless shell. Framework examples reuse their cached `node_modules`.
- **Go checks run beside lint and unit tests.** Python and Node integration share a runner, and Node integration starts from a clean copy of the control database. That leaves four runners for browser tests.
- **Shards use measured time.** `scripts/test-seconds.json` holds seconds per file. An unlisted file still runs, with an estimate of four seconds.
- **Specs that mostly wait get their own worker.** `browserWaiting` lists specs that use at most half a core. One extra worker runs only those.
- **CPU bursts are kept apart.** `browserPlacement` puts the group-call specs on separate shards, and only short waiting specs beside `seamless-renewal`.

## Why not more workers

Three or more general browser workers saturated the four cores. Timing tests then failed: group joins, speaker switches and first decode. Those failures measure the runner, so we keep two general workers and do not relax any budget.

## Consequences

The suites need more CPU than these runners can supply in one minute. The ten-person group call alone takes about 44 seconds on an idle runner, after about 30 seconds of setup. Going below one minute needs larger runners or cheaper tests.

A spec that is slow or CPU-heavy needs an entry in `scripts/test-seconds.json`. If the pruned snapshot lacks a package that Flock starts to import, the job fails with `ModuleNotFoundError`; remove the package from the list in `scripts/ci-control-setup.sh`.
