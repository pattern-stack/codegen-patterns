/**
 * `POST /api/relationships` (preview) and `PUT /api/relationships` (write)
 * — STUDIO-0, #698.
 *
 * These endpoints author YAML; they do not generate code. Adding a link in
 * Studio edits the definition files, and the user then clicks Generate, which
 * runs the real CLI over them. Keeping the two apart is what lets the preview
 * be an honest dry run: it renders the exact post-edit content of every file
 * the write would touch, and touches nothing.
 *
 * Which files each kind writes:
 *   belongs_to / has_one  → the FROM entity YAML (+ the TO entity YAML when
 *                           `options.inverse` asks for the reverse accessor)
 *   has_many              → the FROM entity YAML
 *   many_to_many          → a new link entity, `entities/<from>_<to>.yaml`
 *   inherits              → the FROM (child) entity YAML's top-level `inherits:`
 *
 * Existing files are edited through `yaml`'s Document API, not re-serialized
 * from a parsed object, so comments and key order in the rest of the file
 * survive an edit made from the browser.
 */

import fs from 'node:fs';
import path from 'node:path';
import pluralize from 'pluralize';
import { configOrDefaults, loadProjectConfig } from '../../config/project-config.js';
import { sqlTableName } from '../../config/table-naming.js';
import { exposure, waysInOf } from '../../derived/api/exposure.js';
import { whoseRows, type WhoseRows } from '../../derived/links.js';
import { linkFeed } from '../../derived/sync/link.js';
import { asksForFeed, projectSyncMode } from '../../derived/sync/mode.js';
import { getPattern } from '../../patterns/registry.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { discriminatorKindsOf } from '../../schema/inheritance.js';
import { RELATIONSHIP_KINDS } from '../../schema/relationship-kinds.js';
import { USER_COLUMN } from '../../schema/user-column.js';
import { projectWaysIn } from '../../targets/ways-in.js';
import { Document, parseDocument, stringify as stringifyYaml } from 'yaml';

import type {
	RelationshipKind,
	RelationshipOptions,
	RelationshipPreviewFile,
	RelationshipRequest,
} from '../shared/api.js';
import { definitionDirs, listFiles, validateContent } from './files.js';
import { realProjectDir, resolveProjectPath, toProjectRelative } from './paths.js';

export class RelationshipRequestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'RelationshipRequestError';
	}
}

const KINDS: RelationshipKind[] = ['belongs_to', 'part_of', 'version_of', 'has_many', 'has_one', 'many_to_many', 'inherits'];

/** Validate and normalize the request body. Throws on anything unusable. */
export function parseRelationshipRequest(body: unknown): RelationshipRequest {
	if (!body || typeof body !== 'object') {
		throw new RelationshipRequestError('body must be a JSON object');
	}
	const b = body as Record<string, unknown>;
	// Reject unknown top-level keys rather than ignoring them: a misspelled
	// `kinds:` or `options` nested one level too deep would otherwise be
	// silently dropped and the caller would get a preview of something it did
	// not ask for.
	const KNOWN = ['from', 'to', 'kind', 'options'];
	const unknown = Object.keys(b).filter((k) => !KNOWN.includes(k));
	if (unknown.length > 0) {
		throw new RelationshipRequestError(
			`unknown key${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `'${k}'`).join(', ')} — expected ${KNOWN.join(', ')}`,
		);
	}
	const from = b.from;
	const to = b.to;
	const kind = b.kind;
	if (typeof from !== 'string' || from.length === 0) {
		throw new RelationshipRequestError('`from` is required');
	}
	if (typeof to !== 'string' || to.length === 0) {
		throw new RelationshipRequestError('`to` is required');
	}
	if (typeof kind !== 'string' || !KINDS.includes(kind as RelationshipKind)) {
		throw new RelationshipRequestError(`\`kind\` must be one of ${KINDS.join(', ')}`);
	}
	const options = (b.options ?? {}) as RelationshipOptions;
	if (typeof options !== 'object' || options === null || Array.isArray(options)) {
		throw new RelationshipRequestError('`options` must be an object');
	}
	return { from, to, kind: kind as RelationshipKind, options };
}

/** The entity YAML defining `name`, or null when the project has none. */
function entityFile(projectDir: string, name: string): string | null {
	const match = listFiles(projectDir).find((f) => f.kind === 'entity' && f.name === name);
	return match ? resolveProjectPath(projectDir, match.path) : null;
}

