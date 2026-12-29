/**
 * `entity validate` gives `entity new`'s verdict (CLI-2 §2, #925). One fault per project, the real CLI: `validate` exits 1
 * naming what is at fault and why, in text and in JSON; `entity new --dry-run` agrees; `entity new` stops before it
 * writes anything.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grantEverything } from '../../../test/_grant-everything';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'verdict-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const PATTERN_STACK = 'target: { database: postgres, orm: drizzle, wiring: pattern-stack, http: none }\n';
const TRPC = 'target: { database: postgres, orm: drizzle, wiring: pattern-stack, http: hono }\ngenerate: { trpc: true }\n';
const ELECTRIC = 'generate: { frontend: true }\nfrontend: { sync: { mode: electric } }\n';

const entity = (name: string, plural: string, body: string, header = '') =>
	`entity:\n  name: ${name}\n  plural: ${plural}\n  table: ${plural}\n${header}${body}`;
const TITLE = 'fields:\n  title: { type: string }\n';
const NOTE = { 'entities/note.yaml': entity('note', 'notes', TITLE) };
const NOTE_POLL =
	'type: note_poll\npool: batch\ntriggers:\n  - schedule: { every: 15m, align: true }\narms:\n  - kind: poll\n    domain: note\n    read:\n' +
	'      mode: poll\n      poll:\n        cursor: { kind: timestamp, field: updated_at }\n      mapping:\n        - { source: id, target: external_id }\n';
const ref = (field: string, target: string) => `  ${field}: { type: uuid, foreign_key: ${target}.id }\n`;

interface Project {
	config?: string;
	files: Record<string, string>;
}

let made = 0;
function make({ config = '', files }: Project): string {
	const dir = path.join(temp, `app-${++made}`);
	fs.mkdirSync(path.join(dir, 'entities'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), `runtime: package\n${config}`);
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), content);
	}
	grantEverything(dir);
	return dir;
}

function codegen(cwd: string, ...args: string[]): Promise<{ code: number | null; stdout: string; out: string }> {
	return new Promise((resolve) => {
		const child = spawn('bun', [CLI, ...args], { cwd, env: { ...process.env, NO_COLOR: '1' } });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (b) => (stdout += b));
		child.stderr.on('data', (b) => (stderr += b));
		child.on('close', (code) => resolve({ code, stdout, out: stdout + stderr }));
	});
}

/** Every file under the project, but for the ones the test wrote. */
function written(dir: string, { files }: Project): string[] {
	return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
		.filter((e) => e.isFile())
		.map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
		.filter((f) => f !== 'codegen.config.yaml' && !(f in files))
		.sort();
}

interface Fault {
	project: Project;
	/** What the refusal names: the file, or the definitions in it. */
	names: string;
	/** A piece of the reason. */
	why: string;
	/** The entity is skipped and the others are generated (`emits:`, `roles:`), so `entity new` writes. */
	perEntity?: true;
}

/** An app's pattern that implies `soft_delete`: it is loaded after the files are first read (SYNC-DELETE-1). */
const TRASH = {
	'src/patterns/trash.pattern.ts':
		`import { definePattern } from '${path.resolve(import.meta.dir, '../../patterns/index.ts')}';\n` +
		"export const TrashPattern = definePattern({ name: 'Trash', kind: 'capability', forwarderMethods: [{ name: 'trashed', action: 'read' }]," +
		" mixin: 'WithTrash', mixinImport: '@modules/trash', impliedBehaviors: ['soft_delete'], description: 'x' } as never);\n",
};
const trashed = (rest: string) => ({ ...TRASH, 'entities/note.yaml': entity('note', 'notes', `${TITLE}${rest}`, '  patterns: [Integrated, Trash]\n') });
const sinkDelete = (value: string) => `integration: { sink: { delete: ${value} } }\n`;

