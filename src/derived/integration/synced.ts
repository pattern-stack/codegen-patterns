/** Whether an entity's sync write is generated: its spine pattern is `Integrated`. */

import { composePatterns, declaredPatternNames, type PatternDeclaringEntity } from '../../patterns/compose.js';
import '../../patterns/library/index.js';
import { getPattern } from '../../patterns/registry.js';

export function isSynced(entity: { name: string; pattern?: string | null; patterns?: string[] | null }): boolean {
	const declaring: PatternDeclaringEntity = { name: entity.name, pattern: entity.pattern ?? undefined, patterns: entity.patterns ?? undefined };
	return composePatterns(declaredPatternNames(declaring), getPattern, { entity: entity.name }).spineName === 'Integrated';
}
