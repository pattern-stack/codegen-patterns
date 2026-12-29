/**
 * Hygen prompt.js — SYNC-7 integration config-block scaffold.
 *
 * Split from `templates/subsystem/integration/` so the CLI can invoke the
 * config-block inject step independently of the rest of the integration scaffold.
 * This lets `subsystem install integration --force` preserve an existing `integration:`
 * block by skipping this action entirely, while `--force-config` opts in
 * to regenerating it.
 *
 * Mirrors `events-config` exactly.
 *
 * Invoked via:
 *   bunx hygen subsystem integration-config --configPath <abs> --backend <name> --multiTenant <'true'|'false'>
 */

export default {
  prompt: async ({ args }) => {
    return {
      configPath: args.configPath ?? "codegen.config.yaml",
      // The installed backend (S-3): the block's `backend:` is what the module / system builds.
      backend: args.backend ?? "drizzle",
      // Whether a run names its tenant: true in a project that has tenants.
      multiTenant: String(args.multiTenant) === "true",
    };
  },
};
