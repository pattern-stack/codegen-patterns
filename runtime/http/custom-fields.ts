/**
 * The `fields` of a request and of an answer (FIELDS-2). Which keys a tenant has and what each takes is in the database, so
 * the schema holds the kinds of value alone, and the store (`base-classes/custom-fields.ts`) refuses the rest, with the
 * same body. Framework-free.
 */
import { z } from 'zod';

export const customFieldsInputSchema = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]))
  .describe('Custom fields, by key. One left out stays as it is; null clears it. A number may be text ("1200.50"), an option is its key, several choices are a list of keys.');

export const customFieldsOutputSchema = z
  .record(z.string(), z.union([z.string(), z.boolean(), z.array(z.string())]))
  .describe('The custom fields that have a value, by key. A number is text.');
