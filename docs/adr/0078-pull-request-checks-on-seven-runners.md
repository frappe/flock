# Balance pull request checks across the same seven runners

Pull request CI runs on seven standard 4-core runners, and the browser tests decide how long it takes. We balance the work by measured time instead of adding runners. Some of the choices look arbitrary, so the reasons are here.

- **Two browser workers per runner.** Three or more saturate the four cores and make timing tests fail, even when the extra worker runs only specs that mostly wait.
- **`seamless-renewal` runs last on its shard.** It has a 300 ms gap budget. With `video-demand` beside it, 2 of 13 runs failed. `browserPlacement` in `scripts/test-seconds.json` keeps later specs and other CPU-heavy specs away from it.
- **Node setup runs alone, first.** The runner rewrites its event file at the start of each step, and `setup-node` crashes if it reads the file at that moment (actions/runner issue 4675).
- **Ports 50000–50600 are reserved.** Otherwise a database connection can take a media port before the gateway starts.

## Consequences

Give a slow or CPU-heavy spec an entry in `scripts/test-seconds.json`. An unlisted file still runs, with an estimate of four seconds. After moving specs between shards, run CI several times: new neighbours can make timing tests fail.

The control snapshot drops Python packages that Flock does not import. If a job fails with `ModuleNotFoundError`, remove that package from the list in `scripts/ci-control-setup.sh`.
