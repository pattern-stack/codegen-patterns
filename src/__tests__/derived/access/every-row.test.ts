/**
 * `Requirements.ofEveryRow` (ACCESS-2c-2): what somebody needs to be given every row of a table at once, as a live feed gives
 * them. A base's table has its kinds' rows in it, so a kind that is told apart is asked for too.
 */
import { describe, expect, it } from 'bun:test';

import { requirementsFor, type AccessEntityInput } from '../../../derived/access';
import { entity, partOf, type Doc } from './_access';

const all = (docs: Doc[], name: string) => requirementsFor(docs as unknown as AccessEntityInput[]).ofEveryRow(name);
const base = (extra: Doc = {}, block: Doc = {}): Doc =>
	entity('asset', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['image', 'sound'], required: true } }, ...extra }, block);
const kind = (name: string, extra: Doc = {}, block: Doc = {}): Doc => entity(name, { inherits: 'asset', ...extra }, block);
const TOLD_APART: Doc = { access: { grant_children_automatically: false } };
const OF_PROJECT: Doc = { relationships: { project: { type: 'part_of', target: 'project', foreign_key: 'project_id', inverse: 'assets' } } };

describe('every row of', () => {
	it('a plain entity: its own read', () => {
		expect(all([entity('note')], 'note')).toEqual(['note.read']);
	});

	it("a part: its owner's, to any depth; its own where it is a log that keeps one", () => {
		const docs = [entity('project'), partOf('task', 'project', 'tasks'), partOf('comment', 'task', 'comments'), partOf('entry', 'project', 'entries', { insert_only: true, permissions: ['read'] })];
		expect(['task', 'comment', 'entry'].map((name) => all(docs, name))).toEqual([['project.read'], ['project.read'], ['entry.read']]);
	});

	it("a base that passes its grants on: its own. Who holds it holds its kinds' too", () => {
		expect(all([base(), kind('image'), kind('sound')], 'asset')).toEqual(['asset.read']);
	});

	it("a base that doesn't: its own, and each kind's", () => {
		expect(all([base(TOLD_APART), kind('image'), kind('sound')], 'asset')).toEqual(['asset.read', 'image.read', 'sound.read']);
		// One that is a part has no permission of its own, so its owner's stands in its place.
		expect(all([entity('project'), base({ ...TOLD_APART, ...OF_PROJECT }), kind('image'), kind('sound')], 'asset')).toEqual(['project.read', 'image.read', 'sound.read']);
	});

	it("a base with a kind that a grant on its context doesn't reach: that kind's too", () => {
		expect(all([base({}, { context: 'files' }), kind('image', {}, { context: 'files' }), kind('sound')], 'asset')).toEqual(['asset.read', 'sound.read']);
	});

	it("a kind: what its own service asks for, and nothing of its siblings'", () => {
		expect(all([base(), kind('image'), kind('sound')], 'image')).toEqual(['image.read']);
		expect(all([base(TOLD_APART), kind('image'), kind('sound')], 'image')).toEqual(['image.read']);
		// A kind of a part is that part's row: the owner's, and its own where the kinds are told apart.
		expect(all([entity('project'), base(OF_PROJECT), kind('image'), kind('sound')], 'image')).toEqual(['project.read']);
		expect(all([entity('project'), base({ ...TOLD_APART, ...OF_PROJECT }), kind('image'), kind('sound')], 'image')).toEqual(['project.read', 'image.read']);
	});
});
