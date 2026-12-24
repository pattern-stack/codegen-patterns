/**
 * The sync derivation over a definition set, through the CLI's own input path: the set is written as YAML into a
 * scratch project and read back by `loadContext` and `projectSync`, so a test derives what `codegen project sync` would.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'yaml';

import { loadContext } from '../../../cli/shared/context';
import { projectSync } from '../../../cli/shared/project-sync';
import type { ProjectSync } from '../../../derived/sync';

export type Doc = Record<string, unknown>;

export async function syncOf(entities: Doc[], config: Doc = {}, junctions: [string, string][] = [], relationships: Doc[] = []): Promise<ProjectSync> {
	const dir = mkdtempSync(join(tmpdir(), 'sync-set-'));
	try {
		mkdirSync(join(dir, 'entities'));
		mkdirSync(join(dir, 'junctions'));
		for (const between of junctions) writeFileSync(join(dir, 'junctions', `${between.join('_')}.yaml`), yaml.stringify({ pattern: 'Junction', between }));
		mkdirSync(join(dir, 'relationships'));
		for (const relationship of relationships) writeFileSync(join(dir, 'relationships', `${relationship.name}.yaml`), yaml.stringify({ relationship }));
		writeFileSync(join(dir, 'codegen.config.yaml'), yaml.stringify({ paths: { entities: 'entities' }, ...config }));
		for (const doc of entities) writeFileSync(join(dir, 'entities', `${(doc.entity as { name: string }).name}.yaml`), yaml.stringify(doc));
		return await projectSync(await loadContext({ cwd: dir, skipDetection: true }));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** A plain entity with one field. */
export const entity = (name: string, block: Doc = {}, extra: Doc = {}): Doc => ({
	entity: { name, plural: `${name}s`, ...block },
	fields: { name: { type: 'string', required: true } },
	...extra,
});

/** A part of `owner`. */
export const partOf = (name: string, owner: string, block: Doc = {}, extra: Doc = {}): Doc =>
	entity(name, block, { relationships: { [owner]: { type: 'part_of', target: owner, foreign_key: `${owner}_id`, inverse: `${name}s` } }, ...extra });

/** A base with one kind for each of `kinds`. */
export const baseOf = (name: string, kinds: string[], block: Doc = {}, extra: Doc = {}): Doc =>
	entity(name, block, { discriminator: 'kind', fields: { kind: { type: 'enum', choices: kinds, required: true } }, ...extra });

export const kindOf = (name: string, base: string, block: Doc = {}, extra: Doc = {}): Doc => entity(name, block, { inherits: base, ...extra });

/** `from` refers to `to`. */
export const refersTo = (name: string, to: string, block: Doc = {}, extra: Doc = {}): Doc =>
	entity(name, block, { relationships: { [to]: { type: 'belongs_to', target: to, foreign_key: `${to}_id` } }, ...extra });

/** A project that emits a frontend, and says how an entity with no `sync:` of its own syncs. */
export const withFrontend = (mode: 'api' | 'electric' = 'electric'): Doc => ({ generate: { frontend: true }, frontend: { sync: { mode } } });