const FAULTS: Record<string, Fault> = {
	'`delete: soft` without `soft_delete`': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', `${TITLE}${sinkDelete('soft')}`, '  pattern: Integrated\n') } },
		names: "'note'",
		why: "'soft' marks the row, and there is no 'soft_delete' to mark it with",
	},
	'`delete: hard` with the `soft_delete` of an app pattern': {
		project: { files: trashed(sinkDelete('hard')) },
		names: "'note'",
		why: "'hard' is refused with 'soft_delete'",
	},
	'a field `deleted_at_source` under the `soft_delete` of an app pattern': {
		project: { files: trashed('  deleted_at_source: { type: datetime }\n') },
		names: "'note'",
		why: "'deleted_at_source' would be on the table twice",
	},
	'a column a behavior adds, declared as a field': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', `${TITLE}  updated_at: { type: datetime }\nbehaviors: [timestamps]\n`) } },
		names: 'note.yaml',
		why: "'updated_at' would be on the table twice",
	},
	'an unknown `emits:` event': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', `${TITLE}emits: [note_exploded]\n`) } },
		names: 'note.yaml',
		why: "emits 'note_exploded' has no matching events/note_exploded.yaml",
		perEntity: true,
	},
	'an `order:` that two queries of one name both say': {
		project: {
			files: {
				...NOTE,
				'entities/memo.yaml': entity(
					'memo',
					'memos',
					`${TITLE}relationships:\n  note: { type: belongs_to, target: note, foreign_key: note_id }\n` +
						'queries:\n  - { by: [note_id], order: title desc }\n  - { by: [note_id], unique: true }\n',
				),
			},
		},
		names: 'memo.yaml',
		why: "'queries[0]' and 'queries[1]' are each 'findByNoteId'",
	},
	'an `order:` that says no direction': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', `${TITLE}queries:\n  - { by: [title], order: title descending }\n`) } },
		names: 'note.yaml',
		why: "'queries[0].order' is 'title descending': write one column, then 'asc', 'desc' or nothing.",
		perEntity: true,
	},
	'an `order:` on a `unique:` finder': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', `${TITLE}queries:\n  - { by: [title], unique: true, order: title }\n`) } },
		names: 'note.yaml',
		why: "a 'unique:' finder gives one row: leave out 'order:'.",
		perEntity: true,
	},
	'a junction to a missing entity': {
		project: { files: { ...NOTE, 'junctions/note_ghost.yaml': 'pattern: Junction\nbetween: [note, ghost]\n' } },
		names: 'note_ghost.yaml',
		why: "junction 'note_ghost' names 'ghost', which no entity YAML declares",
	},
	"a junction over an entity's table": {
		project: {
			files: {
				...NOTE,
				'entities/tag.yaml': entity('tag', 'tags', TITLE),
				'entities/note_tag_row.yaml': `entity:\n  name: note_tag_row\n  plural: note_tag_rows\n  table: note_tags\n${TITLE}`,
				'junctions/note_tag.yaml': 'pattern: Junction\nbetween: [note, tag]\n',
			},
		},
		names: 'note_tag_row.yaml',
		why: "resolve to the same SQL table 'note_tags'",
	},
	'a bad job YAML': {
		project: { files: { ...NOTE, 'definitions/jobs/sync.yaml': 'type: 3\n' } },
		names: 'sync.yaml',
		why: "expected string, received number at 'type'",
	},
	'a bad provider YAML': {
		project: { files: { ...NOTE, 'definitions/providers/hub.yaml': 'provider: { slug: hub }\n' } },
		names: 'hub.yaml',
		why: "expected string, received undefined at 'slug'",
	},
	'a leftover `relationship:` file': {
		project: { files: { ...NOTE, 'relationships/note_link.yaml': 'relationship:\n  name: note_link\n  from: note\n  to: note\n' } },
		names: 'relationships/note_link.yaml',
		why: 'a link is an entity',
	},
	'a leftover that does not parse, beside another fault': {
		project: {
			files: {
				'entities/note.yaml': entity('note', 'notes', 'fields:\n  title: { type: nonsense }\n'),
				'relationships/note_link.yaml': '{ relationship: { name: note_link, from: note, to: note }\n',
			},
		},
		names: 'relationships/note_link.yaml',
		why: 'a link is an entity',
	},
	'a link to an end whose tenant column is no uuid': {
		project: {
			files: {
				'entities/depot.yaml': entity('depot', 'depots', 'tenant_scoped: true\nfields:\n  tenant_id: { type: integer, required: true }\n'),
				'entities/topic.yaml': entity('topic', 'topics', TITLE),
				'entities/depot_topic.yaml': entity(
					'depot_topic',
					'depot_topics',
					'fields: {}\nrelationships:\n  depot: { type: belongs_to, target: depot, foreign_key: depot_id }\n  topic: { type: belongs_to, target: topic, foreign_key: topic_id }\n' +
						'unique_indexes:\n  - { fields: [depot_id, topic_id], natural_key: true }\n',
				),
			},
		},
		names: "'depot'",
		why: 'The tenant column must be a uuid',
	},
	'one relation key declared twice': {
		project: {
			files: {
				'entities/note.yaml': entity('note', 'notes', `${TITLE}relationships:\n  tags: { type: has_many, target: tag, foreign_key: note_id }\n`),
				'entities/tag.yaml': entity('tag', 'tags', `${TITLE}${ref('note_id', 'notes')}relationships:\n  note: { type: belongs_to, target: note, foreign_key: note_id }\n`),
				'junctions/note_tag.yaml': 'pattern: Junction\nbetween: [note, tag]\n',
			},
		},
		names: 'note.relationships.tags',
		why: 'relation key collision',
	},
	'contexts in a cycle, under pattern-stack': {
		project: {
			config: PATTERN_STACK,
			files: {
				'entities/note.yaml': entity('note', 'notes', TITLE, '  context: library\n'),
				'entities/person.yaml': entity('person', 'people', TITLE, '  context: staff\n'),
				'junctions/note_person.yaml': 'pattern: Junction\nbetween: [note, person]\n',
			},
		},
		names: 'note_person',
		why: 'depend on each other in a cycle',
	},
	'the bridge without events and jobs, under pattern-stack': {
		project: { config: `${PATTERN_STACK}subsystems: { install: [bridge] }\n`, files: NOTE },
		names: 'bridge',
		why: 'codegen subsystem install events',
	},
	'a 94-byte index name': {
		project: {
			files: {
				'entities/note.yaml': entity(
					'note',
					'notes',
					'fields:\n  a_really_long_column_name_that_goes_on: { type: string }\n  another_really_long_column_name_that_goes_on: { type: string }\n' +
						'unique_indexes:\n  - fields: [a_really_long_column_name_that_goes_on, another_really_long_column_name_that_goes_on]\n',
				),
			},
		},
		names: 'note.yaml',
		why: 'is 94 bytes; Postgres keeps 63',
	},
	"a reference between parts that stops their owner's delete": {
		project: {
			files: {
				'entities/order.yaml': entity('order', 'orders', TITLE),
				'entities/order_line.yaml': entity(
					'order_line',
					'order_lines',
					`${TITLE}relationships:\n  order: { type: part_of, target: order, foreign_key: order_id, inverse: lines }\n`,
				),
				'entities/shipment.yaml': entity(
					'shipment',
					'shipments',
					`${TITLE}relationships:\n  order: { type: part_of, target: order, foreign_key: order_id, inverse: shipments }\n`,
				),
				'entities/shipment_line.yaml': entity(
					'shipment_line',
					'shipment_lines',
					`${TITLE}relationships:\n  shipment: { type: part_of, target: shipment, foreign_key: shipment_id, inverse: lines }\n` +
						'  order_line: { type: belongs_to, target: order_line, foreign_key: order_line_id }\n',
				),
			},
		},
		names: 'shipment_line.relationships.order_line',
		why: "deleting an 'order' deletes both rows",
	},
	'a unique on an unknown column': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', `${TITLE}unique_indexes:\n  - fields: [nope]\n`) } },
		names: 'note.yaml',
		why: "'nope' is not a column of 'notes'",
	},
	'one unique declared twice': {
		project: {
			files: { 'entities/note.yaml': entity('note', 'notes', 'fields:\n  title: { type: string, unique: true }\nunique_indexes:\n  - fields: [title]\n') },
		},
		names: 'note.yaml',
		why: 'declare the same unique over (title)',
	},
	'a bad event YAML': {
		project: { files: { ...NOTE, 'events/note_made.yaml': 'type: note_made\ndirection: sideways\npayload: 3\n' } },
		names: 'note_made.yaml',
		why: "at 'direction'",
	},
	'`expose:` naming a way in the project does not generate': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', TITLE, '  expose: [rest, trpc]\n') } },
		names: 'note.yaml',
		why: 'this project does not generate trpc',
	},
	'an entity a read would show where it is hidden': {
		project: {
			config: TRPC,
			files: {
				'entities/note.yaml': entity('note', 'notes', `fields:\n${ref('author_id', 'people')}relationships:\n  author: { type: belongs_to, target: person, foreign_key: author_id }\n`),
				'entities/person.yaml': entity('person', 'people', TITLE, '  expose: [rest]\n'),
			},
		},
		names: 'person.yaml',
		why: "'person' is not exposed to trpc, and 'note' is",
	},
	"an entity whose routes sit where tRPC is mounted": {
		project: { config: TRPC, files: { 'entities/note.yaml': entity('note', 'trpc', TITLE) } },
		names: "'/trpc'",
		why: "where entity 'note' has its routes",
	},
	'a package.json that does not parse, where a way in reads it': {
		project: { config: TRPC, files: { ...NOTE, 'package.json': '{ "name": ' } },
		names: 'package.json',
		why: 'is not valid JSON',
	},
	'an entity whose routes sit where MCP is mounted': {
		project: { config: TRPC.replace('trpc', 'mcp'), files: { 'entities/note.yaml': entity('note', 'mcp', TITLE) } },
		names: "'/mcp'",
		why: "where entity 'note' has its routes",
	},
	"a version's reference to what is under its owner too": {
		project: {
			files: {
				'entities/form.yaml': entity('form', 'forms', TITLE),
				'entities/topic.yaml': entity('topic', 'topics', `${TITLE}relationships:\n  form: { type: part_of, target: form, foreign_key: form_id, inverse: topics }\n`),
				'entities/form_version.yaml': entity(
					'form_version',
					'form_versions',
					`${TITLE}relationships:\n  form: { type: version_of, target: form, foreign_key: form_id, inverse: versions }\n  topic: { type: belongs_to, target: topic, foreign_key: topic_id }\n`,
				),
			},
		},
		names: "'form_version'",
		why: "deleting a 'form' also deletes 'topic' rows",
	},
	'a link onto a row under a version, as an entity': {
		project: {
			files: {
				'entities/form.yaml': entity('form', 'forms', TITLE),
				'entities/form_version.yaml': entity('form_version', 'form_versions', `${TITLE}relationships:\n  form: { type: version_of, target: form, foreign_key: form_id, inverse: versions }\n`),
				'entities/question.yaml': entity('question', 'questions', `${TITLE}relationships:\n  form_version: { type: part_of, target: form_version, foreign_key: form_version_id, inverse: questions }\n`),
				'entities/tag.yaml': entity('tag', 'tags', TITLE),
				'entities/question_tag.yaml': entity(
					'question_tag',
					'question_tags',
					'fields: {}\nrelationships:\n  question: { type: belongs_to, target: question, foreign_key: question_id }\n  tag: { type: belongs_to, target: tag, foreign_key: tag_id }\n' +
						'unique_indexes:\n  - { fields: [question_id, tag_id], natural_key: true }\n',
				),
			},
		},
		names: "'question_tag'",
		why: "make it 'part_of' 'question', referring to 'tag'",
	},
	"a cascade that would delete a version's owner when a draft is edited": {
		project: {
			files: {
				'entities/form.yaml': entity('form', 'forms', `${TITLE}relationships:\n  opening: { type: belongs_to, target: section, foreign_key: opening_id, on_delete: cascade, nullable: true }\n`),
				'entities/form_version.yaml': entity('form_version', 'form_versions', `${TITLE}relationships:\n  form: { type: version_of, target: form, foreign_key: form_id, inverse: versions }\n`),
				'entities/section.yaml': entity('section', 'sections', `${TITLE}relationships:\n  form_version: { type: part_of, target: form_version, foreign_key: form_version_id, inverse: sections }\n`),
			},
		},
		names: "'form'",
		why: 'with every version it has, frozen ones too',
	},
	"an open value table of a tenant's custom fields": {
		project: {
			files: {
				'entities/lead.yaml': entity('lead', 'leads', `tenant_scoped: true\neav: true\n${TITLE}`, '  pattern: Integrated\n'),
				'entities/field_definition.yaml': entity('field_definition', 'field_definitions', 'fields:\n  entity_type: { type: string, required: true }\n  key: { type: string, required: true }\n'),
				'entities/field_value.yaml': entity(
					'field_value',
					'field_values',
					'eav_value_table: true\neav_definition_table: field_definition\nfields:\n  entity_type: { type: string, required: true }\n  entity_id: { type: uuid, required: true }\n' +
						'  field_definition_id: { type: uuid, required: true }\n  user_id: { type: uuid, required: true }\n  value: { type: json, required: true }\n',
					'  pattern: Metadata\n',
				),
			},
		},
		names: "'field_value'",
		why: "whoever reaches it has every tenant's custom fields",
	},
	"a row every tenant reads that names one tenant's (KEY-1)": {
		project: {
			files: {
				'entities/customer.yaml': entity('customer', 'customers', `tenant_scoped: true\n${TITLE}`),
				'entities/product.yaml': entity('product', 'products', `${TITLE}relationships:\n  customer: { type: belongs_to, target: customer, foreign_key: customer_id }\n`),
			},
		},
		names: "'product'",
		why: "so a row every tenant reads would name one tenant's customer",
	},
	'a declared tenant that says neither required nor nullable (#868)': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', 'tenant_scoped: true\nfields:\n  tenant_id: { type: uuid }\n') } },
		names: "'note'",
		why: "says neither 'required: true' nor 'nullable: true'",
	},
	'an insert_only entity that can hide a row': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', `insert_only: true\nbehaviors: [soft_delete]\n${TITLE}`) } },
		names: 'note.yaml',
		why: "'note' is insert_only: soft_delete marks a row that is there",
	},
	'a relation keyed `link` on an electric entity': {
		project: {
			config: ELECTRIC,
			files: {
				'entities/note.yaml': entity('note', 'notes', `fields:\n${ref('author_id', 'people')}relationships:\n  link: { type: belongs_to, target: person, foreign_key: author_id }\n`),
				'entities/person.yaml': entity('person', 'people', TITLE),
			},
		},
		names: "'note'",
		why: "'link'",
	},
	'two jobs exported under one name': {
		project: {
			config: 'subsystems: { install: [jobs] }\n',
			files: {
				...NOTE,
				'src/jobs/a.job.ts': "import { defineJob } from '@pattern-stack/jobs';\nexport const syncAll = defineJob('a', {} as never);\n",
				'src/jobs/b.job.ts': "import { defineJob } from '@pattern-stack/jobs';\nexport const syncAll = defineJob('b', {} as never);\n",
			},
		},
		names: 'b.job.ts',
		why: "two jobs are exported as 'syncAll'",
	},
	'a YAML job whose file would export a name another job has': {
		project: {
			config: 'subsystems: { install: [jobs, integration] }\n',
			files: {
				...NOTE,
				'definitions/jobs/note_poll.yaml': NOTE_POLL,
				'src/jobs/other.job.ts': "import { defineJob } from '@pattern-stack/jobs';\nexport const notePollJob = defineJob('other', {} as never);\n",
			},
		},
		names: 'other.job.ts',
		why: "two jobs are exported as 'notePollJob'",
	},
	'the same, under pattern-stack': {
		project: {
			config: `${PATTERN_STACK}subsystems: { install: [events, jobs, bridge, integration] }\n`,
			files: {
				...NOTE,
				'definitions/jobs/note_poll.yaml': NOTE_POLL,
				'src/jobs/other.job.ts': "import { defineJob } from '@pattern-stack/jobs';\nexport const notePollJob = defineJob('other', {} as never);\n",
			},
		},
		names: 'other.job.ts',
		why: "two jobs are exported as 'notePollJob'",
	},
	'a trigger on an event no YAML declares': {
		project: {
			config: 'subsystems: { install: [events, jobs, bridge] }\n',
			files: {
				...NOTE,
				'src/jobs/ping.job.ts':
					"import { defineJob, jobTriggers } from '@pattern-stack/jobs';\nexport const ping = defineJob('ping', {} as never);\n" +
					"export const pingTriggers = jobTriggers('ping', [{ event: 'never_declared', map: () => ({}) }]);\n",
			},
		},
		names: 'ping.job.ts',
		why: "'never_declared' which does not exist",
	},
	'a trigger on an event its YAML says is an audit event': {
		project: {
			config: 'subsystems: { install: [events, jobs, bridge] }\n',
			files: {
				...NOTE,
				'events/notes_synced.yaml': 'type: notes_synced\ntier: audit\naggregate: note\npayload:\n  note_id: { type: uuid }\n',
				'src/jobs/ping.job.ts':
					"import { defineJob, jobTriggers } from '@pattern-stack/jobs';\nexport const ping = defineJob('ping', {} as never);\n" +
					"export const pingTriggers = jobTriggers('ping', [{ event: 'notes_synced', map: () => ({}) }]);\n",
			},
		},
		names: 'ping.job.ts',
		why: "references audit-tier event 'notes_synced'",
	},
	'an index on an unknown column': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', `${TITLE}indexes:\n  - { fields: [nope] }\n`) } },
		names: 'note.yaml',
		why: "'nope' is not a column of 'notes'",
	},
	"a check on an unknown column, on a child that adds its own kind": {
		project: {
			files: {
				'entities/step.yaml': `${entity('step', 'steps', '')}discriminator: kind\nfields:\n  kind: { type: enum, choices: [group], children_add_choices: true, required: true }\n`,
				'entities/leaf.yaml': entity('leaf', 'leaves', `inherits: step\nfields:\n  weight: { type: integer }\nchecks:\n  - { name: leaves_heavy, sql: "heft > 0" }\n`),
			},
		},
		names: 'leaf.yaml',
		why: "names no column of 'leaves'",
	},
	"an entity over an installed subsystem's table": {
		project: {
			config: 'subsystems: { install: [events] }\n',
			files: { 'entities/note.yaml': `entity:\n  name: note\n  plural: notes\n  table: domain_events\n${TITLE}` },
		},
		names: 'note.yaml',
		why: "entity 'note' and subsystem 'events' resolve to the same SQL table 'domain_events'",
	},
	'a live feed of rows that belong to one person': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', `${TITLE}behaviors: [user_tracking]\n`, '  sync: electric\n') } },
		names: 'note.yaml',
		why: "Write 'sync: api' on note.",
	},
	'a file codegen did not write, where the live feeds go': {
		project: {
			files: {
				'entities/note.yaml': entity('note', 'notes', TITLE, '  sync: electric\n'),
				'src/generated/sync/electric.sql': '-- mine\n',
			},
		},
		names: 'electric.sql',
		why: 'was not written by codegen',
	},
	'a grant on an entity that does not exist': {
		project: {
			config: 'access:\n  roles:\n    member:\n      about: Does the work.\n      grants:\n        - { entity: tsak, actions: [read] }\n',
			files: NOTE,
		},
		names: 'access.roles.member.grants[0]',
		why: "the entity 'tsak', which does not exist",
	},
	'a database client with no scope': {
		project: {
			files: { ...NOTE, 'src/shared/database/database.module.ts': "import { drizzle } from 'drizzle-orm/node-postgres';\nexport const db = drizzle({});\n" },
		},
		names: 'database.module.ts',
		why: 'builds a client with no scope',
	},
	'an encrypted column a way in would give out': {
		project: { files: { 'entities/note.yaml': entity('note', 'notes', 'fields:\n  token_encrypted: { type: string }\n') } },
		names: 'note.yaml',
		why: "'note' would give out token_encrypted through REST",
	},
	'a broadcast gateway that lets anybody join': {
		project: { files: { ...NOTE, 'src/infrastructure/broadcast/websocket-broadcast.backend.ts': '' } },
		names: 'src/infrastructure/broadcast/websocket-broadcast.backend.ts',
		why: 'anybody can join any channel with this broadcast gateway',
	},
};

