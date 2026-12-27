/**
 * The order ladders are worked out in (ADR-050 §3, §6): one that another reads comes before it, so a question about a
 * tier is answered from the same evaluation and never from a stored membership.
 */

/** Ladders that read each other in a circle. A freeze refuses the version that would close it. */
export class LadderLoopError extends Error {
  override readonly name = 'LadderLoopError';
  constructor(
    /** The ladders in reading order; the last one reads the first. */
    readonly loop: readonly string[],
  ) {
    super(`these ladders read each other in a circle: ${[...loop, loop[0]].join(' → ')}`);
  }
}

/**
 * Rounds of ladders. The first round reads no other ladder; each later one reads only ladders of earlier rounds, so all
 * of a round can be read in one go. `reads` has every ladder, each with the ladders it reads.
 */
export function evaluationOrder(reads: ReadonlyMap<string, readonly string[]>): readonly (readonly string[])[] {
  const rounds: string[][] = [];
  const left = new Set(reads.keys());
  const waitsFor = (ladderId: string) => (reads.get(ladderId) ?? []).filter((read) => left.has(read));
  while (left.size > 0) {
    const round = [...left].filter((ladderId) => waitsFor(ladderId).length === 0);
    if (round.length === 0) throw new LadderLoopError(loopAmong(left, waitsFor));
    for (const ladderId of round) left.delete(ladderId);
    rounds.push(round);
  }
  return rounds;
}

/** Everyone left waits for someone left, so following that comes back to a ladder already seen. */
function loopAmong(left: ReadonlySet<string>, waitsFor: (ladderId: string) => readonly string[]): readonly string[] {
  const path: string[] = [];
  let at = [...left][0] as string;
  while (!path.includes(at)) {
    path.push(at);
    at = waitsFor(at)[0] as string;
  }
  return path.slice(path.indexOf(at));
}
