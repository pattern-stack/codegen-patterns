/**
 * Bind a sign-in in a Nest smoke project's AppModule, as `CONSUMER-SETUP.md` shows one for development: shared by every
 * smoke that starts the app `project init` writes. An app with an entity's routes and no sign-in refuses to start
 * (ACCESS-2c-2), so a boot check without this one stops there, before it has checked anything.
 *
 * It THROWS when the AppModule's shape has drifted and the sign-in did not land.
 */
import fs from 'node:fs';

/** The one line of it that binds the sign-in: `run-smoke-junction.ts` takes it out again, and the app then refuses to serve. */
export const SMOKE_SIGN_IN = "  providers: [{ provide: AUTH_USER_CONTEXT, useValue: { getCurrentUserId: async () => 'smoke' } }],\n";

export function bindSmokeSignIn(appModulePath: string, runtime: 'package' | 'vendored'): void {
	const src = fs.readFileSync(appModulePath, 'utf8');
	const signedIn = src.replace('\n})\nexport class AppModule', `\n${SMOKE_SIGN_IN}})\nexport class AppModule`);
	if (signedIn === src) throw new Error(`could not bind a sign-in in ${appModulePath} — the init template drifted`);
	const constants = runtime === 'package' ? '@pattern-stack/codegen/runtime' : '@shared';
	fs.writeFileSync(appModulePath, `import { AUTH_USER_CONTEXT } from '${constants}/constants/tokens';\n${signedIn}`);
}
