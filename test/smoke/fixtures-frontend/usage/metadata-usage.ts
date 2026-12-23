// CONSUMER-OWNED, not generated — the entity metadata type gate.
//
// An admin UI groups its navigation by each entity's `context` and `surface`,
// so `<camel>Metadata` carries both, typed `string | null` (not the literal the
// YAML happened to declare). `@ts-expect-error` fails `tsc` (TS2578) if its line
// stops being an error, so the removed lists cannot quietly come back.
import { accountMetadata, priceListVersionFields, tagMetadata } from '../apps/frontend/src/generated/fields/index';

export function metadataGate(): unknown {
	// Typed `string | null`: a string and null both fit, whatever the YAML says.
	const context: string | null = accountMetadata.context;
	const surface: string | null = tagMetadata.surface;
	const anyContext: typeof accountMetadata.context = 'any-context';
	const noSurface: typeof tagMetadata.surface = null;

	// A field's importance and filterable live on its row; no derived list repeats them.
	// @ts-expect-error — `primaryFields` is not emitted
	const primary = accountMetadata.primaryFields;
	// @ts-expect-error — `searchFields` is not emitted
	const search = accountMetadata.searchFields;

	return { context, surface, anyContext, noSurface, primary, search };
}

/** VERSION-1: a version's own columns have rows like any other field's. */
export function versionFieldsGate(): unknown {
	const { number, label, frozenAt, liveFrom, liveUntil } = priceListVersionFields;
	const labels: Array<string | undefined> = [number, label, frozenAt, liveFrom, liveUntil].map((f) => f?.label);
	return labels;
}
