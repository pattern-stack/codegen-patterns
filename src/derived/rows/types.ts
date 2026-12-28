/**
 * What a row looks like to whoever reads it: the columns that leave the server as typed properties, the four shapes as
 * trees, and which paths of a shape hold a date (SYNC-3 step 2). Types only.
 */

import type { JunctionColumn } from '../tables/junction.js';
import type { ColumnKind, ColumnOrigin } from '../tables/types.js';

/** How a column that holds a moment is written: with a time zone or without. A day is text and is no date here. */
export type DateKind = 'timestamptz' | 'timestamp';

/** One property of a row. `Origin`: what made its column, an entity's or a link's. */
export interface RowField<Origin extends string = ColumnOrigin> {
	/** The TypeScript property, which is also the JSON key. */
	readonly prop: string;
	/** The SQL column, which is the key of a live feed's rows. */
	readonly column: string;
	readonly kind: ColumnKind;
	/** An array of `kind`. */
	readonly isArray: boolean;
	readonly nullable: boolean;
	/** The allowed values of an `enum`; `null` for any other kind. */
	readonly choices: readonly string[] | null;
	/** The `<entity>.<field>` whose enum this is (`choices_of:`), or `null`. */
	readonly choicesOf: string | null;
	/** `null`: not a moment. */
	readonly date: DateKind | null;
	readonly origin: Origin;
	/** The YAML that causes the property. */
	readonly from: string;
}

/**
 * `row`: the flat row, what a write answers (a family child's has its base's fields). The other three are the shapes of
 * `deriveEntityShapes` as a way in answers them; `asPart` is what an owner nests.
 */
export type ShapeName = 'row' | 'reference' | 'summary' | 'detailed' | 'asPart';

export interface RowHop {
	/** The JSON key. */
	readonly key: string;
	/** A list, or one row. */
	readonly many: boolean;
	/** One row that can be `null`. A list never is. */
	readonly nullable: boolean;
	readonly from: string;
	readonly target: ShapeNode;
}

export interface ShapeNode {
	readonly entity: string;
	readonly shape: ShapeName;
	readonly fields: readonly RowField[];
	readonly hops: readonly RowHop[];
	/** Whether the answer holds the record's custom fields under `fields` (FIELDS-2). No column: it is in no feed mapping. */
	readonly customFields: boolean;
}

export interface EntityRows {
	readonly entity: string;
	/** The columns of the entity's own table that leave the server: what its live feed carries. A family child's has none of its base's. */
	readonly table: readonly RowField[];
	readonly row: ShapeNode;
	readonly reference: ShapeNode;
	readonly summary: ShapeNode;
	readonly detailed: ShapeNode;
}

/** A link's table (`pattern: Junction`): every column of it is in its feed. */
export interface LinkRows {
	readonly link: string;
	readonly table: readonly RowField<JunctionColumn['origin']>[];
}

export interface ProjectRows {
	readonly entities: ReadonlyMap<string, EntityRows>;
	readonly links: ReadonlyMap<string, LinkRows>;
}

/** Where a date is in a JSON answer: keys, with `*` for each entry of a list. */
export interface DatePath {
	readonly path: readonly string[];
	readonly date: DateKind;
}