describe('entity validate refuses what entity new refuses', () => {
	test('SQLite gets tables and no finder, so an `order:` no finder could carry stops nothing', async () => {
		const dir = make({
			config: 'target: { database: sqlite, orm: drizzle }\n',
			files: { 'entities/note.yaml': entity('note', 'notes', `${TITLE}queries:\n  - { by: [title], order: title descending }\n`) },
		});
		const [validate, dry] = await Promise.all([codegen(dir, 'entity', 'validate'), codegen(dir, 'entity', 'new', '--all', '--dry-run')]);
		expect(validate.out).not.toContain("'queries[0].order'");
		expect(validate.code).toBe(0);
		expect(dry.code).toBe(0);
	}, 60_000);

	for (const [name, { project, names, why, perEntity }] of Object.entries(FAULTS)) {
		test(name, async () => {
			const dir = make(project);
			const [text, json, dry] = await Promise.all([
				codegen(dir, 'entity', 'validate'),
				codegen(dir, 'entity', 'validate', '--json'),
				codegen(dir, 'entity', 'new', '--all', '--dry-run'),
			]);
			expect(text.out).toContain(names);
			expect(text.out).toContain(why);
			expect(text.code).toBe(1);

			const payload = JSON.parse(json.stdout) as { valid: boolean; errors: { path?: string; message: string }[] };
			expect(payload.valid).toBe(false);
			expect(payload.errors.some((e) => `${e.path ?? ''} ${e.message}`.includes(names) && e.message.includes(why))).toBe(true);
			expect(json.code).toBe(1);

			expect(dry.out).toContain(why);
			expect(dry.code).toBe(1);

			const real = await codegen(dir, 'entity', 'new', '--all');
			expect(real.out).toContain(why);
			expect(real.code).toBe(1);
			if (perEntity) expect(written(dir, project).filter((f) => f.startsWith('src/modules'))).toEqual([]);
			else expect(written(dir, project)).toEqual([]);
		}, 60_000);
	}

	test('a link on the maker’s column is a warning: it stops nothing but `validate --strict`', async () => {
		const project = {
			files: {
				'entities/user.yaml': entity('user', 'users', TITLE),
				'entities/memo.yaml': entity('memo', 'memos', `behaviors: [user_tracking]\n${TITLE}`),
				'entities/memo_user.yaml': entity(
					'memo_user',
					'memo_users',
					'behaviors: [user_tracking]\nfields: {}\nrelationships:\n  memo: { type: belongs_to, target: memo, foreign_key: memo_id }\n' +
						'  user: { type: belongs_to, target: user, foreign_key: user_id }\nunique_indexes:\n  - { fields: [memo_id, user_id], natural_key: true }\n',
				),
			},
		};
		const dir = make(project);
		const why = "a request can't name another 'user'";
		const [text, json, strict, dry, dryJson] = await Promise.all([
			codegen(dir, 'entity', 'validate'),
			codegen(dir, 'entity', 'validate', '--json'),
			codegen(dir, 'entity', 'validate', '--strict'),
			codegen(dir, 'entity', 'new', '--all', '--dry-run'),
			codegen(dir, 'entity', 'new', '--all', '--dry-run', '--json'),
		]);
		expect([text.code, json.code, strict.code, dry.code, dryJson.code]).toEqual([0, 0, 1, 0, 0]);
		for (const { out } of [text, strict, dry]) expect(out.split(why)).toHaveLength(2);
		expect(JSON.parse(json.stdout)).toMatchObject({ valid: true, errors: [], warnings: [{ entity: 'memo_user', message: expect.stringContaining(why) }] });
		expect(JSON.parse(dryJson.stdout).warnings).toContainEqual(expect.stringContaining(why));
		expect(written(dir, project)).toEqual([]);

		const real = await codegen(dir, 'entity', 'new', '--all', '--json');
		expect(real.code).toBe(0);
		expect(JSON.parse(real.stdout).warnings).toContainEqual(expect.stringContaining(why));
	}, 60_000);

	test('a sound project: every command exits 0', async () => {
		const project = { files: NOTE };
		const dir = make(project);
		const [validate, dry] = await Promise.all([
			codegen(dir, 'entity', 'validate', '--strict'),
			codegen(dir, 'entity', 'new', '--all', '--dry-run'),
		]);
		expect(validate).toMatchObject({ code: 0 });
		expect(dry).toMatchObject({ code: 0 });
		expect(written(dir, project)).toEqual([]);
		expect(await codegen(dir, 'entity', 'new', '--all')).toMatchObject({ code: 0 });
	}, 60_000);
});

