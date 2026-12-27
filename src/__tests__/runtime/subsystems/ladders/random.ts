/**
 * Random cases that can be repeated and made small. A case is drawn from a list of numbers, and the list from a seed.
 * When one fails, the list is cut down for as long as the case still fails, so what is printed is a small case.
 *
 *   LADDER_SEED=123 bun test …     draws other cases
 */

/** Every draw is a number from 0. Past the end of the list it is 0, so a shorter list makes a smaller case. */
export class Draw {
  readonly drawn: number[] = [];
  constructor(private readonly next: (max: number) => number) {}

  /** 0 to `max`, both included. */
  number(max: number): number {
    const value = this.next(max);
    this.drawn.push(value);
    return value;
  }
  /** The first of the list is the simplest. */
  oneOf<T>(list: readonly T[]): T {
    return list[this.number(list.length - 1)] as T;
  }
  chance(): boolean {
    return this.number(1) === 1;
  }
  /** Between `min` and `max` of what `make` makes. */
  list<T>(min: number, max: number, make: (index: number) => T): T[] {
    return Array.from({ length: min + this.number(max - min) }, (_, index) => make(index));
  }
  /** Some of the list, at least `min`, in any order. */
  some<T>(list: readonly T[], min: number): T[] {
    const left = [...list];
    return this.list(min, list.length, () => left.splice(this.number(left.length - 1), 1)[0] as T);
  }
}

const SEED = Number(process.env.LADDER_SEED ?? 20261223);

/** mulberry32: a small generator that gives the same numbers for the same seed everywhere. */
function generator(seed: number): (max: number) => number {
  let state = seed >>> 0;
  return (max) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % (max + 1);
  };
}

const replay = (numbers: readonly number[]) => {
  let at = 0;
  return new Draw((max) => Math.min(numbers[at++] ?? 0, max));
};

/** Checks `holds` on many random cases. On a failure it prints the seed and the smallest case it can find. */
export async function forAll<T>(make: (draw: Draw) => T, holds: (value: T) => void | Promise<void>, { runs = 400 } = {}): Promise<void> {
  const failure = async (draw: Draw): Promise<{ value: T; error: unknown } | null> => {
    const value = make(draw);
    try {
      await holds(value);
      return null;
    } catch (error) {
      return { value, error };
    }
  };
  for (let run = 0; run < runs; run++) {
    const draw = new Draw(generator(SEED + run));
    const failed = await failure(draw);
    if (!failed) continue;
    let smallest: { numbers: readonly number[]; value: T; error: unknown } = { numbers: draw.drawn, ...failed };
    for (let tries = 0, smaller = true; smaller && tries < 3000; ) {
      smaller = false;
      for (const numbers of cutDown(smallest.numbers)) {
        if (++tries >= 3000) break;
        const again = replay(numbers);
        const stillFails = await failure(again);
        if (!stillFails) continue;
        smallest = { numbers, ...stillFails };
        smaller = true;
        break;
      }
    }
    throw new Error(
      `failed on random case ${run} of LADDER_SEED=${SEED}. The smallest case that fails:\n${JSON.stringify(smallest.value, null, 2)}\n${String(
        smallest.error instanceof Error ? smallest.error.message : smallest.error,
      )}`,
      { cause: smallest.error },
    );
  }
}

/** Shorter lists first, then the same list with one number lower. */
function* cutDown(numbers: readonly number[]): Generator<readonly number[]> {
  for (let size = numbers.length; size >= 1; size = size >> 1) {
    for (let at = 0; at + size <= numbers.length; at += size) yield [...numbers.slice(0, at), ...numbers.slice(at + size)];
  }
  for (const [at, number] of numbers.entries()) {
    for (const lower of new Set([0, number >> 1, number - 1])) {
      if (lower >= 0 && lower < number) yield numbers.with(at, lower);
    }
  }
}
