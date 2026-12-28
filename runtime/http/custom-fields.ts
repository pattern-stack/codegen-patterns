/**
 * The `fields` of a request and of an answer (FIELDS-2). Which keys a tenant has and what each takes is in the database, so
 * the schema holds the kinds of value alone, and the store (`base-classes/custom-fields.ts`) refuses the rest, with the
 * same body. Framework-free.
 */
import { z } from 'zod';

import { MAX_MATCHES } from '../base-classes/custom-field-values';

const VALUE = [z.string(), z.number(), z.boolean(), z.array(z.string())] as const;
const values = z.record(z.string(), z.union([...VALUE, z.null()]));
const matches = z.record(z.string(), z.union(VALUE, { error: 'Takes a value to match: text, a number, true or false, or a list of option keys.' }));

export const customFieldsInputSchema = values
  .describe('Custom fields, by key. One left out stays as it is; null clears it. A number may be text ("1200.50"), an option is its key, several choices are a list of keys.');

export const customFieldsOutputSchema = z
  .record(z.string(), z.union([z.string(), z.boolean(), z.array(z.string())]))
  .describe('The custom fields that have a value, by key. A number is text.');

/**
 * What a search filters by. Zod drops a key named `__proto__` from a record: a write loses nothing by it, since no field has
 * that key, but a filter that is dropped answers with rows nobody asked for. So it is refused here, before Zod reads it.
 * The type is given, since `preprocess` alone would tell a caller that it takes anything.
 */
export const customFieldsFilterSchema = z
  .preprocess((sent, ctx) => {
    if (typeof sent === 'object' && sent !== null && Object.hasOwn(sent, '__proto__')) {
      ctx.addIssue({ code: 'unrecognized_keys', keys: ['__proto__'], path: ['__proto__'], message: 'There is no such custom field.', input: { ...sent } });
    }
    return sent;
  }, matches)
  .describe(
    `Custom fields to match, by key, each exactly. An option is its key, and several choices are a list of keys: only records with all of them match. A number may be text ("1200.50"). At most ${MAX_MATCHES} values in all, each key in a list being one.`,
  ) as unknown as z.ZodType<z.output<typeof matches>, z.input<typeof matches>>;