function requireEntityFile(projectDir: string, name: string): string {
	const file = entityFile(projectDir, name);
	if (!file) {
		throw new RelationshipRequestError(`No entity named '${name}' in this project`);
	}
	return file;
}

/** `account` → `account_id`. The FK column convention entity YAML uses. */
function foreignKeyFor(target: string): string {
	return `${target}_id`;
}

/**
 * Add one relationship to an entity document, in place.
 *
 * Returns false when a relationship of that name already exists — Studio
 * refuses to silently redefine an authored link.
 */
function addRelationship(
	doc: Document,
	relName: string,
	value: Record<string, unknown>,
): boolean {
	if (!doc.has('entity')) {
		throw new RelationshipRequestError('entity YAML has no top-level `entity:` key');
	}
	// `relationships:` is a TOP-LEVEL sibling of `entity:`, not a key inside it
	// (EntityDefinitionSchema).
	const existing = doc.getIn(['relationships', relName]);
	if (existing !== undefined) return false;
	doc.setIn(['relationships', relName], doc.createNode(value));
	return true;
}

function editedEntity(
	projectDir: string,
	entityName: string,
	relName: string,
	value: Record<string, unknown>,
): RelationshipPreviewFile {
	const file = requireEntityFile(projectDir, entityName);
	const doc = parseDocument(fs.readFileSync(file, 'utf-8'));
	if (doc.errors.length > 0) {
		throw new RelationshipRequestError(
			`${toProjectRelative(projectDir, file)} is not valid YAML: ${doc.errors[0].message}`,
		);
	}
	if (!addRelationship(doc, relName, value)) {
		throw new RelationshipRequestError(
			`'${entityName}' already declares a relationship named '${relName}'`,
		);
	}
	const content = doc.toString();
	// A preview must never propose a file the PUT would reject: run the same
	// schema the file surface runs, and fail here with the reason.
	const outcome = validateContent('entity', content);
	if (!outcome.ok) {
		throw new RelationshipRequestError(
			`the resulting ${entityName} YAML would be invalid: ${outcome.issues[0].message}`,
		);
	}
	return { path: toProjectRelative(projectDir, file), content };
}

/**
 * The base's discriminator field name and its kinds — `discriminatorKindsOf`, the generator's own resolver
 * (`src/schema/inheritance.ts`: literal `choices:`, or one hop of `choices_of: <entity>.<field>`), fed the base's
 * file and, for a `choices_of`, its owner's. `discriminator` is null for a base that declares none; `kinds` is null
 * when any will do (`children_add_choices`: the child brings its own) or they do not resolve (the generator's own
 * validation then speaks). There is no second reading of `choices_of`
 * here (RFC-0006 S6 R2).
 */
function baseKinds(
	projectDir: string,
	baseFile: string,
): { discriminator: string | null; kinds: string[] | null } {
	const base = parseDocument(fs.readFileSync(baseFile, 'utf-8')).toJSON() as Record<string, unknown> | null;
	const discriminator = base?.discriminator;
	if (!base || typeof discriminator !== 'string') return { discriminator: null, kinds: null };
	const definitions: Record<string, unknown>[] = [base];
	const field = (base.fields as Record<string, { choices_of?: unknown; children_add_choices?: unknown } | undefined> | undefined)?.[discriminator];
	if (field?.children_add_choices === true) return { discriminator, kinds: null };
	if (typeof field?.choices_of === 'string') {
		const ownerFile = entityFile(projectDir, field.choices_of.split('.')[0] ?? '');
		if (ownerFile) {
			const owner = parseDocument(fs.readFileSync(ownerFile, 'utf-8')).toJSON() as Record<string, unknown> | null;
			if (owner) definitions.push(owner);
		}
	}
	const kinds = discriminatorKindsOf(
		base as Parameters<typeof discriminatorKindsOf>[0],
		definitions as unknown as Parameters<typeof discriminatorKindsOf>[1],
	);
	return { discriminator, kinds };
}

/**
 * `inherits:` on the CHILD (`from`), naming the base (`to`) — RFC-0006. It is a key of
 * the entity, not an entry of `relationships:`, so it does not go through
 * `addRelationship`. The short form when the kind value is the entity's own name; the
 * long form `{ base, as }` when `options.as` says otherwise. The single-file schema is the
 * judge (a child that declares its own `timestamps` is refused here, as it would be on a PUT).
 */
