<div align="center" markdown="1">

<picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/logo_dark.svg">
    <img src=".github/logo.svg" alt="Flock logo" width="80" />
</picture>

<h1>Flock</h1>

**Calls That Take Flight**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](LICENSE)

[Developer Guide](docs/developers/README.md) - [Quickstart](docs/developers/quickstart.md) - [SDK Reference](docs/developers/sdk-reference.md)

</div>

## Flock

Flock is an open source, self-hosted platform for adding audio and video calls to any app. You run the server, your app decides who gets in, and Finch, our browser SDK, puts the call on the page.

> [!WARNING]
> Flock is in **alpha** and runs locally only. SDK packages aren't on npm yet, and APIs may change.

### Key Features

- **Secure Joining**: Your server hands each user a short-lived, one-time pass. Secret keys never reach the browser.
- **Large Rooms**: Up to 1,000 people in a room.
- **Meeting Tools**: Screen sharing, chat, raised hands, reactions, polls, a lobby and guest access.
- **Recording and Transcripts**: Record meetings, get transcripts and show live captions.
- **Reliable Connections**: Calls recover from brief network drops and work behind strict firewalls.
- **React and Vue**: SDKs for plain TypeScript, React and Vue, plus ready-made meeting components.

### Under the Hood

- [mediasoup](https://mediasoup.org): Forwards audio and video between participants.
- [Frappe Framework](https://github.com/frappe/frappe): Manages projects, rooms and access.
- [coturn](https://github.com/coturn/coturn): Relays calls when a direct connection isn't possible.

## Getting Started

You need Linux, Node 24.21.0, Yarn 1.22.22, Python 3.14 with uv, MariaDB 11.8 and Redis.

1. Install:
    ```sh
    ./scripts/install.sh
    ```
1. Start:
    ```sh
    ./scripts/dev.sh start
    ```
1. Open [http://127.0.0.1:7881](http://127.0.0.1:7881) in two tabs and join the same room.
1. Stop:
    ```sh
    ./scripts/dev.sh stop
    ```

Next, build your own app with the [quickstart](docs/developers/quickstart.md).

### Running Tests

```sh
yarn test
./scripts/control-bench.sh test
```

For browser tests, configuration and TURN setup, see [Development](docs/development.md).

## Learn More

- [Developer Guide](docs/developers/README.md)
- [Self-hosting](docs/self-hosting.md)
- [Glossary](GLOSSARY.md)
- [Architecture Decisions](docs/adr/)

## License

The Flock server, control app and workers are [AGPL-3.0-or-later](LICENSE). The browser SDK packages (`@frappe/finch`, `@frappe/finch-react`, `@frappe/finch-vue`), the server SDKs (`@frappe/flock-server` and the Python `flock-sdk`) and the `examples/` apps are MIT, as each one's `LICENSE` file says, so apps can ship them under any licence.

<br>
<br>
<div align="center">
	<a href="https://frappe.io" target="_blank">
		<picture>
			<source media="(prefers-color-scheme: light)" srcset="https://frappe.io/files/Frappe-black.png">
			<source media="(prefers-color-scheme: dark)" srcset="https://frappe.io/files/Frappe-white.png">
			<img src="https://frappe.io/files/Frappe-black.png" alt="Frappe Technologies" height="28"/>
		</picture>
	</a>
</div>
