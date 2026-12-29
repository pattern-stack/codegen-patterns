/**
 * The connect project of the Hono smoke (AUTH-2): identity with the workspace in the path, auth, the connections starter
 * made `tenant_scoped`, two `oauth2` providers a person connects and one nobody does. The person writes the strategies and the
 * providers' factories (Google's are the guide's, `../google/`, compiled here and never called); the routes come from `<generated>/http.ts`. Run by `run-smoke-hono.ts`, not copied into a project.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isSeq, parseDocument } from 'yaml';
import { grantEverything } from '../../../_grant-everything';
import { addTripwire } from '../../_actor-report';
import { tscGateErrors } from '../../_consumer-errors';
import { followIdentityNote } from '../../_identity-note';

/** What the smoke's own harness gives: the CLI under test and how it makes, checks and runs a project. */
export interface Smoke {
  cli: string;
  repoRoot: string;
  newProject(dir: string): void;
  run(cmd: string, dir: string): void;
  typecheck(dir: string, what: string): void;
  /** Runs a check on a fresh database with the actor tripwire in it; absent without `--postgres`. */
  onPostgres: ((dir: string, name: string, check: string) => void) | null;
  log(message: string): void;
}

const HERE = import.meta.dirname;
const USAGE = path.join(HERE, '..');

