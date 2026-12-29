/**
 * KEY-1: a table whose key names its own columns (`org_tasks`, a self-reference), or another table's that names it back
 * (`boards` and `cards`), keeps its row type. A row that became `any` would take any value, and tsc reports each
 * `@ts-expect-error` below as unused.
 */
import type { Board } from './modules/boards/board.entity';
import type { Card } from './modules/cards/card.entity';
import type { OrgTask } from './modules/org-tasks/org-task.entity';

// @ts-expect-error a name is a string
export const board: Board['name'] = 1;
// @ts-expect-error a title is a string
export const card: Card['title'] = 1;
// @ts-expect-error an id is a string
export const task: OrgTask['id'] = 1;
