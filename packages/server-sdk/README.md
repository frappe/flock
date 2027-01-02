# @frappe/flock-server

Typed Node client for your app's backend. It creates rooms, sessions and grants in [Flock](https://github.com/frappe/flock), downloads recordings and transcripts, and verifies webhooks.

```ts
import { FlockClient } from '@frappe/flock-server';

const flock = new FlockClient({ url: 'https://calls.example.com', secret: process.env.FLOCK_SECRET! });
```

Keep the secret on your backend. In the browser, use [`@frappe/finch`](https://github.com/frappe/flock/tree/main/packages/core).

MIT licensed.
