/**
 * What a sink asks of each day before it writes it (DATE-1). A synced record's day is text, and `new Date(raw).toISOString()`
 * compiles, stores the right day and is a change on every run. The generated sink calls this on what `buildWrite`
 * returned, so an author's own `buildWrite` is checked too, and the item fails by the field's name. The message never holds the
 * value: it is a customer's, and a run's log gets the message.
 */

import { requestDay } from '../../http/request';

/** Throws at the first of `fields` that holds something that is no day. `null` and `undefined` hold nothing. */
export function assertDays<T extends object>(write: T, fields: readonly (keyof T & string)[]): void {
  for (const field of fields) {
    const value = write[field];
    if (value === null || value === undefined) continue;
    const day = requestDay.safeParse(value);
    if (!day.success) {
      throw new Error(`'${field}' holds no day: ${day.error.issues[0]!.message}`);
    }
  }
}
