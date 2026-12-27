/**
 * Which entities `createApp` refuses to serve with nobody to ask who is asking (ACCESS-2c-2): every one a request can reach by
 * a way in the project generates, because each of them needs a permission.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadProjectApiContext } from '../../../derived/api/project';
import { planComposition } from '../../../emitters/composition/emit-composition';
import type { WayIn } from '../../../schema/expose';

const ROOT = '/app/src';
const TITLE = 'fields:\n  title:\n    type: string\n    required: true\n';

function httpFile(yamls: Record<string, string>, waysIn: WayIn[]): string {
	const entitiesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'http-requester-'));
	for (const [name, yaml] of Object.entries(yamls)) fs.writeFileSync(path.join(entitiesDir, `${name}.yaml`), yaml);
	const files = planComposition({
		relations: loadProjectApiContext(ROOT, null, {
			entitiesDir,
			junctionsDir: '/nonexistent/junctions',
		}).relations,
		modulesDir: `${ROOT}/modules`,
		generatedDir: `${ROOT}/generated`,
		drizzleTypeImport: '@shared/types/drizzle',
		commandsImport: '@shared/commands',
		runtimeImport: (module: string) => `@shared/${module}`,
		waysIn,
		openApiImport: '@shared/openapi',
		banner: '// @generated',
		access: { source: 'config', coreImport: '@shared/access/index' },
		http: { name: 'hono', runtimeImport: '@shared/http/hono', requesterImport: '@shared/requester' },
		dryRun: true,
	});
	return files.find((f) => f.path.endsWith('/generated/http.ts'))!.content;
}

const routed = (yamls: Record<string, string>, waysIn: WayIn[] = ['rest']) =>
	/assertSignIn\(options\?\.requester, \{ routed: \[([^\]]*)\] \}\)/.exec(httpFile(yamls, waysIn))?.[1];
const entity = (name: string, plural: string, rest = '', head = '') => `entity:\n  name: ${name}\n  plural: ${plural}\n${head}${rest}\n${TITLE}`;

describe("the entities createApp can't serve without a requester", () => {
	const set = {
		bulletin: entity('bulletin', 'bulletins'),
		task: entity('task', 'tasks', 'tenant_scoped: true\n'),
		draft: entity('draft', 'drafts', 'behaviors:\n  - user_tracking\n'),
		secret: entity('secret', 'secrets', 'api: false\ntenant_scoped: true\n'),
		silent: entity('silent', 'silents', 'generate:\n  commands: false\n'),
	};

	it('names each one with a way in, whether its rows depend on who is asking or not', () => {
		expect(routed(set)).toBe("'bulletin', 'draft', 'task'");
	});

	it('names one only tRPC reaches when the project has tRPC', () => {
		const called = entity('called', 'calleds', '', '  expose: [trpc]\n');
		expect(routed({ ...set, called }, ['rest', 'trpc'])).toBe("'bulletin', 'called', 'draft', 'task'");
	});

	it('names none with no way in: that app starts with no sign-in', () => {
		expect(routed({ secret: set.secret, silent: set.silent })).toBe('');
	});
});
