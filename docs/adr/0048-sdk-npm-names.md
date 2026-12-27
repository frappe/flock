# Publish the Finch SDK under the @frappe npm scope

The Finch packages were named `@finch/core`, `@finch/react`, `@finch/vue`, `@finch/react-ui` and `@finch/vue-ui`. The `@finch` scope on npm belongs to someone else (`@finch/core` is already published there), so those names can never be published. Publish them under Frappe's existing scope instead, keeping Finch as the brand:

| Before | npm name |
| --- | --- |
| `@finch/core` | `@frappe/finch` |
| `@finch/react`, `@finch/react-ui` | `@frappe/finch-react` (with `./ui` and `./style.css` subpath exports) |
| `@finch/vue`, `@finch/vue-ui` | `@frappe/finch-vue` (with `./ui` and `./style.css` subpath exports) |

The core package takes the bare brand name because it is what every app installs; the bindings and UI packages add a suffix. A separate `@frappe-finch` scope was rejected: it needs a new npm organisation, and Frappe apps already install `frappe-ui` and `@frappe/*` from the same owners. The server-side `@flock/*` packages stay private workspace packages and are not published.

All three packages share one version. A nightly run at 20:30 UTC publishes `<base>-alpha.<workflow run number>`, where `<base>` is the version in `packages/core/package.json` without its prerelease. It skips the night when nothing that affects the packages has changed since the commit the `alpha` tag was published from. A manual run always publishes, for when a change is needed sooner. The workflow publishes only from `main`, including manual runs. It publishes all three packages under the npm tag `alpha-staging` and moves `alpha` to the new version only once all three are on npm, so a failed publish leaves `alpha` on the previous complete set. A re-run skips packages that are already published and still moves `alpha`. The version is also stamped into the SDK, so problem reports carry it. Each published package depends on the exact same version of its sibling packages. Apps such as Suite install them from npm and, while changing Finch, link `node_modules/@frappe/finch*` to a Flock checkout running `yarn sdk:watch`.

## Consequences

- npm emails every maintainer for each published package and offers no known opt-out. Publishing nightly instead of on every push limits that to three emails a day, plus three for each manual run. A merged SDK change reaches the `alpha` tag the next night unless someone runs the workflow.
- Publishing uses npm trusted publishing (OIDC), so no npm token is stored. Each package on npm must list the GitHub Actions publisher `frappe/flock`, workflow `sdk-publish.yml`, with both `npm publish` and `npm dist-tag` allowed. Renaming the workflow file breaks publishing until npm is updated.
- Moving `alpha` with OIDC needs npm 11.21.0 or later, so the workflow installs a pinned npm instead of the one bundled with Node.
- A stable release changes the base version and the tag by hand; the workflow only produces alphas.
- Apps that installed the earlier `finch-core-0.1.0.tgz` tarballs must switch their imports to the new names.
