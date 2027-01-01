import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { backendRoutes, serveCapabilities } from './backend-routes.js';
import { sendError } from './http-errors.js';
import { startMaintenance } from './maintenance.js';
import { metering } from './metering/gateway.js';
import { openStore } from './store.js';
import { deliverWebhooks } from './webhooks.js';

const isLoopback = (address = '') => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
const hasProxyHeaders = (headers: Record<string, string | string[] | undefined>) =>
  Boolean(headers['x-forwarded-for'] || headers['x-real-ip'] || headers.forwarded);
const isDirectLoopback = (address: string | undefined, headers: Record<string, string | string[] | undefined>) =>
  isLoopback(address) && !hasProxyHeaders(headers);

export function allowMetrics(req: IncomingMessage, res: ServerResponse): boolean {
  if (isDirectLoopback(req.socket.remoteAddress, req.headers) || process.env.FLOCK_METRICS_ALLOW_REMOTE === '1') return true;
  res.statusCode = 403;
  res.end(JSON.stringify({ code: 'forbidden' }));
  return false;
}

export async function startApiGateway(options: { port?: number } = {}) {
  const port = options.port ?? Number(process.env.SERVER_PORT ?? 7880);
  const store = openStore();
  const meter = await metering(store, String(port));
  const maintenance = startMaintenance(store, sample => meter.completeProcessing(sample));
  const stopWebhooks = deliverWebhooks(store);
  const backend = backendRoutes(store);
  const stopJobs = async () => {
    await stopWebhooks();
    await maintenance.stop();
    await meter.close().catch(error => console.error('Metering shutdown pending:', String(error)));
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Content-Type', 'application/json');
    try {
      if (req.url === '/health' || req.url === '/health/ready') {
        const health = meter.health();
        const ready = health.spoolAlive;
        if (!ready) res.statusCode = 503;
        const status = ready ? 'ok' : 'degraded';
        if (!isDirectLoopback(req.socket.remoteAddress, req.headers) || process.env.FLOCK_HEALTH_DETAIL === '0') {
          res.end(JSON.stringify({ status, ready, mode: 'api', protocol: 1 }));
          return;
        }
        res.end(JSON.stringify({ status, ready, mode: 'api', protocol: 1, spoolAlive: ready, metering: health, ...maintenance.metrics() }));
        return;
      }
      if (req.method === 'GET' && req.url === '/metrics') {
        if (!allowMetrics(req, res)) return;
        const { pending, deferred, spoolAlive } = meter.health();
        res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
        res.end([
          '# TYPE flock_metering_pending gauge', `flock_metering_pending ${pending}`,
          '# TYPE flock_metering_deferred gauge', `flock_metering_deferred ${deferred}`,
          '# TYPE flock_metering_spool_alive gauge', `flock_metering_spool_alive ${spoolAlive ? 1 : 0}`,
          ...maintenance.lines(), '',
        ].join('\n'));
        return;
      }
      if (serveCapabilities(req, res) || await backend(req, res)) return;
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 'not_found' }));
    } catch (error) {
      sendError(res, error);
    }
  };
  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  try {
    await new Promise<void>((ready, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', ready);
    });
  } catch (error) {
    await stopJobs();
    throw error;
  }
  console.log(`Flock API gateway ready on ${JSON.stringify(server.address())}`);
  let closing: Promise<void> | undefined;
  return {
    server,
    store,
    close: () => closing ??= (async () => {
      await new Promise<void>(closed => server.close(() => closed()));
      await stopJobs();
    })(),
  };
}
