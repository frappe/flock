# React meeting (installed tarballs)

From the repository root, run `yarn build && node scripts/framework-examples.mjs`.
Start the local stack with `./scripts/dev.sh start`, then
`cd examples/react-meeting && npm start`. Open http://127.0.0.1:7892.
Use the same Room in the Vue example at port 7893, distinct Subjects, and click
Join, Unmute and Start video. No device capture occurs before those actions.

This example is outside Yarn workspaces. `npm ci && npm run build` installs the
packed packages using its own lockfile (generate tarballs first). Only the backend
reads the ignored local credential; never deploy that synthetic identity flow as
production authentication.

To run a built copy elsewhere, keep `backend.mjs` with `dist/` and set
`FLOCK_CREDENTIALS` to the local credential file.
