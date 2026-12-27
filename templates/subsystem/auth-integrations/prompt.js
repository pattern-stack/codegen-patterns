/**
 * Hygen prompt.js — #287 auth-integrations starter scaffold.
 *
 * Locals are resolved by the CLI
 * (src/cli/shared/auth-integrations-scaffold-locals.ts) and forwarded as
 * CLI args. The vendor copies (runtime/connections/** + connection.yaml)
 * happen in subsystem.ts (`runAuthIntegrationsScaffold`); this template
 * folder only injects the TODO comment block into app.module.ts.
 *
 * Invoked via:
 *   bunx hygen subsystem auth-integrations \
 *     --appName <string> \
 *     --appModulePath <abs> \
 *     --connectionsAuthModuleImport <specifier>
 */

import { requiredPathArg } from "../../_shared/required-arg.mjs";

export default {
  prompt: async ({ args }) => {
    return {
      appName: args.appName ?? "",
      appModulePath: requiredPathArg(args, "appModulePath", "subsystem auth-integrations"),
      connectionsAuthModuleImport: requiredPathArg(args, "connectionsAuthModuleImport", "subsystem auth-integrations"),
    };
  },
};
