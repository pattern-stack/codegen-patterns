/**
 * Parser Module
 *
 * Exports entity loading and parsing utilities.
 */

export {
	loadEntities,
	resolveReferences,
	loadEntityFromYaml,
	loadJunctionFromYaml,
	type LoadEntitiesResult,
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

export { validateParts } from './validate-parts';
export { validateSyncedNames } from './validate-synced-names';
export { validatePeople } from './validate-people';
export { validateLinks, type ValidateLinksOptions } from './validate-links';
export { validateVersions, type ValidateVersionsOptions } from './validate-versions';
export { validateReferences } from './validate-references';
export { validateTenancy, type TenancyCheck, type TenancySource } from './validate-tenancy';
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
