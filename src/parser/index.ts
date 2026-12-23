/**
 * Parser Module
 *
 * Exports entity and relationship loading and parsing utilities.
 */

export {
	loadEntities,
	loadRelationships,
	resolveReferences,
	resolveRelationshipReferences,
	loadEntityFromYaml,
	loadRelationshipFromYaml,
	loadJunctionFromYaml,
	type LoadEntitiesResult,
	type LoadRelationshipsResult,
} from './load-entities';

export {
	loadEntityRegistry,
	type EntityRegistryEntry,
	type LoadEntityRegistryResult,
} from './entity-registry';

export {
	validateSemanticModel,
	deriveAtomicMeasureKeys,
	type AtomicMeasureKey,
} from './validate-semantic';

export {
	validateInheritance,
	inheritanceCounterparts,
	type ValidateInheritanceOptions,
} from './validate-inheritance';

export { validateParts, type ValidatePartsOptions } from './validate-parts';
export { validateVersions, type ValidateVersionsOptions } from './validate-versions';
export { validateIndexNames, type ValidateIndexNamesOptions } from './validate-index-names';

export {
	validateProviders,
	collectEntitySurfaces,
	resolveImportRef,
	type LoadedProvider,
	type ValidateProvidersOptions,
	type ImportRefResolution,
} from './validate-providers';

export {
	loadProviderFromYaml,
	loadProvidersFromYaml,
	type LoadProviderResult,
	type ProviderLoadResult,
	type ProviderLoadError,
} from '../utils/yaml-loader';

export { loadJobs, type LoadJobsResult } from './load-jobs';

export {
	loadJobFromYaml,
	type LoadJobResult,
	type JobLoadResult,
	type JobLoadError,
} from '../utils/yaml-loader';
