/**
 * What the entity templates would refuse, without rendering (CLI-2 §2, #925).
 *
 * `bun render-inputs.mjs <entity yaml>…`, run in the project's root with `$CODEGEN_CONFIG_PATH` set, as Hygen is. It calls
 * the entity prompt for each file, exactly as Hygen does, and writes nothing: the prompt is where an index name over
 * 63 bytes, a unique on a column that isn't there and the rest are refused, so the pre-flight asks it rather than
 * keeping a copy of its rules. A run per project, not per entity: the prompt's own caches are per process.
 *
 * The answer is the last line of stdout, after {@link RENDER_INPUTS_MARK}: `[{ file, message }]`, one per refusal. The
 * mark is there because a project's pattern files run in this process, and may print.
 */
import generator from '../entity/new/prompt.js';

export const RENDER_INPUTS_MARK = '@@codegen-render-inputs ';

if (import.meta.main) {
  const refusals = [];
  for (const file of process.argv.slice(2)) {
    try {
      await generator.prompt({ args: { yaml: file } });
    } catch (err) {
      refusals.push({ file, message: err instanceof Error ? err.message : String(err) });
    }
  }
  console.log(`\n${RENDER_INPUTS_MARK}${JSON.stringify(refusals)}`);
}
