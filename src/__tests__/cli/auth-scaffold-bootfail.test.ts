/**
 * ADR-043 §4 — what a new project's `main.ts` and `worker.ts` have about who is asking: no line that does anything, in either
 * runtime mode. The generated `AccessModule` refuses to serve when nobody could sign in (`init-fresh-app.test.ts`).
 */
import 'reflect-metadata';
import { describe, test, expect } from 'bun:test';
import { mainTsContent } from '../../cli/shared/init-scaffold.js';
import { AuthConfigSchema } from '../../schema/codegen-config.schema.js';
import { parseCodegenConfig } from '../../config/project-config.js';
import { projectLayout } from '../../cli/shared/project-layout.js';

const LAYOUT = projectLayout('/p', null);

describe("who is asking, in a new project's own files (ADR-043)", () => {
	test.each(['package', 'vendored'] as const)('%s: main.ts says what to bind, before it listens, and checks nothing itself', (mode) => {
		const main = mainTsContent(mode, LAYOUT);
		expect(main).not.toMatch(/assertSignIn|nest-access/);
		expect(main.indexOf('an IUserContext under AUTH_USER_CONTEXT')).toBeGreaterThan(0);
		expect(main.indexOf('an IUserContext under AUTH_USER_CONTEXT')).toBeLessThan(main.indexOf('app.listen'));
	});

	test('nothing of the old boundary is left in either: it comes with the generated modules (ACCESS-2b-2)', () => {
		for (const mode of ['package', 'vendored'] as const) {
			expect(mainTsContent(mode, LAYOUT)).not.toMatch(/installRequesterContext|resolveUserContext|authConfig|devAllowAnonymous/);
		}
	});
});

describe('the auth: block', () => {
	test('has no development switch: writing it is an unknown-key error that names it (ACCESS-2b-2)', () => {
		expect(AuthConfigSchema.parse(undefined)).toEqual({});
		expect(() => parseCodegenConfig({ auth: { devAllowAnonymous: true } }, 'codegen.config.yaml')).toThrow(/codegen\.config\.yaml[^]*devAllowAnonymous/);
	});
});
