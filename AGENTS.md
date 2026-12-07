# Flock

Realtime media platform service for FCV2 (Atlas, Central): mediasoup SFU, coturn TURN, a Frappe control app on MariaDB, and browser SDKs. See `README.md` for running it.

## Boundaries

- Never modify `~/projects/exp/fc-bench`, `~/projects/exp/runway`, `~/projects/exp/central-runway`, `~/projects/suite`, or the running local Atlas/Central baseline (ports 3308, 8002, 8003, 11002, 13002). Read them for reference only.
- No sudo, no Docker. Everything runs as native processes from this repo; state lives in gitignored `.dev/`.
- Stay inside the module ownership map in `docs/adr/0003-control-app-foundation.md`. Shared schema changes are additive only.
- Never commit secrets, certificates, credentials or build output.
- Ordinary code comments are prohibited (enforced by `yarn lint` / `yarn check:comments`); keep rationale in `docs/adr/` or `docs/specs/`.

## Commands

- `./scripts/install.sh`, then `./scripts/dev.sh start|stop|status` (`--public` adds a temporary tunnel; don't leave it running). When `pre-commit` is installed locally, `install.sh` also registers `pre-commit install --allow-missing-config` (`.pre-commit-config.yaml`: `pre-commit-hooks`, `oxlint --type-aware`, `ruff`, `comment-policy`, `type-policy`, `adr-0003-boundaries`, `shellcheck`, `knip`, and `typecheck`).
- `./scripts/control-bench.sh init|start|stop|status|migrate|test`: control app bench and Python tests.
- `yarn lint` (type-aware `oxlint` with anti-slop rules, `ruff`, comment policy, type policy, ADR 0003 boundaries, and `shellcheck` when installed), `yarn typecheck`, `yarn knip`, `yarn build`, `yarn test` (Node; needs the control service running), `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 yarn test:browser`.

Run the relevant tests before claiming work is done, and report actual results.

## Git

Work on a branch and commit in logical steps, with Conventional Commits subjects. Delete branches once merged. Push only when asked.

Never add AI co-authorship or attribution to commits, PRs or code: no `Co-Authored-By: Claude …` (or other AI) trailer and no "Generated with" lines.

## Agent skills

### Issue tracker

Issues are local, untracked markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` plus decision records in `docs/adr/`. See `docs/agents/domain.md`.