function inheritsEdit(
	projectDir: string,
	req: RelationshipRequest,
): RelationshipPreviewFile {
	if (req.from === req.to) {
		throw new RelationshipRequestError(`'${req.from}' cannot inherit itself`);
	}
	const baseFile = requireEntityFile(projectDir, req.to);
	const file = requireEntityFile(projectDir, req.from);
	const doc = parseDocument(fs.readFileSync(file, 'utf-8'));
	if (doc.errors.length > 0) {
		throw new RelationshipRequestError(
			`${toProjectRelative(projectDir, file)} is not valid YAML: ${doc.errors[0].message}`,
		);
	}
	if (doc.has('inherits')) {
		throw new RelationshipRequestError(`'${req.from}' already declares \`inherits:\``);
	}
	const as = req.options?.as?.trim();
	// The kind this child will be: `as`, else its own name. The base must list it (R1), so refuse here, naming the base,
	// rather than propose a file that fails at generation.
	const kind = as || req.from;
	const { discriminator, kinds } = baseKinds(projectDir, baseFile);
	if (discriminator === null) {
		throw new RelationshipRequestError(
			`'${req.to}' declares no \`discriminator:\`, so it cannot be inherited — add \`discriminator: <enum field>\` to ${toProjectRelative(projectDir, baseFile)} first`,
		);
	}
	if (kinds !== null && !kinds.includes(kind)) {
		throw new RelationshipRequestError(
			`'${req.to}' does not list '${kind}' among its kinds (${discriminator}: ${kinds.join(', ')})${as ? '' : " — set `as` to one of them, or add it to the base's choices"}`,
		);
	}
	const value = as && as !== req.from ? { base: req.to, as } : req.to;
	// `doc.setIn` APPENDS the key at the end of the mapping (after `fields:`, `relationships:`, …), which is where it lands;
	// the schema is key-order-free. The edit keeps every comment and the file's other keys where they were.
	doc.setIn(['inherits'], doc.createNode(value));
	const content = doc.toString();
	const outcome = validateContent('entity', content);
	if (!outcome.ok) {
		throw new RelationshipRequestError(
			`the resulting ${req.from} YAML would be invalid: ${outcome.issues[0].message}`,
		);
	}
	return { path: toProjectRelative(projectDir, file), content };
}

/**
 * The project's entities as written, by name, for the readers that take a definition's raw YAML. A pattern Studio hasn't
 * loaded (an app's own) is left out: the scope refuses one it doesn't know, and generation, which loads them, warns when the
 * link should have followed it.
 */
function readEntities(projectDir: string): Map<string, EntityDefinition> {
	const files = listFiles(projectDir).filter((f) => f.kind === 'entity');
	return new Map(
		files.flatMap((f) => {
			const def = parseDocument(fs.readFileSync(resolveProjectPath(projectDir, f.path), 'utf-8')).toJSON() as EntityDefinition | null;
			return def?.entity?.name === f.name ? [[f.name, withKnownPatterns(def)] as const] : [];
		}),
	);
}

function withKnownPatterns(def: EntityDefinition): EntityDefinition {
	const { pattern, patterns, ...entity } = def.entity;
	const known = [pattern, ...(patterns ?? [])].filter((p): p is string => p !== undefined && getPattern(p) !== undefined);
	return { ...def, entity: { ...entity, ...(known.length > 0 ? { patterns: known } : {}) } as EntityDefinition['entity'] };
}

/** What Postgres keeps of a name, and so the most the schema takes for `unique_indexes: [{ name }]`. */
const INDEX_NAME_MAX_BYTES = 63;

/**
 * The link entity for a `many_to_many` (PART-3, ADR-048 §5): two `belongs_to`, and the pair as its natural key. Making
 * one side the owner (`part_of`) is the author's edit: the form does not ask which side manages the link.
 *
 * A link says which rows of its ends belong together, so it is never read by more people than they are, nor by another
 * way: it is tenant-scoped when either end is, one user's when either end is, no live feed unless both ends are one, and
 * hidden from a way in when an end is (its reads carry their references, so generation would refuse it).
 *
 * One user's link fills `user_id` with whoever makes it. So a user the row is linked to can't be on that column: that end is
 * `with_user`, or the request could not say whom.
 *
 * The natural key always carries a `name:`. Its index can hold four columns, and the derived name then passes Postgres's
 * 63 bytes on ordinary entity names, which only `entity new` would report.
 */
