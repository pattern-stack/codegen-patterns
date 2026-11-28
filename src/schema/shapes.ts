/**
 * `shapes:` — how an entity looks when read (ADR-048 §3, SHAPES-1). The schema of the key and its single-file rules
 * S1–S6. What the shapes ARE (the columns and hops each one reads) is derived in `src/derived/shapes/`.
 *
 *   shapes:
 *     reference: [name]          # the id plus these columns: how the entity looks when something refers to it
 *     summary:   [name, stage]   # a list row: the id plus these columns, plus every reference
 *
 * `detailed` is derived and never written (S1). A shape names columns only (S2, S3): a declared field or the key
 * column of a key-holding relationship or a `cardinality: one` role.
 *
 * Hygen-safe: imports only other hygen-safe schema helpers.
 */

import { z } from './zod.js';
import { holdsKey } from './relationship-kinds.js';
import { roleForeignKey } from '../roles/derive.js';

/** The shapes an entity may write. `detailed` is not one of them: it is derived. */
export const WRITTEN_SHAPES = ['reference', 'summary'] as const;
export type WrittenShape = (typeof WRITTEN_SHAPES)[number];

const ShapeColumnsSchema = z.array(z.string().min(1));

/** The S1 message: `detailed` is refused in the schema itself, since `.strict()` would refuse it without a reason. */
export const DETAILED_IS_DERIVED_MESSAGE =
	"S1 — 'shapes.detailed' cannot be written: 'detailed' is derived (every column, the parts in full, each referred entity as its reference). Write 'reference' or 'summary'.";

export const ShapesSchema = z
	.object({
		reference: ShapeColumnsSchema.optional().describe('How this entity looks when something refers to it: the id plus these columns'),
		summary: ShapeColumnsSchema.optional().describe('A list row: the id plus these columns, plus each entity it refers to as its reference'),
		// S1. Present only so the refusal can say why; any value is refused.
		detailed: z.never({ error: DETAILED_IS_DERIVED_MESSAGE }).optional(),
	})
	.strict()
	.describe("How this entity looks when read (ADR-048 §3). 'detailed' is derived and never written");

export type ShapesDeclaration = z.infer<typeof ShapesSchema>;

/** The parts of an entity definition the shape rules read. */
export interface ShapesInput {
	readonly entity: { readonly name: string };
	readonly shapes?: Record<string, unknown> | null;
	readonly fields?: Record<string, unknown> | null;
	readonly relationships?: Record<string, { type?: string; foreign_key?: string } | null | undefined> | null;
	readonly roles?: Record<string, { target: string; cardinality: string; column?: string } | null | undefined> | null;
	readonly inherits?: unknown;
}

export interface ShapesIssue {
	readonly path: (string | number)[];
	readonly message: string;
}

/** The columns a shape may name: the declared fields and every key column (a relationship's or a to-one role's). */
export function shapeColumnsOf(def: ShapesInput): string[] {
	const columns = new Set(Object.keys(def.fields ?? {}));
	for (const rel of Object.values(def.relationships ?? {})) {
		if (rel && holdsKey(rel) && rel.foreign_key) columns.add(rel.foreign_key);
	}
	for (const [role, r] of Object.entries(def.roles ?? {})) {
		if (r?.cardinality === 'one') columns.add(roleForeignKey(role, r.target, r.column));
	}
	columns.delete('id');
	return [...columns];
}

/** S2–S6, over one entity's YAML (S1 is the schema's). */
export function shapesIssues(def: ShapesInput): ShapesIssue[] {
	const shapes = def.shapes;
	if (shapes === undefined || shapes === null) return [];
	const issues: ShapesIssue[] = [];
	const entity = def.entity.name;

	if (def.inherits !== undefined && def.inherits !== null) {
		issues.push({
			path: ['shapes'],
			message: `S6 — '${entity}' is a family child (inherits:), and shapes over a family's flat read are not built yet. Remove 'shapes:' from '${entity}'.`,
		});
		return issues;
	}

	const columns = shapeColumnsOf(def);
	const relationNames = new Set([...Object.keys(def.relationships ?? {}), ...Object.keys(def.roles ?? {})]);
	for (const shape of WRITTEN_SHAPES) {
		const names = shapes[shape];
		if (!Array.isArray(names)) continue;
		const seen = new Set<string>();
		names.forEach((name: unknown, i: number) => {
			if (typeof name !== 'string') return;
			const at = `'${entity}.shapes.${shape}'`;
			const path = ['shapes', shape, i];
			if (name === 'id') {
				issues.push({ path, message: `S4 — ${at} lists 'id', which every shape already carries. Remove it.` });
			} else if (seen.has(name)) {
				issues.push({ path, message: `S5 — ${at} lists '${name}' twice.` });
			} else if (relationNames.has(name) && !columns.includes(name)) {
				issues.push({
					path,
					message: `S3 — ${at} names '${name}', a relationship or role. A shape lists columns: a referred entity comes back as its own reference by rule, and a part only in 'detailed'. Columns: ${columns.join(', ')}.`,
				});
			} else if (!columns.includes(name)) {
				issues.push({
					path,
					message: `S2 — ${at} names '${name}', which is not a column of '${entity}'. Columns: ${columns.join(', ')}.`,
				});
			}
			seen.add(name);
		});
	}
	return issues;
}