export function connectProject(dir: string, smoke: Smoke): void {
  const { cli, run } = smoke;
  const read = (file: string) => fs.readFileSync(path.join(dir, file), 'utf8');
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  };
  const copy = (from: string, to: string) => write(to, fs.readFileSync(path.join(HERE, from), 'utf8'));
  const fail = (message: string): never => {
    throw new Error(`connect project: ${message}`);
  };

  smoke.newProject(dir);
  for (const install of ['identity', 'auth', 'auth-integrations', 'integration']) run(`${cli} subsystem install ${install} --yes`, dir);
  copy('principal-source.ts', 'src/identity/principal-source.ts');

  // The surface packages, as the workspace has them: their source, linked, and what they import from the generator by type.
  fs.mkdirSync(path.join(dir, 'node_modules/@pattern-stack'), { recursive: true });
  for (const name of ['codegen-mail', 'codegen-calendar']) {
    fs.symlinkSync(path.join(smoke.repoRoot, 'packages', name), path.join(dir, 'node_modules/@pattern-stack', name));
  }
  copy('codegen-subsystems.ts', 'src/codegen-subsystems.ts');
  const tsconfig = JSON.parse(read('tsconfig.json')) as { compilerOptions: { paths?: Record<string, string[]> } };
  tsconfig.compilerOptions.paths = {
    ...tsconfig.compilerOptions.paths,
    '@app/*': ['./src/*'],
    '@pattern-stack/codegen-mail': ['./node_modules/@pattern-stack/codegen-mail/src/index.ts'],
    '@pattern-stack/codegen-calendar': ['./node_modules/@pattern-stack/codegen-calendar/src/index.ts'],
    '@pattern-stack/codegen/subsystems': ['./src/codegen-subsystems.ts'],
    // The guide's Google files import as an app on the packaged runtime does; this app has the runtime copied in.
    '@pattern-stack/codegen/runtime/*': ['./src/shared/*'],
  };
  write('tsconfig.json', JSON.stringify(tsconfig, null, 2));

  const config = parseDocument(read('codegen.config.yaml'));
  config.setIn(['identity', 'workspace_from'], 'path');
  config.setIn(['paths', 'providers'], 'definitions/providers');
  write('codegen.config.yaml', String(config));

  const google = (file: string, to: string) => copy(`../google/${file}`, to);
  google('email.yaml', 'entities/email.yaml');
  google('meeting.yaml', 'entities/meeting.yaml');
  google('google.yaml', 'definitions/providers/google.yaml');
  google('google.strategy.ts', 'src/integrations/providers/google/strategy.ts');
  for (const slug of ['acme-mail', 'acme-robot']) {
    copy(`${slug}.yaml`, `definitions/providers/${slug}.yaml`);
    copy(`${slug}.strategy.ts`, `src/integrations/providers/${slug}/strategy.ts`);
    // The YAML names a client class, which a mail provider's factory builds per connection: an empty one.
    const client = slug === 'acme-mail' ? 'AcmeMailClient' : 'AcmeRobotClient';
    write(`src/integrations/providers/${slug}/client.ts`, `export class ${client} {}\n`);
  }

  // A connection that is a workspace's, not only a person's.
  const connectionYaml = 'entities/connection.yaml';
  const scoped = read(connectionYaml).replace(/^behaviors:$/m, 'tenant_scoped: true\n\nbehaviors:');
  if (!scoped.includes('tenant_scoped: true')) fail(`the starter's connection should become tenant_scoped:\n${scoped}`);
  write(connectionYaml, scoped);

  grantEverything(dir, cli);
  followIdentityNote(path.join(dir, 'codegen.config.yaml'));
  // The guide's step for disconnecting somebody who left: `connection.disconnect` out of `nobody`, granted to `system`.
  const access = parseDocument(read('codegen.config.yaml'));
  const nobody = access.getIn(['access', 'nobody']);
  const at = isSeq(nobody) ? nobody.items.findIndex((item) => String(item) === 'connection.disconnect') : -1;
  if (at === -1) fail(`the starter's install should leave connection.disconnect to nobody:\n${String(access)}`);
  access.deleteIn(['access', 'nobody', at]);
  access.addIn(['access', 'roles', 'system', 'grants'], access.createNode({ entity: 'connection', actions: ['disconnect'] }));
  write('codegen.config.yaml', String(access));
  run(`${cli} entity new --all`, dir);
  addTripwire(dir);
  copy('acme-mail.provider.factory.ts', 'src/integrations/providers/acme-mail/acme-mail.provider.factory.ts');
  google('google.provider.factory.ts', 'src/integrations/providers/google/google.provider.factory.ts');
  google('google-token.ts', 'src/google-token.ts');
  google('google-job.ts', 'src/google-job.ts');
  for (const file of ['connect-provider.ts', 'connect-browser.ts', 'connect-check.ts']) {
    fs.copyFileSync(path.join(USAGE, file), path.join(dir, 'src', file));
  }
  copy('routes-check.ts', 'src/routes-check.ts');
  copy('google-check.ts', 'src/google-check.ts');

  const httpTs = read('src/generated/http.ts');
  for (const says of ["http.route(\n    '/',\n    connectRoutes(", "'acme-mail': app.system('acmeMailProvider').auth,", "app.system('googleProvider').auth,"]) {
    if (!httpTs.includes(says)) fail(`http.ts should have ${JSON.stringify(says)}:\n${httpTs}`);
  }
  if (httpTs.includes("app.system('acmeRobotProvider')")) fail(`http.ts should not connect a provider that says auth.connect: false:\n${httpTs}`);
  smoke.typecheck(dir, 'the Hono project that connects accounts');
  run('bun src/routes-check.ts', dir);

  // A strategy that can't finish a connect: a type error where the app is put together, which names what is missing.
  const strategyFile = 'src/integrations/providers/acme-mail/strategy.ts';
  const strategy = read(strategyFile);
  write(strategyFile, strategy.replace('async exchangeCodeForTokens(', 'async exchangeCode('));
  const tsc = spawnSync('bunx', ['tsc', '--noEmit', '--skipLibCheck'], { cwd: dir, encoding: 'utf8' });
  write(strategyFile, strategy);
  const errors = tscGateErrors({ code: tsc.status, output: (tsc.stdout ?? '') + (tsc.stderr ?? '') }, dir);
  const inHttp = errors.filter((e) => e.startsWith('src/generated/http.ts('));
  if (errors.length === 0 || inHttp.length !== errors.length || !inHttp.join('\n').includes('exchangeCodeForTokens')) {
    fail(`a strategy without exchangeCodeForTokens should be a type error in http.ts that names it, and nowhere else:\n${errors.join('\n') || 'no error'}`);
  }
  smoke.log('connect: http.ts has the routes, for the provider a person connects alone; a strategy that can not exchange a code is a type error there');

  if (smoke.onPostgres) {
    smoke.onPostgres(dir, 'hono_connect', 'src/connect-check.ts');
    smoke.log('an account connected at a made-up provider on Postgres: saved as ciphertext, refreshed and kept, and every other way back refused');
    smoke.onPostgres(dir, 'hono_google', 'src/google-check.ts');
    smoke.log("the guide's Google files on Postgres: a token for its owner and for a job, none for another; invalid_grant marks the connection");
  }
}
