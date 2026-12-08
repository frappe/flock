# Self-hosting Flock

Run Flock on your own server and connect your app to it. This covers one host running Ubuntu 24.04 with systemd. A Docker Compose setup comes later.

Status: **alpha.** The install is tested on a clean GitHub Actions Ubuntu 24.04 runner (4 vCPUs, 16 GB). HTTPS with a real domain and rollback between two releases are not covered by that test yet. The backend API is protocol 1 and has no compatibility promise yet.

## What you need

- An Ubuntu 24.04 x86_64 server with a public IPv4 address and root access. The mediasoup Worker is built for Linux x64 only.
- A domain name, for example `flock.example.com`, with an A record pointing at the server. Browsers only allow camera and microphone on HTTPS pages, so real calls need one.
- Optionally a second name, for example `turn.example.com`, for TURN over TLS on port 443. It helps people on networks that block UDP and every port except 443.
- Outbound internet access during installation. The installer downloads pinned versions of Node, uv, MariaDB, Redis, Frappe and coturn and checks their hashes.

Each release takes a few GB under `/opt/flock/releases`. Old releases stay until you delete them.

## Open the ports

| Port | Protocol | Used for |
| --- | --- | --- |
| 80 | TCP | Let's Encrypt certificate checks and the redirect to HTTPS |
| 443 | TCP | The gateway over HTTPS and WebSocket, and TURN over TLS when `FLOCK_TURN_DOMAIN` is set |
| `RTC_PORT` and up (default 50000), one per media worker | UDP | Media between browsers and the gateway |
| `TURN_PORT` (default 3478) | UDP and TCP | TURN |
| `TURN_TLS_PORT` (default 5349) | TCP | TURN over TLS when `FLOCK_TURN_DOMAIN` is not set |
| `TURN_MIN_PORT` to `TURN_MAX_PORT` (default 20000–32000) | UDP | TURN relays |

Media workers default to one fewer than the CPU count. Set `FLOCK_WORKERS` to fix the number, and open that many ports from `RTC_PORT`.

Everything else listens on `127.0.0.1` or a private socket: the gateway (`SERVER_PORT`, default 7880), the control app (8020), MariaDB (3320) and Redis.

## Install

1. Get the code at the release you want:

   ```sh
   git clone https://github.com/frappe/flock.git
   cd flock
   git checkout <tag>
   ```

2. Run the installer once. It writes `/etc/flock/flock.env` and stops:

   ```sh
   sudo deploy/install.sh
   ```

3. Edit `/etc/flock/flock.env`. Set at least:

   ```sh
   PUBLIC_IP=203.0.113.10
   FLOCK_DOMAIN=flock.example.com
   LETSENCRYPT_EMAIL=you@example.com
   ```

   The file explains every other setting.

4. Run the installer again:

   ```sh
   sudo deploy/install.sh
   ```

   It installs system packages, builds the release, creates the `flock` user and the control database, gets a certificate, and starts everything. Expect 5 to 10 minutes on the first run.

5. Check it:

   ```sh
   sudo flockctl status
   curl -s https://flock.example.com/health
   ```

   `/health` should report `"status":"ok"` and `"turnAvailable":true`.

## Create a project

A project is one app's space on Flock. Each has a backend credential that your app's server uses.

```sh
sudo flockctl project create my-app
```

This prints the project ID and writes `/var/lib/flock/credentials/my-app.json`:

```json
{"id": "p-…", "secret": "<64 hex characters>"}
```

Copy the secret to your app's server, for example as an environment variable. Treat it like a database password: never send it to browsers, put it in a URL or log it.

## Connect your app

Your server asks Flock for a grant for each participant. The browser joins with that grant.

```text
Browser                     Your server                         Flock (https://flock.example.com)
───────                     ───────────                         ─────────────────────────────────
POST /join-token  ───────▶  check the user
                            POST /v1/sessions/ensure  ───────▶  live session for the room
                            POST /v1/grants           ───────▶  single-use grant, up to 5 minutes
          ◀──────────────   return the grant
join(wss://flock.example.com/signal, grant)  ───────────────▶  signaling, then media over UDP or TURN
```

