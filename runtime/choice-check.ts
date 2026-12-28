/**
 * The CHECK that holds a text column to its choices, for the tables this package ships (the subsystems'). A choice is text
 * with a CHECK, never an enum type, so the list can change. Loads no Nest.
 */

import { sql } from 'drizzle-orm';
import { check, type ExtraConfigColumn } from 'drizzle-orm/pg-core';

/**
 * `<table>_<column>_in`. `choices` is the list the column declares (`text(…, { enum })`): a table's callback hands out
 * columns that don't carry it.
 */
export function choiceCheck(table: string, column: ExtraConfigColumn, choices: readonly string[]) {
  const list = choices.map((value) => `'${value.replace(/'/g, "''")}'`).join(', ');
  return check(`${table}_${column.name}_in`, sql`${column} IN (${sql.raw(list)})`);
}
