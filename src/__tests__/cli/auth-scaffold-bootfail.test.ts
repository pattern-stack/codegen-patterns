/**
 * ADR-043 §4 — where a new project says that nobody could sign in: the HTTP entrypoint (`main.ts`), and only there.
 *   - package mode: `assertSignIn(app)` before `app.listen`;
 *   - vendored mode: the hint, pointing at `project upgrade-auth`, which writes the same line;
 *   - never the jobs worker, which imports AppModule whole and serves nothing.
 */
import 'reflect-metadata';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test, expect } from 'bun:test';
import { mainTsContent } from '../../cli/shared/init-scaffold.js';
import { AuthConfigSchema } from '../../schema/codegen-config.schema.js';
import { parseCodegenConfig } from '../../config/project-config.js';
import { projectLayout } from '../../cli/shared/project-layout.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const LAYOUT = projectLayout('/p', null);

describe('the sign-in check in main.ts (ADR-043)', () => {
	test('package mode refuses to serve with no sign-in, before it listens', () => {
		const main = mainTsContent('package', LAYOUT);
		expect(main).toContain("import { assertSignIn } from '@pattern-stack/codegen/runtime/nest-access.module';");
		expect(main).toContain('\n  assertSignIn(app);\n');
		expect(main.indexOf('assertSignIn(app)')).toBeLessThan(main.indexOf('app.listen'));
	});

	test('vendored mode says who is answered with no sign-in, and how to change it', () => {
		const main = mainTsContent('vendored', LAYOUT);
		expect(main).not.toContain("from './shared/nest-access.module'");
		expect(main).not.toMatch(/^\s*assertSignIn/m);
		expect(main).toContain('its generated routes answer 401, and its own answer everybody');
		expect(main).toContain('project upgrade-auth');
	});

	test('nothing of the old boundary is left in either: it comes with the generated modules (ACCESS-2b-2)', () => {
		for (const mode of ['package', 'vendored'] as const) {
			expect(mainTsContent(mode, LAYOUT)).not.toMatch(/installRequesterContext|resolveUserContext|authConfig|devAllowAnonymous/);
		}
	});

	test('the jobs worker template never carries the check', () => {
		const worker = fs.readFileSync(path.join(REPO_ROOT, 'templates', 'subsystem', 'jobs', 'worker.ejs.t'), 'utf-8');
		expect(worker).not.toContain('assertSignIn');
	});
});

describe('the auth: block', () => {
	test('has no development switch: writing it is an unknown-key error that names it (ACCESS-2b-2)', () => {
		expect(AuthConfigSchema.parse(undefined)).toEqual({});
		expect(() => parseCodegenConfig({ auth: { devAllowAnonymous: true } }, 'codegen.config.yaml')).toThrow(/codegen\.config\.yaml[^]*devAllowAnonymous/);
	});
});
