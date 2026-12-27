/**
 * Relation-key naming (REL-1 / REL-2), so the hygen templates can import it from the published package without pulling
 * the relations emitter. A relation key is the YAML name through the one camelCase rule.
 */

import { camelCase } from '../../config/file-naming.js';

/**
 * A declared include path in RELATION-KEY form — each segment through `camelCase` (#742), so `fantasy_teams.owner`
 * is `fantasyTeams.owner`. What a client sends in `?include=`; the allowlist compile (`build-includes.ts`) walks the
 * same keys.
 */
export function includePathKey(declared: string): string {
	return declared
		.split('.')
		.map((s) => camelCase(s.trim()))
		.join('.');
}