test('`delete: soft` stands on the `soft_delete` of an app pattern (SYNC-DELETE-1)', async () => {
	const dir = make({ files: trashed(sinkDelete('soft')) });
	const [validate, dry] = await Promise.all([codegen(dir, 'entity', 'validate'), codegen(dir, 'entity', 'new', '--all', '--dry-run')]);
	expect(validate).toMatchObject({ code: 0 });
	expect(dry).toMatchObject({ code: 0 });
}, 60_000);

test('a synced row that only a link holds is warned of by `entity validate` too (SYNC-DELETE-1)', async () => {
	const dir = make({
		files: {
			'entities/account.yaml': entity('account', 'accounts', TITLE, '  pattern: Integrated\n'),
			'entities/note.yaml': entity('note', 'notes', TITLE),
			'junctions/account_note.yaml': 'pattern: Junction\nbetween: [account, note]\n',
		},
	});
	const why = 'These can refuse it: account (the link account_note).';
	const [validate, dry] = await Promise.all([codegen(dir, 'entity', 'validate'), codegen(dir, 'entity', 'new', '--all', '--dry-run')]);
	for (const { code, out } of [validate, dry]) {
		expect(code).toBe(0);
		expect(out.split(why).length).toBe(2);
	}
}, 60_000);

test('a synced row that a delete at the source really deletes, held by a reference, is one warning (SYNC-DELETE-1)', async () => {
	const dir = make({
		files: {
			'entities/account.yaml': entity('account', 'accounts', TITLE, '  pattern: Integrated\n'),
			'entities/note.yaml': entity('note', 'notes', `${TITLE}relationships:\n  account: { type: belongs_to, target: account, foreign_key: account_id }\n`),
		},
	});
	const why = 'These can refuse it: account (note.relationships.account).';
	const [validate, strict, dry, json] = await Promise.all([
		codegen(dir, 'entity', 'validate'),
		codegen(dir, 'entity', 'validate', '--strict'),
		codegen(dir, 'entity', 'new', '--all', '--dry-run'),
		codegen(dir, 'entity', 'new', '--all', '--dry-run', '--json'),
	]);
	expect([validate, strict, dry, json].map((c) => c.code)).toEqual([0, 1, 0, 0]);
	for (const { out } of [validate, strict, dry]) expect(out.split(why).length).toBe(2);
	expect((JSON.parse(json.stdout) as { warnings: string[] }).warnings).toContainEqual(expect.stringContaining(why));
}, 60_000);

