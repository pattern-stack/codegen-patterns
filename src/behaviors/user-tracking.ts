/**
 * User Tracking Behavior
 *
 * The row belongs to a user. The behavior adds `user_id` unless the entity
 * declares it (`src/schema/user-column.ts`), BaseRepository stamps it on a
 * create, and every read and write is scoped to it (USER-1). Who created or
 * last changed a row is another fact: declare an ordinary field for it.
 */

import type { BehaviorDefinition } from './types';

export const userTrackingBehavior: BehaviorDefinition = {
	name: 'user_tracking',
	description: 'The row belongs to a user: adds user_id, stamps it on create, and scopes every read and write to it',

	fields: [
		{
			name: 'user_id',
			camelName: 'userId',
			type: 'uuid',
			tsType: 'string',
			drizzleType: 'uuid',
			drizzleImports: ['uuid'],
			zodType: 'z.guid()',
			nullable: false,
			declarable: true,
			ui: {
				label: 'User',
				type: 'reference',
				importance: 'tertiary',
				group: 'metadata',
				visible: false,
			},
		},
	],

	drizzleImports: ['uuid'],

	configKey: 'userTracking',
};
