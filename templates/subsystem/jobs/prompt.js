/**
 * Hygen prompt.js — JOB-6 jobs subsystem scaffold.
 *
 * All locals are resolved by the CLI (src/cli/shared/jobs-scaffold-locals.ts)
 * and forwarded as CLI args.
 *
 * Invoked via:
 *   bunx hygen subsystem jobs \
 *     --workerPath <abs> --workerExists <'true'|''> \
 *     --mainTsPath <abs> --configPath <abs> --appName <string>
 */

import { requiredPathArg } from "../../_shared/required-arg.mjs";


export default {
  prompt: async ({ args }) => {
    return {
      appName: args.appName ?? "",
      mainTsPath: requiredPathArg(args, "mainTsPath", "subsystem jobs"),
      configPath: args.configPath ?? "codegen.config.yaml",
      // Hygen's skip_if treats any non-empty string as truthy, so we send an
      // empty string when the file doesn't exist (CLI already does this).
      workerExists: args.workerExists ?? "",
      // #513: the worker lands at `src/worker.ts` (inside the default tsconfig
      // include, next to `app.module.ts`); the CLI always passes an absolute
      // --workerPath, this fallback only guards a direct hygen invocation.
      workerPath: requiredPathArg(args, "workerPath", "subsystem jobs"),
    };
  },
};
