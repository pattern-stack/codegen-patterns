/**
 * Render a render-matrix case's entities through the real backend templates, in-process — the way
 * `src/__tests__/backend/eav-templates.test.ts` does: `buildBackendLocals` plus the locals `prompt.js` owns, then
 * `ejs.render` over each template body. Each template's own front matter decides whether it is written (`to:`
 * rendering to `null`, or `skip_if:` rendering to `true`), as hygen does.
 *
 * The result is a path → text map of what `entity new` would write for those entities.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ejs from 'ejs';

import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { entityLookupFrom } from '../../../templates/_shared/entity-naming.mjs';
import { runtimeImportLocals } from '../../config/runtime-mode.mjs';
import { DEFAULT_CODEGEN_CONFIG } from '../../config/project-config';
import type { EntityApiSurface } from '../../derived/api/types';
import { deriveWriteEventPayloads, entityEventPayloads } from '../../derived/events/write-payload';
import type { TimeValue } from '../../schema/field-time';
import { deriveRoleRelationships } from '../../roles/derive';
import { PROJECT_CONFIG_LOCALS } from '../backend/_entity-lookup';
import type { DefinitionSet } from './_inputs';
import { REPO_ROOT } from './_inputs';

const BACKEND_TEMPLATES = join(REPO_ROOT, 'templates/entity/new/backend');

/** The templates that emit an entity's API surface: repository, service, controllers, use cases. */
const SURFACE_TEMPLATES = [
	'repository.ejs.t',
	'service.ejs.t',
	'controller.ejs.t',
	'search-controller.ejs.t',
	...readdirSync(join(BACKEND_TEMPLATES, 'use-cases'))
		.filter((f) => f.endsWith('.ejs.t'))
		.sort()
		.map((f) => `use-cases/${f}`),
];

/** The module tree root a render writes under — the schema default, as a project with no config would. */
export const RENDER_MODULES_DIR = DEFAULT_CODEGEN_CONFIG.paths.modules_dir;

interface Template {
	front: Record<string, string>;
	body: string;
}

function readTemplate(rel: string): Template {
	const source = readFileSync(join(BACKEND_TEMPLATES, rel), 'utf-8');
	const lines = source.split('\n');
	const end = lines.indexOf('---', 1);
	if (lines[0] !== '---' || end === -1) throw new Error(`${rel}: no front matter`);
	const front: Record<string, string> = {};
	for (const line of lines.slice(1, end)) {
		const m = /^(\w+):\s*(.*)$/.exec(line);
		if (m) front[m[1]!] = m[2]!.replace(/^"(.*)"$/, '$1');
	}
	return { front, body: lines.slice(end + 1).join('\n') };
}

/** The locals `templates/entity/new/prompt.js` owns, for a project with no `events/` directory and no detection. */
function promptLocals(set: DefinitionSet): Record<string, unknown> {
	return {
		generatedBanner: '',
		generatedSqlBanner: '',
		runtimeMode: 'vendored',
		...runtimeImportLocals('vendored'),
		hasDetection: false,
		detectionConfigsLiteral: '{}',
		...PROJECT_CONFIG_LOCALS,
		modulesDir: RENDER_MODULES_DIR,
		// The documents too: a family member reads its base's discriminator and natural key across the set.
		entityLookup: entityLookupFrom(
			set.entities.map((d) => d.entity),
			{ definitions: set.entities },
		),
		junctions: set.junctions,
	};
}

/** The payloads `prompt.js` derives from the built locals: the entity's own `events:` block declares them. */
function writeEventPayloads(definition: DefinitionSet['entities'][number], locals: Record<string, unknown>): Record<string, unknown> {
	return deriveWriteEventPayloads({
		entity: definition.entity.name,
		publishes: (locals.apiSurface as EntityApiSurface).service.publishes,
		declared: entityEventPayloads((definition as { events?: Parameters<typeof entityEventPayloads>[0] }).events),
		columns: new Map(locals.rowColumns as [string, TimeValue | null][]),
	});
}