function linkEntityFile(projectDir: string, req: RelationshipRequest): RelationshipPreviewFile {
	const self = req.from === req.to;
	const name = req.options?.through ?? (self ? `${req.from}_link` : `${req.from}_${req.to}`);
	// Entities and junctions share one namespace, and a file can sit in any subfolder: look the name up, not the path.
	const holder = listFiles(projectDir).find((f) => (f.kind === 'entity' || f.kind === 'junction') && f.name === name);
	if (holder) {
		throw new RelationshipRequestError(`'${name}' is taken by ${holder.path} — edit that file, or name the link with \`through\``);
	}

	const config = configOrDefaults(loadProjectConfig(realProjectDir(projectDir)));
	const projectColumn = config.tenancy.column;
	const tablePrefix = config.tables.prefix;
	for (const end of [req.from, req.to]) requireEntityFile(projectDir, end);
	const definitions = readEntities(projectDir);
	const [fromRows, toRows] = [req.from, req.to].map((end) => {
		try {
			return whoseRows(end, { definitions, tenancyColumn: projectColumn, tablePrefix });
		} catch (err) {
			// The end's own YAML is at fault (an owner that isn't there, a tenant column of another type): say which.
			throw new RelationshipRequestError(`'${end}' can't be linked yet: ${err instanceof Error ? err.message : String(err)}`);
		}
	}) as [WhoseRows, WhoseRows];
	const tenantColumn = fromRows.tenantColumn ?? toRows.tenantColumn;
	const oneUsers = fromRows.oneUsers || toRows.oneUsers;

	const taken = (target: string) => oneUsers && foreignKeyFor(target) === USER_COLUMN;
	const ends = self
		? [`from_${req.from}`, `to_${req.to}`].map((relation) => ({ relation, target: req.from }))
		: [req.from, req.to].map((target) => ({ relation: taken(target) ? `with_${target}` : target, target }));
	const keys = ends.map((end) => foreignKeyFor(end.relation));
	const types = req.options?.types ?? [];
	const plural = pluralize(name);

	// Under `frontend.sync.mode: electric` a new entity syncs unless it says otherwise, and generation refuses one that
	// syncs beside an end that doesn't. The rule is the junction's: live exactly when both ends are.
	const mode = projectSyncMode(config);
	const { live } = linkFeed([req.from, req.to], (end) => asksForFeed(definitions.get(end)!, mode));
	// An end with no way in at all (`api: false`) is left out of every read, so it closes nothing.
	const read = [req.from, req.to].map((end) => definitions.get(end)!).filter((end) => waysInOf(end).length > 0);
	const generated = projectWaysIn(config);
	const open = generated.filter((way) => read.every((end) => exposure(end, way).exposed));

	const index = `${sqlTableName({ name, plural }, config.tables.prefix)}_pair_uniq`;
	if (Buffer.byteLength(index) > INDEX_NAME_MAX_BYTES) {
		throw new RelationshipRequestError(
			`'${name}' is too long a name for a link: its index, '${index}', passes the ${INDEX_NAME_MAX_BYTES} bytes Postgres keeps of a name. Name the link with \`through\``,
		);
	}

	const link = {
		entity: {
			name,
			plural,
			...(mode === 'electric' && !live ? { sync: 'api' } : {}),
			...(open.length > 0 && open.length < generated.length ? { expose: open } : {}),
		},
		// `expose:` with nothing in it is refused: this is how an entity says it has no way in.
		...(generated.length > 0 && open.length === 0 ? { api: false } : {}),
		...(tenantColumn === null ? {} : { tenant_scoped: tenantColumn === projectColumn ? true : { column: tenantColumn } }),
		behaviors: ['timestamps', ...(oneUsers ? ['user_tracking'] : [])],
		// Required by the schema, so written even when the link has nothing of its own.
		fields: {
			// An end that IS the tenant already holds the tenant column, as its key.
			...(tenantColumn !== null && !keys.includes(tenantColumn) ? { [tenantColumn]: { type: 'uuid', required: true } } : {}),
			...(types.length > 0 ? { type: { type: 'enum', choices: types, required: true } } : {}),
		},
		relationships: Object.fromEntries(
			ends.map((end, i) => [end.relation, { type: 'belongs_to', target: end.target, foreign_key: keys[i] }]),
		),
		unique_indexes: [
			{
				// The tenant column is never listed: a tenant-scoped entity's unique index puts it first by itself.
				fields: [...keys.filter((key) => key !== tenantColumn), ...(types.length > 0 ? ['type'] : [])],
				natural_key: true,
				name: index,
			},
		],
	};
	const why = ends
		.filter((end) => !self && end.relation !== end.target)
		.map((end) => `# \`${end.relation}\`, not \`${end.target}\`: \`${USER_COLUMN}\` says whose link this is, and is filled in with whoever makes it.\n`);
	const content = `# Written by codegen studio: a link is an entity.\n${why.join('')}${stringifyYaml(link, { lineWidth: 0 })}`;
	const outcome = validateContent('entity', content);
	if (!outcome.ok) {
		throw new RelationshipRequestError(`the resulting ${name} YAML would be invalid: ${outcome.issues[0].message}`);
	}
	return { path: toProjectRelative(projectDir, path.join(definitionDirs(projectDir).entities, `${name}.yaml`)), content };
}