- **Backend.** Call `https://flock.example.com/v1/sessions/ensure` and `/v1/grants` with `Authorization: Bearer <secret>`. [Grant flow and backend API](developers/grant-flow.md) has the request and response fields and a Node example. Replace its `http://127.0.0.1:7880` with your Flock URL.
- **Browser.** Install the Finch SDK (see [Install the SDK](developers/README.md#install-the-sdk)) and join with `wss://flock.example.com/signal`. The [SDK reference](developers/sdk-reference.md) covers plain TypeScript, React and Vue. Pass `recovery.freshGrant` so calls can last longer than one grant.
- **Origin check.** The gateway does not check the browser's `Origin`. A grant is single-use and tied to one participant, so a page on another site cannot join without a grant from your server. If you want the check anyway, proxy `/signal` through your own server as the [developer guide](developers/grant-flow.md#proxying-signaling) describes, and point the SDK at your server's URL.

## Run it

| Task | Command |
| --- | --- |
| Status and health | `sudo flockctl status` |
| Follow logs | `sudo flockctl logs gateway` (also `control`, `turn`, `mariadb`, `redis`) |
| Stop or start everything | `sudo systemctl stop flock.target`, `sudo systemctl start flock.target` |
| Show a project | `sudo flockctl project describe my-app` |
| Replace a project's secret | `sudo flockctl project rotate my-app`. The old secret stops working at once; update your app |
| Upgrade | `sudo flockctl upgrade --ref <tag>` |
| Go back one release | `sudo flockctl rollback` |

An upgrade builds the new release next to the running one, migrates the database, then restarts the services on the new release. Calls in progress end. If the migration or the start fails, the installer switches back to the previous release. Flock's database changes only add tables and columns, so the previous release still runs after a rollback.

### Where things live

| Path | What |
| --- | --- |
| `/etc/flock/flock.env` | Your settings |
| `/etc/flock/mariadb-root-password` | Database root password (root only) |
| `/opt/flock/current` | The running release; `/opt/flock/previous` is the one before |
| `/var/lib/flock/mariadb` | The control database |
| `/var/lib/flock/data` | Internal secrets shared by the services |
| `/var/lib/flock/credentials` | Project credential files |

### Backups

Back up the database, `/etc/flock` and `/var/lib/flock/data`:

```sh
sudo sh -c 'MYSQL_PWD=$(cat /etc/flock/mariadb-root-password) /opt/flock/vendor/mariadb/bin/mariadb-dump \
  --defaults-file=/etc/flock/mariadb.cnf -u root --single-transaction --all-databases' > flock.sql
```

Restoring onto a new host is not documented or tested yet.

## Troubleshooting

**`flockctl status` says control or the gateway is not answering.** Read `sudo flockctl logs control` and `sudo flockctl logs gateway`. The gateway needs the control app, so look at control first.

**The installer fails at the certificate step.** The domain must resolve to `PUBLIC_IP`, and port 80 must be reachable from the internet. Check with `getent hosts flock.example.com`.

**People join but see or hear nothing.** Media is not getting through. Check that:
- the media UDP ports are open in every firewall, including your cloud provider's;
- `PUBLIC_IP` is the address browsers reach. On clouds with a private address on the network interface, keep `PUBLIC_IP` set to the public one;
- `/health` shows `"turnAvailable":true`. If it is `false`, read `sudo flockctl logs turn`.

**It works at home but not on an office network.** That network probably blocks UDP. Open `TURN_PORT` over TCP, or set `FLOCK_TURN_DOMAIN` so TURN also runs over TLS on 443, then run `sudo deploy/install.sh` again.

For what each `/health` field means, see the [gateway health runbook](runbooks/gateway-health.md).

## Known limits

- With `FLOCK_TURN_DOMAIN` set, nginx shares port 443 between the gateway and TURN, and the gateway sees every client as `127.0.0.1`.
- Setting `TURN_LISTEN_IP` to one address breaks TURN over TLS on 443.
- One host only. There is no failover.
