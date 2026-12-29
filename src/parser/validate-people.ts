/**
 * `seen_through: <membership>` (PEOPLE-1) over the whole set: whether the entity it names says who is a member of which tenant, and
 * whether its rows can be asked before a person's are. What one membership's file says is `membershipOf`'s (`src/schema/people.ts`),
 * which the scope is derived with. The rules on the person's own file are the schema's; they are asked again here, where the app's own
 * patterns are loaded and an implied `user_tracking` is known.
 *
 *   people_membership   error: the entity named can't say it: there is none, it is a link or a kind, it has no key onto the person or
 *                       two, it has no tenant column, either can be NULL, or its rows are read by one person, or only with the person
 *   people_scoped       error: the person's own file says already who reads it (`personIssues`)
 *   reference_unshown   warning: a key of an entity with a way in onto an `api: false` one, which no answer shows. A person's is shown
 *                       by `seen_through`
 *
 * Raw definitions, for the keys a `ParsedEntity` carries none of. Pure: it never throws and returns issues; the CLI surfaces them.
 */

import type { AnalysisIssue } from '../analyzer/types.js';
import { waysInOf } from '../derived/api/exposure.js';
import { shapeEdges } from '../derived/shapes/index.js';
import { hasUserAxis, ScopeCycleError, scopeOfEntity } from '../emitters/relations/scope.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { isSeenThrough, membershipOf, personIssues } from '../schema/people.js';
import { placeInTenant, type ProjectTenant, type TenancyProject } from '../schema/tenant-entity.js';

export interface PeopleSource {
	definition: EntityDefinition;
	filePath?: string;
}

export interface ValidatePeopleOptions extends ProjectTenant, TenancyProject {
	/** The links' names: one can't be a membership, and it is no entity of the set. */
	readonly links: readonly string[];
}

export function validatePeople(sources: readonly PeopleSource[], options: ValidatePeopleOptions): AnalysisIssue[] {
	const byName = new Map(sources.map(({ definition }) => [definition.entity.name, definition]));
	return sources.flatMap(({ definition, filePath }) => {
		const issue = (severity: AnalysisIssue['severity'], type: string, message: string): AnalysisIssue => ({
			severity,
			type,
			entity: definition.entity.name,
			message,
			...(filePath === undefined ? {} : { path: filePath }),
		});
		const own = personIssues(definition);
		const problem = own.length > 0 ? null : membershipProblem(definition, byName, options);
		return [
			...own.map(({ message }) => issue('error', 'people_scoped', message)),
			...(problem === null ? [] : [issue('error', 'people_membership', problem)]),
			...unshownReferences(definition, byName, options.tenantEntity).map((message) => issue('warning', 'reference_unshown', message)),
		];
	});
}

type ByName = ReadonlyMap<string, EntityDefinition>;

/** Why the entity a person names can't say who belongs where, or `null` when it can, or when nothing is named. */
function membershipProblem(definition: EntityDefinition, byName: ByName, options: ValidatePeopleOptions): string | null {
	const { seen_through: name, entity } = definition;
	if (name === undefined) return null;
	const person = entity.name;
	const says = (problem: string) => `'${person}' seen_through: '${name}' ${problem}`;

	if (person === options.tenantEntity) return `'${person}' seen_through: '${name}': '${person}' already says who reads it (it is the tenant itself): remove 'seen_through'.`;
	const membership = byName.get(name);
	if (membership === undefined) {
		return options.links.includes(name)
			? says('is a link. Its rows are read only with the person, who would be read only with it. Make it an entity with a belongs_to to each.')
			: `'${person}' seen_through: '${name}': no entity has that name. Entities: ${[...byName.keys()].filter((n) => n !== person).sort().join(', ')}.`;
	}
	try {
		const said = membershipOf(membership, person, options);
		if ('problem' in said) return says(said.problem);
		const scope = scopeOfEntity(name, {
			definitions: () => byName.values(),
			definitionOf: (n) => byName.get(n),
			pluralOf: (n) => byName.get(n)?.entity.plural,
			tenancyColumn: options.tenancyColumn,
			tablePrefix: options.tablePrefix,
		});
		return hasUserAxis(scope) ? says("has 'user_tracking' ('user_tracking' on it, or on a row it is read with): each of its rows is read by one person, so everybody would see only themselves.") : null;
	} catch (err) {
		// A loop is this rule's to say when the person is in it. Anything else is another rule's: the tenant's, a part's, a family's.
		return err instanceof ScopeCycleError && err.through.includes(person) ? says(`is read only with '${person}', which would be read only with it.`) : null;
	}
}

/**
 * Each key of an entity somebody reads onto one that no answer shows: said once, because the app may have meant it to be. Not the
 * key onto the tenant itself, or a kind of it: whoever reads the row is in it, and `seen_through` is refused there.
 */
function unshownReferences(definition: EntityDefinition, byName: ByName, tenant: string | null): string[] {
	if (waysInOf(definition).length === 0) return [];
	return shapeEdges(definition, []).flatMap(({ relationship, target: name, owner }) => {
		const target = byName.get(name);
		if (relationship === null || owner || target === undefined || placeInTenant(name, tenant, (n) => byName.get(n)) === 'itself' || waysInOf(target).length > 0 || isSeenThrough(target, (n) => byName.get(n))) return [];
		return [`${definition.entity.name}.${relationship.name}: '${name}' is api: false, so no answer shows it. If its rows are people, 'seen_through:' on '${name}' shows their reference.`];
	});
}
