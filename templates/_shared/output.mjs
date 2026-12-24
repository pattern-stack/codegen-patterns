/**
 * How the controllers and the commands print an answer that is a whole row (HTTP-1): a write's, a family child's, one with
 * its custom fields. Where the entity keeps a column back, the row goes through the runtime's `pickOutput`; where it
 * keeps none, the call is the answer and is printed as it was.
 *
 * Each printer takes the call and, for a read that takes one, the name of the resolved include.
 */
export function wholeRowAnswers({ picksOutput, outputSchema, outputDto }) {
  const included = (include) => (include ? `, ${include}` : '');
  if (!picksOutput) {
    return { picks: false, thunk: '() =>', type: (row) => row, row: (call) => call, rows: (call) => call, page: (call) => call };
  }
  return {
    picks: true,
    /** How a command's `attempt(…)` opens over one of the calls below. */
    thunk: 'async () =>',
    type: (row) => `RuntimeOutputOf<${row}, ${outputDto}>`,
    row: (call, include) => `pickOutput(${outputSchema}, await ${call}${included(include)})`,
    rows: (call, include) => `(await ${call}).map((row) => pickOutput(${outputSchema}, row${included(include)}))`,
    page: (call, include) => `pickOutputPage(${outputSchema}, await ${call}${included(include)})`,
  };
}