test('a row all tenants share, whose delete takes the rows of others, is one warning where only a sync deletes it, and one refusal where a person can (SYNC-DELETE-1, KEY-1)', async () => {
	const under = (target: string) => `${TITLE}relationships:\n  ${target}: { type: belongs_to, target: ${target}, foreign_key: ${target}_id, on_delete: cascade }\n`;
	const run = async (shared: string) => {
		const dir = make({
			files: {
				'entities/account.yaml': entity('account', 'accounts', `${shared}${TITLE}`, '  pattern: Integrated\n'),
				'entities/folder.yaml': entity('folder', 'folders', `${shared}${under('account')}`),
				'entities/note.yaml': entity('note', 'notes', `tenant_scoped: true\n${under('folder')}`),
			},
		});
		return await Promise.all([codegen(dir, 'entity', 'validate'), codegen(dir, 'entity', 'new', '--all', '--dry-run')]);
	};
	const warning = 'the rows of other tenants go with it: account (note through folder).';
	const refusal = "and a delete at its source: note through folder; 'folder' (REST, tRPC, MCP, the commands table): note.";
	const times = (out: string) => [warning, refusal].map((why) => out.split(why).length - 1);
	for (const { code, out } of await run('generate: { writes: false }\n')) expect([code, ...times(out)]).toEqual([0, 1, 0]);
	for (const { code, out } of await run('')) expect([code, ...times(out)]).toEqual([1, 0, 1]);
}, 60_000);

