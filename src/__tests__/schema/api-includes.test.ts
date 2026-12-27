/** `api.includes` names the routes that take an `?include=` (HTTP-1): a key nothing can ask for is refused, by name. */
import { describe, expect, it } from 'bun:test';

import { apiIncludes, EntityDefinitionSchema, INCLUDE_ROUTES } from '../../schema/entity-definition.schema';
import { codegenMessages } from '../../schema/zod';

const ALLOW = { max_depth: 1, paths: ['account'] };
const parse = (includes: Record<string, unknown>) =>
	EntityDefinitionSchema.safeParse(
		{
			entity: { name: 'contact', plural: 'contacts' },
			fields: { email: { type: 'string' } },
			queries: [{ by: ['email'], unique: true }],
			api: { includes },
		},
		{ error: codegenMessages },
	);

describe('api.includes', () => {
	it('takes the routes that exist, one or both', () => {
		expect(Object.keys(apiIncludes(parse({ find_by_id: ALLOW, list: ALLOW }).data!)!)).toEqual([...INCLUDE_ROUTES]);
		expect(Object.keys(apiIncludes(parse({ list: ALLOW }).data!)!)).toEqual(['list']);
	});

	it('a finder key is refused, by name: a finder has no route, so nothing could ask for its include', () => {
		expect(parse({ findByEmail: ALLOW }).error?.issues).toEqual([
			expect.objectContaining({
				path: ['api', 'includes'],
				message:
					"'findByEmail': not a route that takes an include (find_by_id, list). A queries: finder has no route, so pass `with` where you call it.",
			}),
		]);
	});
});
