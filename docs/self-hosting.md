# Self-hosting Flock

Run Flock on your own server and connect your app to it. This covers one host running Ubuntu 24.04 or 26.04 with systemd, and [splitting it over several](#split-flock-over-several-hosts). A Docker Compose setup comes later.

Status: **alpha.** The install is tested on a clean GitHub Actions Ubuntu 24.04 runner (4 vCPUs, 16 GB). HTTPS with a real domain and rollback between two releases are not covered by that test yet. The backend API is protocol 1 and has no compatibility promise yet.

## What you need

- An Ubuntu 24.04 or 26.04 x86_64 server with a public IPv4 address and root access. The mediasoup Worker is built for Linux x64 only.
- Ports 80 and 443 free on that server. The installer sets up nginx on them and removes nginx's default site.
- A domain name, for example `flock.example.com`, with an A record pointing at the server. Browsers only allow camera and microphone on HTTPS pages, so real calls need one.
- Optionally a second name, for example `turn.example.com`, for TURN over TLS on port 443. It helps people on networks that block UDP and every port except 443. It also needs an A record pointing at the server, because both names share one certificate.
- Outbound internet access during installation. The installer downloads pinned versions of Node, uv, MariaDB, Redis, Frappe and coturn and checks their hashes.

Each release takes a few GB under `/opt/flock/releases`. Old releases stay until you delete them.

## Open the ports

| Port | Protocol | Used for |
| --- | --- | --- |
| 80 | TCP | Let's Encrypt certificate checks and the redirect to HTTPS |
| 443 | TCP | The gateway over HTTPS and WebSocket, and TURN over TLS when `FLOCK_TURN_DOMAIN` is set |
| `RTC_PORT` and up (default 50000), one per media worker | UDP and TCP | Media between browsers and the gateway (TCP can be disabled with `FLOCK_RTC_TCP=0`) |
| `TURN_PORT` (default 3478) | UDP and TCP | TURN |
| `TURN_TLS_PORT` (default 5349) | TCP | TURN over TLS when `FLOCK_TURN_DOMAIN` is not set |
| `TURN_MIN_PORT` to `TURN_MAX_PORT` (default 20000–32000) | UDP | TURN relays |

Media workers default to one fewer than the CPU count, at least 1 and at most 32. On a server with more than 33 CPUs, set `FLOCK_WORKERS` to 32 or less, or the gateway will not start. Open that many UDP and TCP ports from `RTC_PORT` (or UDP only when `FLOCK_RTC_TCP=0`). Worker ports may not fall in 20000–32000 or 50090–50478.

Everything else listens on `127.0.0.1` or a private socket: the gateway (`SERVER_PORT`, default 7880), the control app (8020), MariaDB (3320), Redis and TURN's admin port (5766). On a single host with `FLOCK_TURN_DOMAIN` set, coturn still listens on `TURN_TLS_PORT` on every address; keep that port closed in your firewall.

## Install

1. Get the code at the release you want:

   ```sh
   git clone https://github.com/frappe/flock.git
   cd flock
   git checkout <tag-or-commit>
   ```

   An unpacked source archive also works, such as GitHub's tarball for a tag or `git archive` output copied to the host. Its release is named `source-<content hash>`, so installing the same archive twice reuses the build.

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

   It installs system packages, creates the `flock` user, builds the release, creates the control database, gets a certificate, and starts everything. Expect 5 to 10 minutes on the first run.

5. Check it:

   ```sh
   sudo flockctl status
   curl -s https://flock.example.com/health
   ```

   `/health` should report `"status":"ok"` and, within a few seconds, `"turnAvailable":true`.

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

## Turn on captions and transcripts

Live captions and after-call transcripts need a speech gateway. Flock sends the audio of people who are speaking to an OpenAI-compatible transcription service, such as Pathway with `morph/transcribe-live` and `morph/transcribe`. Rooms with end-to-end encryption can use neither.

1. Put the gateway's API key in `/etc/flock/stt-key`, readable only by root. The installer lets the `flock-speech` group read it.
2. Set `STT_URL` in `/etc/flock/flock.env` to the gateway's base URL, including any path, for example `https://pathway.example.com/openai/v1`.
3. Run `sudo /opt/flock/current/deploy/install.sh`. Calls in progress end.
4. Check that `sudo flockctl status` shows the `flock-captions` and `flock-transcription` workers as active.

One key serves every project on the host, so captions and transcripts stop for all of them if its credit runs out. A transcript is tried four times over about ten minutes, then published with whatever was recognized. Each caption worker serves up to 4 rooms at once; raise `FLOCK_CAPTION_WORKERS` (default 2) for more. Two transcription workers handle after-call transcripts. Workers yield CPU to media. To replace the key, overwrite the file and keep it readable by the `flock-speech` group; no restart is needed. To turn both off, remove `STT_URL` and run the installer again.

Captions are usually the largest cost of a call. By default they use the batch model a phrase at a time: text grows about every 2 seconds while someone speaks, and the gateway bills each of those drafts. `FLOCK_CAPTION_DRAFT_MS=0` turns drafts off and more than halves the cost, but captions then wait for a pause, or twelve seconds when nobody pauses. Set `FLOCK_CAPTION_MODE=live` in `/etc/flock/flock.env` and run the installer again for text that grows almost word by word; the gateway then bills every second a speaker's session is open. Compare your gateway's prices for the two models. See [ADR 0069](adr/0069-caption-phrases-over-batch.md) for the measured difference.

With `morph/transcribe` and no `STT_LANGUAGE`, each request carries one example sentence that mixes Hindi and English, which halves the errors in such calls. If your users speak other languages, set `STT_LANGUAGE`, put your own example in `FLOCK_CAPTION_PROMPT`, or set that to `none`.

The gateway and model matter more than the mode. These settings use a small open model at $0.0002 a minute by its December 2026 price list, instead of $0.0045 to $0.017 for OpenAI's. Small models guess badly when no language is set. For Hindi, use `Qwen/Qwen3-ASR-0.6B` with `hi`. Captions of a meeting hour then cost about two cents. Compare its captions with yours before switching; [ADR 0069](adr/0069-caption-phrases-over-batch.md) has error rates and prices.

```sh
STT_URL=https://api.deepinfra.com/v1/openai
STT_BATCH_MODEL=openai/whisper-large-v3-turbo
STT_LANGUAGE=en
```

To cap what one project can spend, set `FLOCK_PROJECT_SPEECH_MINUTES` in `/etc/flock/flock.env` and run the installer again. It is the number of minutes of captions and transcripts together that each project gets per calendar month (UTC). A project's own `monthly_speech_minutes` limit replaces it, and `-1` there means unlimited. When the minutes run out, captions stop within about a minute, even during a call, and new transcripts are refused. Calls and video recording carry on, and a transcript already being captured is finished. A host who asks for video and a transcript together is refused, and can start the video alone. Flock counts the audio it sent, which is a little less than the gateway bills for captions, so set the cap somewhat below your real budget.

## Turn on video recording

Recording needs a worker that joins the call with its own browser and encodes the video on this server.

1. Set `FLOCK_RECORDING=1` in `/etc/flock/flock.env`.
2. Run `sudo /opt/flock/current/deploy/install.sh`. It installs ffmpeg and a browser. Calls in progress end.
3. Check that `sudo flockctl status` shows `flock-recording` as active.

One worker records one call at a time and uses up to 2 CPU cores and 2 GB of memory. Finished files stay in `/var/lib/flock/recordings` until your app collects them. Set `FLOCK_RECORDING=0` and run the installer again to turn it off. If a Media Node's `wss://` signaling hostname resolves to a private RFC1918/ULA address (e.g. split-horizon DNS or VPC), set `FLOCK_RECORDING_ALLOW_PRIVATE=1` on Control and the recording worker (link-local and cloud metadata addresses remain blocked).

## Run it

| Task | Command |
| --- | --- |
| Status and health | `sudo flockctl status` |
| Follow logs | `sudo flockctl logs gateway` (also `captions`, `transcription`, `recording`, `control`, `turn`, `mariadb`, `redis`) |
| Stop or start everything | `sudo systemctl stop flock.target`, `sudo systemctl start flock.target` |
| Show a project | `sudo flockctl project describe my-app` |
| Replace a project's secret | `sudo flockctl project rotate my-app`. The old secret stops working at once; update your app |
| Upgrade | `sudo flockctl upgrade --ref <tag-or-commit>` |
| Apply changes to `/etc/flock/flock.env` | `sudo /opt/flock/current/deploy/install.sh` |
| Go back one release | `sudo flockctl rollback` |
| Send metrics and errors to Datum now | `sudo flockctl telemetry` |
| Let Beacon list your machines | `sudo flockctl beacon-token` |

An upgrade builds the new release next to the running one, updates the service files and nginx, points `/opt/flock/current` at the new release, migrates the database, and restarts Redis, control, TURN, the gateway and any speech or recording workers. MariaDB restarts only when its settings changed. Calls in progress end. If the migration fails, control or the gateway does not answer afterwards, or a speech or recording worker does not become ready, the installer switches back to the previous release. It does not check TURN, so look at `/health` after every upgrade. Flock's database changes only add tables and columns, so the previous release still runs after a rollback. A rollback restores the release, its service files and `flockctl`, but not nginx or MariaDB settings.

Run the installer from `/opt/flock/current/deploy/` as above, not from an old checkout: an older checkout installs its own, older release.

### Telemetry

Flock sends no telemetry unless you set it up. On Frappe Cloud, set `FLOCK_DATUM_URL`, `FLOCK_DATUM_REGION` and `FLOCK_CENTRAL_URL` in `/etc/flock/flock.env`, put the token that Central accepts for Flock in `/etc/flock/central-token`, and run the installer again. On a Pilot bench, add the same settings and `FLOCK_CENTRAL_TOKEN` to the site's `flock` config. Control then sends its metrics and errors every minute.

To also send a host's own metrics, its journal lines at `warning` and higher, and its gateway's metrics, set `FLOCK_DATUM_AGENT=1` in that host's `/etc/flock/flock.env` and run the installer again. This installs Vector. A Media Node gets its token from Control, so set up Control first. `flockctl status` shows `datum-agent`. To stop it, remove the setting and run the installer again. `FLOCK_DATUM_AGENT` does nothing on a Pilot bench: whoever runs that machine installs its agent. Media Nodes and Tern Nodes still get their tokens from a Control on Pilot.

A Tern Node also sends whether the relay is ready and how many sessions use it. Upgrade it first, then:

1. On Control, run `sudo flockctl tern secret tern-1`, or `pilot frappe flock tern secret tern-1` on a Pilot bench. It prints JSON; put only the value of `secret`, starting with `fltn_`, in `/etc/flock/tern-secret` on the Tern host.
2. Let the Tern host reach TCP 8020 on Control.
3. In `/etc/flock/flock.env` on the Tern host, set `CONTROL_URL` as on a Media Node, and `FLOCK_DATUM_AGENT=1`. Run the installer again. This restarts the relay, which cuts off the people who use it.

To roll back to a release from before this, remove `FLOCK_DATUM_AGENT` first.

When a Tern host is gone for good, run `flockctl tern retire <name>` on Control.

Beacon alerts only about machines it knows. Run `sudo flockctl beacon-token` on Control, or `pilot frappe flock beacon-token` on a Pilot bench, and add a Resource Source in Beacon for the same region, with `https://<your Flock address>/v1` as its Base URL. The command prints JSON; put only the value of `token`, starting with `flbc_`, in the source's Token field. Beacon then reads Control, each Media Node and each Tern Node with a secret from `/v1/beacon/resources` every minute. Running the command again replaces the token. Then add `frappe/flock` as a Definition Source in Beacon Settings, with the branch `main` and the folder `beacon`, and select Sync Definitions. `flock-control-unreachable` stays off until you set its Regions to that region and turn it on. It checks `https://flock.frappe.cloud/v1/health`, so for another address, add your own HTTP rule in Beacon instead. [ADR 0075](adr/0075-alert-through-beacon.md) explains the alerts.

See [ADR 0066](adr/0066-telemetry-to-datum.md) for what they contain.

### Where things live

| Path | What |
| --- | --- |
| `/etc/flock/flock.env` | Your settings |
| `/etc/flock/mariadb-root-password` | Database root password (root only) |
| `/opt/flock/current` | The running release; `/opt/flock/previous` is the one before |
| `/var/lib/flock/mariadb` | The control database |
| `/var/lib/flock/data` | Internal secrets shared by the services |
| `/var/lib/flock/control/sites` | The control app's database login and encryption key |
| `/var/lib/flock/credentials` | Project credential files, and which project each name maps to |

### Backups

`deploy/install.sh` enables MariaDB row-based binary logging, creates a backup encryption key at `/etc/flock/backup-key` (mode `600`), and enables two systemd timers:

- `flock-backup.timer` — runs `flockctl backup` daily at `02:00` UTC (encrypted database dump + control site config + internal service secrets + project identity map; plaintext `/var/lib/flock/credentials/*.json` files are excluded).
- `flock-binlog-archive.timer` — runs `flockctl binlog-archive --flush` every 5 minutes to encrypt and archive closed MariaDB binary logs.

Set `FLOCK_BACKUP_UPLOAD_CMD` in `/etc/flock/flock.env` to copy encrypted backups and binlogs off the host (for example with `aws s3 cp` or `rclone copyto`). Keep `/etc/flock/backup-key` off the backup destination so backups contain no readable credentials.

To restore onto a clean host, install Flock with `deploy/install.sh`, place `/etc/flock/backup-key` on the host, and run:

```sh
sudo flockctl restore /path/to/flock-backup-YYYYMMDDTHHMMSSZ.tar.gz.enc --binlog-dir /path/to/binlogs
```

See [Backup and restore runbook](runbooks/backup-and-restore.md) for the full procedure and verification checklist.

## Split Flock over several hosts

One host is enough for most installs. To grow past it, or to upgrade media servers one at a time, install each part on a host of its own:

| Role | Runs |
|---|---|
| `control` | The control app, its database, the API your backend calls, recording and transcripts |
| `media` | The gateway browsers connect to, media and live captions. Add as many as you need |
| `tern` | The TURN relay |

The hosts need a private network between them. A host cannot change its role later, and an existing single-host install cannot be split in place.

1. On each host, run `deploy/install.sh --role control`, `--role tern` or `--role media`. The first run writes `/etc/flock/flock.env` with the settings that role needs.
2. Fill in the settings for Control and Tern, then run `deploy/install.sh` again on both. The role is remembered.
3. On Control, run `flockctl node secret media-1`. It prints JSON; put only the value of `secret`, starting with `flnd_`, in `/etc/flock/node-secret` on the Media Node. Set `FLOCK_NODE_ID=media-1` there.
4. Copy `/etc/flock/turn-secret` from the Tern host to `/etc/flock/turn-secret` on the Media Node.
5. Fill in the Media Node's settings and run `deploy/install.sh` on it. `flockctl node list` on Control then shows it as `Active`.

Open these ports in each host's firewall:

| Host | Open to everyone | Open to the Media Nodes only, and on Control also to a Tern Node that sends telemetry |
|---|---|---|
| Control | TCP 80 and 443 | TCP 8020 |
| Media Node | TCP 80 and 443; `RTC_PORT` and up over UDP and TCP | |
| Tern | TCP 80 and 443; `TURN_PORT` over UDP and TCP; `TURN_MIN_PORT` to `TURN_MAX_PORT` over UDP | TCP 3480 |

Ports 8020 and 3480 do not use TLS, so the private network must be one you trust.

Each grant names the Media Node for its call in `signaling_url`, so clients must connect to that URL. Before upgrading a Media Node, run `flockctl node drain <name>` on Control, wait until `flockctl node list` shows no live sessions, upgrade the node, then run `flockctl node activate <name>`. Upgrade Control first.

### Run Control on a Pilot bench

[Pilot](https://github.com/frappe/pilot) can run Control instead of `install.sh --role control`. It needs a bench on Frappe `develop` (version 17) and the `ffmpeg` package. Media Nodes and Tern stay the same.

1. Run `pilot get-app https://github.com/frappe/flock` and create a site for it. Use one bench for one Flock site.
2. Put the settings in the site's config under `flock`, with the names from [`control.env.example`](../deploy/control.env.example). Leave out `LETSENCRYPT_EMAIL`, because Pilot manages the site's certificate. The speech key goes in `STT_API_KEY` instead of a file, and Media Nodes need `PRIVATE_IP`:

   ```sh
   pilot frappe --site flock.example.com set-config -p flock '{"PRIVATE_IP":"10.0.0.2","STT_URL":"https://speech.example.com/v1","STT_API_KEY":"...","FLOCK_RECORDING":1}'
   ```

3. Run `pilot install-app flock.example.com flock_control`. Pilot starts the internal API, the API gateway, the recorder and two transcription workers. `pilot processes ls` shows them; transcription and recording stop by themselves when they are not turned on. Recording runs at a lower priority than Control, but unlike with `install.sh` it has no fixed CPU or memory limit.
4. Give each Media Node a secret with `pilot frappe flock node secret media-1`. `node list`, `node drain`, `node activate` and `node retire` work the same way.
5. Create a project with `pilot frappe flock provision bootstrap`; add `--help` for its options.

After changing a setting, run `pilot processes restart flock_control`. Your backend calls the site's own address, for example `https://flock.example.com/v1/grants`.

Pilot's site backups do not include `sites/<site>/private/flock`. It holds recordings your app has not collected and the hashes of provisioner tokens, so copy it yourself if you need either.

## Troubleshooting

**`flockctl status` says control or the gateway is not answering.** Read `sudo flockctl logs control` and `sudo flockctl logs gateway`. The gateway needs the control app, so look at control first.

**The installer fails at the certificate step.** `FLOCK_DOMAIN` must resolve to this host's public address, and so must `FLOCK_TURN_DOMAIN` on a single host. On split hosts, `FLOCK_TURN_DOMAIN` resolves to Tern. Neither may have an AAAA record pointing elsewhere, and port 80 must be reachable from the internet. Check with `getent hosts flock.example.com`.

**People join but see or hear nothing.** Media is not getting through. Check that:
- the media UDP ports are open in every firewall, including your cloud provider's;
- `PUBLIC_IP` is the address browsers reach. On clouds with a private address on the network interface, keep `PUBLIC_IP` set to the public one;
- `/health` shows `"turnAvailable":true`. If it is `false`, read `sudo flockctl logs turn`. On a separate Media Node, read it on the Tern host instead, and check that the node reaches `TURN_HEALTH_URL`.

**Everyone is disconnected as soon as they join, and the gateway logs `Media authority heartbeat missed`.** The Media Node is probably in an LXC or LXD container, which reports its own uptime in `/proc/uptime` instead of the host's. Run Media Nodes on a VM or a physical server.

**Large meetings show UDP send errors.** If a kernel packet trace reports `QDISC_BURST_DROP` at the time of the errors, check `sysctl net.core.qdisc_max_burst`. Linux limits the temporary queue used when senders contend for the network device. Increasing the UDP socket buffer does not raise that limit.

On a dedicated media host with this setting, record the current value, set `FLOCK_QDISC_MAX_BURST=2048` in `/etc/flock/flock.env`, and reapply the installer. It sets a host-wide minimum in `/etc/sysctl.d/99-flock.conf`, preserves higher limits and skips unsupported kernels with a warning. Verify the live value with `sysctl net.core.qdisc_max_burst`. Monitor latency and drops under load since the larger queue can delay packets during congestion. To undo the change, remove the setting, reapply the installer and restore the recorded value with `sysctl -w net.core.qdisc_max_burst=VALUE` as root.

**It works at home but not on an office network.** That network probably blocks UDP. Open `TURN_PORT` over TCP in your firewall (and `TURN_TLS_PORT` when `FLOCK_TURN_DOMAIN` is not set); Flock already offers TURN over TCP. If the network blocks everything except 443, point a second name at `PUBLIC_IP`, set `FLOCK_TURN_DOMAIN`, and run `sudo /opt/flock/current/deploy/install.sh`. On split hosts, Tern already serves 443 at `FLOCK_TURN_DOMAIN`.

For what each `/health` field means, see the [gateway health runbook](runbooks/gateway-health.md).

## Known limits

- On a single host with `FLOCK_TURN_DOMAIN` set, nginx shares port 443 between the gateway and TURN without passing on client addresses, so nginx's logs and `X-Forwarded-For`, and coturn for TLS clients on 443, see every client as `127.0.0.1`.
- Setting `TURN_LISTEN_IP` or `RTC_LISTEN_IP` to one address instead of `0.0.0.0` breaks TURN over TLS on 443 on a single host.
- Leaving `FLOCK_DOMAIN` empty and putting your own proxy on the same server: the gateway treats every request from that proxy as local, so block `/metrics` in the proxy. The same goes for a proxy in front of a Tern Node's port 3480. Forward WebSocket upgrades on `/signal` with long timeouts (the installer's nginx uses one hour).
- There is no failover for Control or Tern. If a Media Node fails, its calls move to another node after up to about a minute; see [ADR 0063](adr/0063-control-and-media-nodes.md).
