/**
 * The schema of a filter whose type has an order: the value it took, or an object of the four words
 * (`base-classes/filter-ranges.ts`), each end read as the value is. Framework-free.
 */
import { z } from 'zod';

import { isRange, type Ranged, readRangeWords } from '../base-classes/filter-ranges';
import { MOMENT_END, requestMoment } from './request';

/** What an end should have been, where that says more than the value's own words: a day alone says no moment. */
const END_TAKES: ReadonlyMap<z.ZodType, string> = new Map([[requestMoment, `expected ${MOMENT_END}`]]);

export function ranged<S extends z.ZodType>(value: S): z.ZodType<Ranged<z.output<S>>, Ranged<z.input<S>>> {
  const schema = z.unknown().transform((sent, ctx) => {
    if (!isRange(sent)) {
      const read = value.safeParse(sent);
      if (read.success) return read.data;
      // The value's own refusals, as they were before it took a range.
      for (const issue of read.error.issues) ctx.addIssue(issue as unknown as Parameters<typeof ctx.addIssue>[0]);
      return z.NEVER;
    }
    const { ends, wrong } = readRangeWords(sent);
    const read = ends.map(([word, end]) => [word, value.safeParse(end)] as const);
    // Both ends may be wrong in one way, which is told once.
    const refusals = new Set([...wrong, ...read.flatMap(([, one]) => (one.success ? [] : [END_TAKES.get(value) ?? one.error.issues[0]!.message]))]);
    for (const message of refusals) ctx.addIssue({ code: 'invalid_value', values: [], message });
    return refusals.size > 0 ? z.NEVER : Object.fromEntries(read.map(([word, one]) => [word, one.data]));
  });
  // A client is shown the value's own form, marked as one that takes a range. How to ask one is said once, not per filter.
  schema._zod.processJSONSchema = (ctx, json) => {
    const { $schema: _, ...own } = z.toJSONSchema(value, { io: 'input', unrepresentable: 'any', target: ctx.target, override: ctx.override });
    Object.assign(json, own, { takes_range: true });
  };
  return schema as unknown as z.ZodType<Ranged<z.output<S>>, Ranged<z.input<S>>>;
}
