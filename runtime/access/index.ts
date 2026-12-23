/**
 * Access (ADR-049 §4, ACCESS-2a): what an app's own code and its generated code use. The rest of this folder is internal.
 */
export { Access, grantedLevels, MissingGrantsError } from './access';
export { createGrantResolver, type GrantResolver } from './grant-resolver';
