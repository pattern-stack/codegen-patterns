/** A process of its own for `connect-cookie-lines.spec.ts`: an app with the connect routes on each server, under Node or Bun. */
import { SERVERS, type ServerName } from '../_oauth-app';

const ports: Record<string, number> = {};
for (const name of Object.keys(SERVERS) as ServerName[]) ports[name] = (await SERVERS[name]()).port;
console.log(`ports ${JSON.stringify(ports)}`);
