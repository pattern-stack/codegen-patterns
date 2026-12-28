/** How long either side may lie still. Longer than a slow phone needs for the next piece, shorter than for ever. */
export const STALLED_AFTER = 5 * 60 * 1000;

/** Calls `then` when the wait for something took too long. Each `wait` starts the clock anew, `done` stops it. */
export function clock(after: number, then: () => void) {
  let timer: NodeJS.Timeout | undefined;
  return {
    wait() {
      clearTimeout(timer);
      timer = setTimeout(then, after);
      // It mustn't keep a server alive that is shutting down.
      timer.unref();
    },
    done() {
      clearTimeout(timer);
    },
  };
}