/** `buildBackendLocals` for one entity of `set`, exactly as the render goldens build it (TGT-2a's DDL reads these). */
export function backendLocalsFor(
	set: DefinitionSet,
	name: string,
	/** Prompt locals to replace, e.g. `target` for a pattern-stack wiring render. */
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	const raw = set.entities.find((d) => d.entity.name === name);
	if (!raw) throw new Error(`render: '${name}' is not in the set`);
	const definition = structuredClone(raw) as typeof raw;
	if (definition.roles) {
		definition.relationships = { ...(definition.relationships ?? {}), ...deriveRoleRelationships(definition.roles) };
	}
	const built = buildBackendLocals(definition, { ...promptLocals(set), ...overrides }) as Record<string, unknown>;
	return { ...built, writeEventPayloads: writeEventPayloads(definition, built) };
}

/** Render `entities` of `set` through the surface templates, or those of them named; path → text. `overrides` as `backendLocalsFor` takes them. */
export function renderEntities(
	set: DefinitionSet,
	entities: readonly string[],
	overrides: Record<string, unknown> = {},
	surfaceTemplates: readonly string[] = SURFACE_TEMPLATES,
): Map<string, string> {
	const files = new Map<string, string>();
	const base = { ...promptLocals(set), ...overrides };
	const templates = surfaceTemplates.map((rel) => ({ rel, ...readTemplate(rel) }));
	for (const name of entities) {
		const raw = set.entities.find((d) => d.entity.name === name);
		if (!raw) throw new Error(`render: '${name}' is not in the set`);
		// prompt.js merges a `cardinality: one` role into relationships before the backend extension runs.
		const definition = structuredClone(raw) as typeof raw;
		if (definition.roles) {
			definition.relationships = { ...(definition.relationships ?? {}), ...deriveRoleRelationships(definition.roles) };
		}
		const built = buildBackendLocals(definition, base) as Record<string, unknown>;
		const locals = { ...built, writeEventPayloads: writeEventPayloads(definition, built) };
		for (const t of templates) {
			const to = ejs.render(t.front.to ?? '', locals).trim();
			if (to === '' || to === 'null' || to === 'undefined') continue;
			if (t.front.skip_if !== undefined && ejs.render(t.front.skip_if, locals).trim() === 'true') continue;
			files.set(to, ejs.render(t.body, locals, { rmWhitespace: false }));
		}
	}
	return files;
}

/** Every `*.ejs.t` under the backend templates, recursively, as `/`-separated paths relative to it, sorted. */
function allBackendTemplates(): string[] {
	return (readdirSync(BACKEND_TEMPLATES, { recursive: true }) as string[])
		.map((f) => f.split('\\').join('/'))
		.filter((f) => f.endsWith('.ejs.t'))
		.sort();
}

/**
 * Render `entities` of `set` through EVERY backend template (entity, module, index, DTOs, composed base,
 * integration source, and the surface templates); path → text. The byte goldens (B1) pin this; the parity
 * gate keeps reading `renderEntities`. `overrides` replaces prompt locals, e.g. `target` for a pattern-stack render.
 */
export function renderAllBackendFiles(set: DefinitionSet, entities: readonly string[], overrides: Record<string, unknown> = {}): Map<string, string> {
	const files = new Map<string, string>();
	const base = { ...promptLocals(set), ...overrides };
	const templates = allBackendTemplates().map((rel) => ({ rel, ...readTemplate(rel) }));
	for (const name of entities) {
		const raw = set.entities.find((d) => d.entity.name === name);
		if (!raw) throw new Error(`render: '${name}' is not in the set`);
		// prompt.js merges a `cardinality: one` role into relationships before the backend extension runs.
		const definition = structuredClone(raw) as typeof raw;
		if (definition.roles) {
			definition.relationships = { ...(definition.relationships ?? {}), ...deriveRoleRelationships(definition.roles) };
		}
		const built = buildBackendLocals(definition, base) as Record<string, unknown>;
		const locals = { ...built, writeEventPayloads: writeEventPayloads(definition, built) };
		for (const t of templates) {
			const to = ejs.render(t.front.to ?? '', locals).trim();
			if (to === '' || to === 'null' || to === 'undefined') continue;
			if (t.front.skip_if !== undefined && ejs.render(t.front.skip_if, locals).trim() === 'true') continue;
			if (files.has(to)) throw new Error(`render: two templates write ${to}`);
			files.set(to, ejs.render(t.body, locals, { rmWhitespace: false }));
		}
	}
	return files;
}
