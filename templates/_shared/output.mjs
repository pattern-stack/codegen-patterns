/**
 * How the controllers and the commands print an answer that is a whole row (HTTP-1): a write's, a family child's, one with
 * its custom fields. Where the entity keeps a column back, the row goes through its `public<Entity>`
 * (`<generated>/public.ts`); where it keeps none, the call is the answer and is printed as it was.
 */
export function wholeRowAnswers({ picksOutput, publicName }) {
  if (!picksOutput) {
    return { picks: false, thunk: '() =>', type: (row) => row, row: (call) => call, page: (call) => call };
  }
  return {
    picks: true,
    /** How a command's `attempt(…)` opens over one of the calls below. */
    thunk: 'async () =>',
    type: (row) => `RuntimePublicRow<${row}>`,
    row: (call) => `${publicName}(await ${call})`,
    page: (call) => `publicPage(await ${call}, ${publicName})`,
  };
}