test('a reference nothing holds to its tenant is a warning: every command says it, and only --strict fails on it', async () => {
	const dir = make({
		files: {
			'entities/membership.yaml': entity('membership', 'memberships', 'fields:\n  tenant_id: { type: uuid, required: true }\n'),
			'entities/note.yaml': entity('note', 'notes', `tenant_scoped: true\n${TITLE}relationships:\n  keeper: { type: belongs_to, target: membership, foreign_key: keeper_id }\n`),
		},
	});
	const why = "so it could name another tenant's membership";
	const [validate, strict, dry, json] = await Promise.all([
		codegen(dir, 'entity', 'validate'),
		codegen(dir, 'entity', 'validate', '--strict'),
		codegen(dir, 'entity', 'new', '--all', '--dry-run'),
		codegen(dir, 'entity', 'new', '--all', '--dry-run', '--json'),
	]);
	expect([validate, strict, dry, json].map((c) => c.code)).toEqual([0, 1, 0, 0]);
	for (const { out } of [validate, strict, dry]) expect(out.split(why).length).toBe(2);
	expect((JSON.parse(json.stdout) as { warnings: string[] }).warnings).toContainEqual(expect.stringContaining(why));
}, 60_000);

test('a dry run names what the database needs after the schema (DATABASE-1), and what the real run then writes and removes', async () => {
	const order = (onDelete: string) =>
		entity('order', 'orders', `tenant_scoped: true\n${TITLE}relationships:\n  customer: { type: belongs_to, target: customer, foreign_key: customer_id, nullable: true, on_delete: ${onDelete} }\n`);
	const dir = make({ files: { 'entities/customer.yaml': entity('customer', 'customers', `tenant_scoped: true\n${TITLE}`), 'entities/order.yaml': order('set_null') } });
	const [steps, sql] = ['src/generated/database-steps.ts', 'src/generated/database.sql'];
	const run = async (...flags: string[]) => {
		const { database } = JSON.parse((await codegen(dir, 'entity', 'new', '--all', '--json', ...flags)).stdout) as { database: Record<'files' | 'removed', string[]> };
		return { files: database.files.map((f) => path.relative(dir, f)), removed: database.removed.map((f) => path.relative(dir, f)) };
	};
	expect(await run('--dry-run')).toEqual({ files: [steps, sql], removed: [] });
	expect(fs.existsSync(path.join(dir, 'src'))).toBe(false);
	expect(await run()).toEqual({ files: [steps, sql], removed: [] });
	expect(fs.existsSync(path.join(dir, sql))).toBe(true);

	fs.writeFileSync(path.join(dir, 'entities/order.yaml'), order('restrict'));
	expect((await codegen(dir, 'entity', 'new', '--all', '--dry-run')).out).toContain(`[dry run] removed (the database needs nothing after the schema any more): ${sql}`);
	expect(await run('--dry-run')).toEqual({ files: [steps], removed: [sql] });
	expect(fs.existsSync(path.join(dir, sql))).toBe(true);
	expect(await run()).toEqual({ files: [steps], removed: [sql] });
	expect(fs.existsSync(path.join(dir, sql))).toBe(false);
}, 120_000);

