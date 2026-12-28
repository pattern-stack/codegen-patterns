/**
 * The access derivation over a definition set, through the CLI's own input path: the set is written as YAML into a
 * scratch project and read back by `loadProjectApiContext`, so a test derives what `codegen project access` would.
 * The config blocks go through their schemas, so defaults apply as they do for a real `codegen.config.yaml`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'yaml';

import { deriveProjectAccess, type LinkAsk, type OutsideActions, type OwnWorkInput, type ProjectAccess } from '../../../derived/access';
import { deriveProjectApiSurface, loadProjectApiContext } from '../../../derived/api/project';
import { AccessConfigSchema, ContextsConfigSchema } from '../../../schema/codegen-config.schema';

export type Doc = Record<string, unknown>;

export interface AccessSetConfig {
	access?: unknown;
	contexts?: unknown;
	/** What the project starts by itself. Left out: nothing is installed. */
	ownWork?: OwnWorkInput;
	/** The live feeds, as the sync derivation names them. */
	feeds?: { id: string; readPermissions: LinkAsk[] }[];
	/** What can be called and has no permission. */
	outside?: OutsideActions[];
}

export function accessOf(entities: Doc[], config: AccessSetConfig = {}, junctions: Doc[] = []): ProjectAccess {
	const dir = mkdtempSync(join(tmpdir(), 'access-set-'));
	try {
		mkdirSync(join(dir, 'entities'));
		mkdirSync(join(dir, 'junctions'));
		for (const doc of entities) writeFileSync(join(dir, 'entities', `${(doc.entity as { name: string }).name}.yaml`), yaml.stringify(doc));
		for (const doc of junctions) writeFileSync(join(dir, 'junctions', `${(doc.between as string[]).join('_')}.yaml`), yaml.stringify(doc));
		const api = loadProjectApiContext(dir, null, { junctionsDir: join(dir, 'junctions') });
		return deriveProjectAccess({
			surface: deriveProjectApiSurface(api),
			relations: api.relations,
			feeds: config.feeds ?? [],
			outside: config.outside ?? [],
			ownWork: config.ownWork ?? { installed: new Set(), namesItsTenant: { events: false, integration: false }, ownEventsTable: false },
			config: {
				...(config.access !== undefined ? { access: AccessConfigSchema.parse(config.access) } : {}),
				...(config.contexts !== undefined ? { contexts: ContextsConfigSchema.parse(config.contexts) } : {}),
			},
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** A plain entity with one field. */
export const entity = (name: string, extra: Doc = {}, block: Doc = {}): Doc => ({
	entity: { name, plural: `${name}s`, ...block },
	fields: { name: { type: 'string', required: true } },
	...extra,
});

/** A part of `owner`, the owner's edge named `inverse`. */
export const partOf = (name: string, owner: string, inverse: string, extra: Doc = {}, block: Doc = {}): Doc =>
	entity(name, { relationships: { [owner]: { type: 'part_of', target: owner, foreign_key: `${owner}_id`, inverse } }, ...extra }, block);

/** A junction between two entities. */
export const junction = (a: string, b: string): Doc => ({ pattern: 'Junction', between: [a, b] });

export const names = (access: ProjectAccess): string[] => access.catalog.permissions.map((p) => p.name);

/** One role that is granted `lines`: enough config for a test about something else. */
export const oneRole = (grants: unknown[], extra: Doc = {}): Doc => ({
	roles: { member: { about: 'Does the work.', grants } },
	...extra,
});

export const messages = (access: ProjectAccess, rule?: ProjectAccess['issues'][number]['rule']): string[] =>
	access.issues.filter((i) => rule === undefined || i.rule === rule).map((i) => `${i.at}: ${i.message}`);
