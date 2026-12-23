/**
 * What syncs, derived once (SYNC-1, `docs/specs/SYNC-1.md`): what an entity's `sync:` resolves to, the project's feeds,
 * and what a database is missing for them. Every reader of any of these imports it from here.
 */

export * from './types.js';
export { linkFeed, type LinkFeed } from './link.js';
export { asksForFeed, emitsFrontend, inBrowser, projectSyncMode, resolveSync, type SyncModeConfig } from './mode.js';
export { ELECTRIC_PUBLICATION, ELECTRIC_ROLE } from './names.js';
export { deriveProjectFeeds, type ProjectFeedsInput } from './feeds.js';
export { databaseIssues } from './database.js';
export { SYNC_RULES, syncIssue, syncIssueLine, syncIssuesOf } from './issues.js';