/** Every file and folder under a project, by its content. */
function tree(dir: string): Record<string, string> {
	const entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[];
	return Object.fromEntries(
		entries
			.map((e) => [path.relative(dir, path.join(e.parentPath, e.name)), e] as const)
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([rel, e]) => [rel, e.isFile() ? fs.readFileSync(path.join(dir, rel), 'utf8') : '(folder)']),
	);
}

describe('a project that was already generated, and moved on', () => {
	const NEST = 'target: { database: postgres, orm: drizzle }\n';
	const files = { ...NOTE, 'events/note_made.yaml': 'type: note_made\ndirection: change\naggregate: note\npayload:\n  note_id: { type: uuid }\n' };
	const reconfigure = (dir: string, config: string) => {
		fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), `runtime: package\n${config}`);
		grantEverything(dir);
	};
	const MOVES: Record<string, { from: string; to: string; gone: string }> = {
		'pattern-stack to Nest': { from: PATTERN_STACK, to: NEST, gone: 'src/generated/composition.ts' },
		'Nest to pattern-stack': { from: NEST, to: PATTERN_STACK, gone: 'src/modules/notes/notes.module.ts' },
		'the bridge uninstalled': {
			from: `${NEST}subsystems: { install: [events, jobs, bridge] }\n`,
			to: `${NEST}subsystems: { install: [events, jobs] }\n`,
			gone: 'src/generated/bridge-registry.ts',
		},
	};

	for (const [name, { from, to, gone }] of Object.entries(MOVES)) {
		test(`${name}: validate and the dry run touch nothing, and the dry run names what the real one deletes`, async () => {
			const dir = make({ config: from, files });
			expect(await codegen(dir, 'entity', 'new', '--all')).toMatchObject({ code: 0 });
			reconfigure(dir, to);
			const before = tree(dir);
			const checked = await Promise.all([
				codegen(dir, 'entity', 'validate'),
				codegen(dir, 'entity', 'new', '--all', '--dry-run'),
				codegen(dir, 'entity', 'new', '--all', '--dry-run', '--json'),
			]);
			expect(checked.map((c) => c.code)).toEqual([0, 0, 0]);
			expect(tree(dir)).toEqual(before);

			const real = await codegen(dir, 'entity', 'new', '--all', '--json');
			expect(real.code).toBe(0);
			const after = tree(dir);
			const deleted = Object.keys(before).filter((f) => !(f in after));
			expect(deleted).toContain(gone);
			const [, text, json] = checked;
			for (const { stdout } of [json!, real]) {
				const { removed } = JSON.parse(stdout) as { removed: string[] };
				expect(removed.map((f) => path.relative(dir, f)).sort()).toEqual(deleted);
			}
			for (const f of deleted) expect(text!.out).toMatch(new RegExp(`\\[dry run\\] removed .*: ${f.replaceAll('.', '\\.')}\\n`));
		}, 120_000);
	}

	test("the dry run lists .env.example only when the run writes it, not when it keeps the project's own", async () => {
		const own = make({ config: PATTERN_STACK, files: { ...NOTE, '.env.example': 'MINE=\n' } });
		const none = make({ config: PATTERN_STACK, files: NOTE });
		const [kept, wrote] = await Promise.all([own, none].map((dir) => codegen(dir, 'entity', 'new', '--all', '--dry-run', '--json')));
		const listed = (stdout: string) => (JSON.parse(stdout) as { composition: string[] }).composition.map((f) => path.basename(f));
		expect(listed(wrote!.stdout)).toContain('.env.example');
		expect(listed(kept!.stdout)).not.toContain('.env.example');
	}, 60_000);
});

