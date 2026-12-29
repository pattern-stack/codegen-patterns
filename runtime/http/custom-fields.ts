/**
 * The `fields` of a request and of an answer (FIELDS-2). Which keys a tenant has and what each takes is in the database, so
 * the schema holds the kinds of value alone, and the store (`base-classes/custom-fields.ts`) refuses the rest, with the
 * same body. Framework-free.
 */
import { z } from 'zod';

import { MAX_MATCHES } from '../base-classes/custom-field-values';
import { isRange, RANGE_WORD_LIST, RANGE_WORDS, type RangeWord } from '../base-classes/filter-ranges';
import { refuseProtoKey } from './request';

const VALUE = [z.string(), z.number(), z.boolean(), z.array(z.string())] as const;
const values = z.record(z.string(), z.union([...VALUE, z.null()]));
/** Which words a range has, and which types have one, the store says, by name; so any word gets as far as it. */
const range = z.record(z.string(), z.union([z.string(), z.number()])) as unknown as z.ZodType<
  Partial<Record<RangeWord, string | number>>,
  Partial<Record<RangeWord, string | number>>
>;
const matches = z.record(
  z.string(),
  z.union([...VALUE, range], {
    error: (issue) =>
      isRange(issue.input)
        ? `A range takes ${RANGE_WORD_LIST}, each text or a number.`
        : 'Takes a value to match: text, a number, true or false, or a list of option keys.',
  }),
);
const rangeWords = Object.entries(RANGE_WORDS).map(([word, { says }]) => `${word} (${says})`).join(', ');

export const customFieldsInputSchema = values
  .describe('Custom fields, by key. One left out stays as it is; null clears it. A number may be text ("1200.50"), an option is its key, several choices are a list of keys.');

export const customFieldsOutputSchema = z
  .record(z.string(), z.union([z.string(), z.boolean(), z.array(z.string())]))
  .describe('The custom fields that have a value, by key. A number is text.');

/**
 * What a search filters by. A write loses nothing by a key `__proto__` that Zod drops, since no field has that key; a filter
 * does, so it is refused, of the fields and of one field's range. The type is given, since `preprocess` alone would tell a caller that it takes anything.
 */
export const customFieldsFilterSchema = z
  .preprocess((sent, ctx) => {
    refuseProtoKey(sent, ctx, 'There is no such custom field.');
    for (const [key, one] of isRange(sent) ? Object.entries(sent) : []) {
      refuseProtoKey(one, ctx, `A range has no '__proto__': it takes ${RANGE_WORD_LIST}.`, [key]);
    }
    return sent;
  }, matches)
  .describe(
    `Custom fields to match, by key, each exactly. An option is its key, and several choices are a list of keys: only records with all of them match. A number may be text ("1200.50"). A number, a day or a moment also takes a range, an object of ${rangeWords}. At most ${MAX_MATCHES} values in all, each key in a list and each end of a range being one.`,
  ) as unknown as z.ZodType<z.output<typeof matches>, z.input<typeof matches>>;
