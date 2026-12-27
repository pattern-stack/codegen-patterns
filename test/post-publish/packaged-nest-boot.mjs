/**
 * Boots a Nest app over the PACKED runtime (`runtime: package`), where the build has dropped every type: sign-in's guard on
 * real requests, and the bridge's two classes. From source all of this works, so only a run of the built files can fail.
 *
 * Plain JavaScript, with the decorators called by hand, so that nothing here writes the metadata the package lacks.
 * Run by `run-tarball-smoke.ts` in the project the tarballs were installed into.
 */
import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AUTH_USER_CONTEXT, AuthModule, Public } from '@pattern-stack/codegen/runtime/subsystems/auth/index';
import { AccessModule, assertSignIn } from '@pattern-stack/codegen/runtime/nest-access.module';
import { BRIDGE_OUTBOX_DRAIN_HOOK, BridgeModule, EVENT_FLOW } from '@pattern-stack/codegen/runtime/subsystems/bridge/index';
import { EVENT_BUS } from '@pattern-stack/codegen/runtime/subsystems/events/index';
import { JobStarter } from '@pattern-stack/codegen/runtime/subsystems/jobs/index';
import { DRIZZLE } from '@pattern-stack/codegen/runtime/constants/tokens';

const fail = (message) => {
	console.error(message);
	process.exit(1);
};
process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');

class ProbeController {
	guarded() {
		return { ok: true };
	}
	open() {
		return { ok: true };
	}
}
const method = (name, ...decorators) => {
	for (const d of decorators) d(ProbeController.prototype, name, Object.getOwnPropertyDescriptor(ProbeController.prototype, name));
};
method('guarded', Get('guarded'));
method('open', Get('open'), Public());
Controller('probe')(ProbeController);

/** Whoever says so is signed in. */
const userContext = { getCurrentUserId: async (req) => (req.headers.authorization === 'Bearer probe' ? 'user-1' : '') };
/** The bridge asks it at start-up whether the app registers each trigger's job. */
const jobs = { has: (key) => key === 'welcome' };
/** One trigger, as the generated registry holds it: an app with none starts whatever the bridge got. */
const registry = { contact_created: [{ triggerId: 'welcome#0', jobKey: 'welcome', map: (event) => event }] };

class Around {}
Module({
	providers: [
		{ provide: AUTH_USER_CONTEXT, useValue: userContext },
		{ provide: EVENT_BUS, useValue: {} },
		{ provide: DRIZZLE, useValue: {} },
		{ provide: JobStarter, useValue: jobs },
	],
	exports: [AUTH_USER_CONTEXT, EVENT_BUS, DRIZZLE, JobStarter],
})(Around);
const around = { module: Around, global: true };

class App {}
Module({
	imports: [AccessModule.forRoot({ source: 'config', grants: {}, defaultRole: null, tenants: false }), around, AuthModule.forRoot({ encryptionKey: 'env', oauthStateStore: 'memory' }), BridgeModule.forRoot({ backend: 'memory', registry })],
	controllers: [ProbeController],
})(App);

const app = await NestFactory.create(App, { logger: ['error'] });
assertSignIn(app);
await app.listen(0, '127.0.0.1');
const base = `http://127.0.0.1:${app.getHttpServer().address().port}/probe`;
const status = async (path, headers) => (await fetch(`${base}/${path}`, { headers })).status;

const seen = { signedIn: await status('guarded', { authorization: 'Bearer probe' }), nobody: await status('guarded'), open: await status('open') };
if (seen.signedIn !== 200 || seen.nobody !== 401 || seen.open !== 200) {
	fail(`sign-in over the packed runtime: expected 200 signed in, 401 for nobody, 200 on a public route; got ${JSON.stringify(seen)}`);
}
for (const token of [EVENT_FLOW, BRIDGE_OUTBOX_DRAIN_HOOK]) {
	if (app.get(token).jobs !== jobs) fail(`the bridge's ${app.get(token).constructor.name} got no JobStarter from the packed runtime`);
}
await app.close();
console.log(`sign-in answers ${JSON.stringify(seen)}; the bridge has its JobStarter`);
process.exit(0);