test("an `emits:` fault in one entity doesn't switch the other checks off", async () => {
	const project = {
		files: {
			...NOTE,
			'entities/task.yaml': entity('task', 'tasks', `${TITLE}emits: [task_exploded]\n`),
			'entities/visit.yaml': entity('visit', 'visits', `${TITLE}unique_indexes:\n  - fields: [nope]\n`),
		},
	};
	const dir = make(project);
	const validate = await codegen(dir, 'entity', 'validate');
	expect(validate.out).toContain('task_exploded');
	expect(validate.out).toContain("'nope' is not a column of 'visits'");
	const real = await codegen(dir, 'entity', 'new', '--all');
	expect(real.out).toContain('task_exploded');
	expect(real.out).toContain("'nope' is not a column of 'visits'");
	expect(real.code).toBe(1);
	expect(written(dir, project)).toEqual([]);
}, 60_000);

test("a stale registry.ts doesn't decide a trigger", async () => {
	const project = {
		config: 'subsystems: { install: [events, jobs, bridge] }\n',
		files: {
			...NOTE,
			'events/note_made.yaml': 'type: note_made\ndirection: change\naggregate: note\npayload:\n  note_id: { type: uuid }\n',
			'src/jobs/ping.job.ts':
				"import { defineJob, jobTriggers } from '@pattern-stack/jobs';\nexport const ping = defineJob('ping', {} as never);\n" +
				"export const pingTriggers = jobTriggers('ping', [{ event: 'note_made', map: () => ({}) }]);\n",
		},
	};
	const dir = make(project);
	// The last run's registry, before `note_made` was declared.
	const registry = path.join(dir, 'src/generated/events/registry.ts');
	fs.mkdirSync(path.dirname(registry), { recursive: true });
	fs.writeFileSync(registry, "export const eventRegistry = {\n\t'note_renamed': {\n\t\ttype: 'note_renamed',\n\t},\n};\n");
	const [validate, dry] = await Promise.all([
		codegen(dir, 'entity', 'validate'),
		codegen(dir, 'entity', 'new', '--all', '--dry-run'),
	]);
	expect(validate).toMatchObject({ code: 0 });
	expect(dry).toMatchObject({ code: 0 });
}, 60_000);

test('a reason is never cut: a table with many columns lists all of them', async () => {
	const fields = Array.from({ length: 45 }, (_, i) => `  customer_field_number_${i}: { type: string }\n`).join('');
	const dir = make({ files: { 'entities/note.yaml': entity('note', 'notes', `fields:\n${fields}unique_indexes:\n  - fields: [customer_field_nmber_44]\n`) } });
	const { code, out } = await codegen(dir, 'entity', 'new', '--all');
	expect(code).toBe(1);
	expect(out).toContain('customer_field_number_44');
}, 60_000);

test("a step that fails on something codegen didn't word names the file it failed on", async () => {
	const project = {
		config: 'subsystems: { install: [jobs] }\n',
		files: { ...NOTE, 'src/generated/jobs.ts/x': '' },
	};
	const dir = make(project);
	const file = path.join(dir, 'src/generated/jobs.ts');
	const [validate, dry] = await Promise.all([
		codegen(dir, 'entity', 'validate', '--json'),
		codegen(dir, 'entity', 'new', '--all', '--dry-run', '--json'),
	]);
	expect(JSON.parse(validate.stdout)).toMatchObject({ valid: false, errors: [{ path: file, message: expect.stringContaining(`could not regenerate ${file}: EISDIR`) }] });
	expect(JSON.parse(dry.stdout)).toMatchObject({
		stopped: 'pre-flight',
		failed: [{ name: 'jobs.ts', file, message: expect.stringContaining(`could not regenerate ${file}: EISDIR`) }],
	});
	expect(written(dir, project)).toEqual([]);
}, 60_000);

test('a fault both lists find is printed once', async () => {
	// The schema's, and a part's rule (P2): each is in the analysis and in the pre-flight.
	for (const [body, why] of [
		['fields:\n  title: { type: nonsense }\n', "at 'fields.title.type'"],
		[`${TITLE}relationships:\n  owner: { type: part_of, target: note, foreign_key: owner_id, inverse: lines }\n`, 'note'],
	] as const) {
		const dir = make({ files: { 'entities/note.yaml': entity('note', 'notes', body) } });
		const { stdout, code } = await codegen(dir, 'entity', 'validate', '--json');
		expect(code).toBe(1);
		const messages = (JSON.parse(stdout) as { errors: { message: string }[] }).errors.map((e) => e.message);
		expect(messages.some((m) => m.includes(why))).toBe(true);
		expect(messages.length).toBe(new Set(messages).size);
		expect(messages.filter((m) => m.startsWith('parts: ') || m.startsWith('inheritance: '))).toEqual([]);
	}
}, 60_000);