/**
 * The complete post-edit content of every file this request would write.
 * Pure: reads the project, writes nothing.
 */
export function previewRelationship(
	projectDir: string,
	req: RelationshipRequest,
): RelationshipPreviewFile[] {
	const opts = req.options ?? {};

	if (req.kind === 'many_to_many') {
		return [linkEntityFile(projectDir, req)];
	}

	if (req.kind === 'inherits') {
		return [inheritsEdit(projectDir, req)];
	}

	const files: RelationshipPreviewFile[] = [];

	// ADR-048 §2: a part (or a version, VERSION-1) names its owner and the owner's name for its parts. The key is required and cascades, so the
	// YAML writes neither; the owner's edge comes from `inverse`, so no second file is edited.
	const row = RELATIONSHIP_KINDS[req.kind];
	if (row.inverseRequired) {
		if (!opts.inverse) {
			const what = row.versions ? 'versions' : 'parts';
			throw new RelationshipRequestError(`a '${req.kind}' needs options.inverse: the owner's name for its ${what}`);
		}
		files.push(
			editedEntity(projectDir, req.from, opts.name ?? req.to, {
				type: req.kind,
				target: req.to,
				foreign_key: foreignKeyFor(req.to),
				inverse: opts.inverse,
			}),
		);
		return files;
	}

	if (req.kind === 'belongs_to') {
		const relName = opts.name ?? req.to;
		const value: Record<string, unknown> = {
			type: 'belongs_to',
			target: req.to,
			foreign_key: foreignKeyFor(req.to),
		};
		// RelationshipSchema is `.strict()` and spells this `nullable`, not
		// `required` — the wire option is the UI's word, the YAML key is the
		// schema's.
		if (opts.required !== undefined) value.nullable = !opts.required;
		if (opts.onDelete !== undefined) value.on_delete = opts.onDelete;
		if (opts.inverse !== undefined) value.inverse = opts.inverse;
		files.push(editedEntity(projectDir, req.from, relName, value));

		// The reverse accessor is a real relationship on the TARGET entity, so
		// it is a second edited file — not a key on the first one.
		if (opts.inverse) {
			files.push(
				editedEntity(projectDir, req.to, opts.inverse, {
					type: 'has_many',
					target: req.from,
					foreign_key: foreignKeyFor(req.to),
				}),
			);
		}
		return files;
	}

	// has_many / has_one live on the FROM entity and point back through the
	// TARGET's FK to this entity.
	const relName = opts.name ?? req.to;
	const value: Record<string, unknown> = {
		type: req.kind,
		target: req.to,
		foreign_key: foreignKeyFor(req.from),
	};
	if (opts.inverse !== undefined) value.inverse = opts.inverse;
	files.push(editedEntity(projectDir, req.from, relName, value));
	return files;
}

/** Apply a previewed edit. Returns the project-relative paths written. */
export function writeRelationship(projectDir: string, req: RelationshipRequest): string[] {
	const preview = previewRelationship(projectDir, req);
	for (const file of preview) {
		const abs = resolveProjectPath(projectDir, file.path);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, file.content, 'utf-8');
	}
	return preview.map((f) => f.path);
}
