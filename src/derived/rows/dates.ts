/** Which paths of a shape's JSON are dates, nested ones too: what a client turns into `Date`s. Pure. */

import type { DatePath, ShapeNode } from './types.js';

export function datePaths(node: ShapeNode, at: readonly string[] = []): DatePath[] {
	return [
		...node.fields.flatMap((f) => (f.date === null ? [] : [{ path: [...at, f.prop], date: f.date }])),
		...node.hops.flatMap((h) => datePaths(h.target, [...at, h.key, ...(h.many ? ['*'] : [])])),
	];
}
