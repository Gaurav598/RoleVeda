#!/usr/bin/env node
// @ts-check
/**
 * scripts/docker-entry.mjs — Container entrypoint for RoleVeda Dashboard.
 *
 * Keeps `createDashboardServer()` bound strictly to 127.0.0.1:3847 with ZERO
 * changes to authentication, Host/Origin, or CSRF checks. A minimal TCP relay
 * forwards container bridge port 3848 -> 127.0.0.1:3847 so Docker's host-side
 * `127.0.0.1:3847:3848` mapping works cleanly without widening the app bind.
 */

import net from 'node:net';
import { createDashboardServer } from './dashboard-server.mjs';

const APP_PORT = 3847;
const RELAY_PORT = 3848;

const autoLocalSession = process.env.ROLEVEDA_LOCAL_AUTO_SESSION === '1';
const app = createDashboardServer({ host: '127.0.0.1', port: APP_PORT, autoLocalSession });
const { port } = await app.listen();

const relay = net.createServer((client) => {
  const upstream = net.connect(port, '127.0.0.1');
  client.pipe(upstream);
  upstream.pipe(client);
  const closeBoth = () => { client.destroy(); upstream.destroy(); };
  client.on('error', closeBoth);
  upstream.on('error', closeBoth);
});

await new Promise((res, rej) => {
  relay.once('error', rej);
  relay.listen(RELAY_PORT, '0.0.0.0', () => res());
});

console.log('RoleVeda (Docker) — Ready');
console.log(`Host URL (loopback only): http://127.0.0.1:${APP_PORT}`);
if (autoLocalSession) {
  console.log('Local auto-session: ENABLED (loopback document nav only; CSRF + Host/Origin guards active)');
} else {
  const bootstrapUrl = `http://127.0.0.1:${APP_PORT}/auth/bootstrap?token=${app.sessions.getBootstrapToken()}`;
  console.log('One-time bootstrap URL (expires in 120s):');
  console.log(`  ${bootstrapUrl}`);
}

const shutdown = () => {
  relay.close();
  app.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
