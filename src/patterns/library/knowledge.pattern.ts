/**
 * KnowledgePattern — replaces `family: knowledge`.
 *
 * Knowledge entities hold long-form content with a workflow status and
 * semantic-search support (vectors, pending/approved states). Both base
 * classes are stubs until pgvector is available, so the pattern lists only what
 * they inherit from the base.
 */

import { definePattern } from '../pattern-definition.js';

export const KnowledgePattern = definePattern({
	name: 'Knowledge',
	extends: ['Base'],
	repositoryClass: 'KnowledgeEntityRepository',
	serviceClass: 'KnowledgeEntityService',
	repositoryImport: '@shared/base-classes/knowledge-entity-repository',
	serviceImport: '@shared/base-classes/knowledge-entity-service',
	repositoryInheritedMethods: [
		'findById, findByIds, list, count, exists, create, update, delete',
	],
	serviceInheritedMethods: [
		'findById, findByIds, list, count, exists',
	],
	description: 'Knowledge entities — a stub until pgvector is available: base CRUD only',
});
