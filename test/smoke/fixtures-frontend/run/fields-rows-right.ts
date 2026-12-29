/**
 * Which changes of a workspace's custom fields leave the rows a page holds as right as rows read now, held to the emitted
 * `rowsStillRight` one by one. (A change that was never read, or is gone again: `fields-live.ts`.)
 */
import { Window } from 'happy-dom';

Object.defineProperty(globalThis, 'window', { value: new Window({ url: 'https://app.test/' }), configurable: true, writable: true });

const { rowsStillRight } = await import('../apps/frontend/src/generated/custom-fields');
type Field = Parameters<typeof rowsStillRight>[0][number];

const option = (id: string, key: string, label?: string) => ({ id, key, ...(label && { label }) });
const budget: Field = { id: 'f1', key: 'budget', type: 'number' };
const stage: Field = { id: 'f2', key: 'stage', type: 'choice', options: [option('o1', 'new'), option('o2', 'won'), option('o3', 'lost')] };
const had = [budget, stage];
const options = (...now: NonNullable<Field['options']>): Field[] => [budget, { ...stage, options: now }];
const [first, second, third] = stage.options!;

const cases: [string, readonly Field[], boolean][] = [
	['nothing', had, true],
	['the fields in another order', [stage, budget], true],
	['a label of a field', [{ ...budget, label: 'Budget' }, stage], true],
	['a label of an option', options({ ...first!, label: 'New' }, second!, third!), true],
	['an option added at the end', options(first!, second!, third!, option('o4', 'held')), true],
	['an option added at the start', options(option('o4', 'held'), first!, second!, third!), true],
	['a field renamed', [{ ...budget, key: 'spend' }, stage], false],
	['a field of another type', [{ ...budget, type: 'text' }, stage], false],
	['a field retired', [stage], false],
	['a field restored, or a new one', [...had, { id: 'f3', key: 'due', type: 'date' }], false],
	['a field deleted and made again under its key', [{ ...budget, id: 'f9' }, stage], false],
	['two fields that swapped keys', [{ ...budget, key: 'stage' }, { ...stage, key: 'budget' }], false],
	['an option renamed', options(first!, { ...second!, key: 'sold' }, third!), false],
	['an option retired', options(first!, third!), false],
	['the last option retired', options(first!, second!), false],
	['the options in another order', options(second!, first!, third!), false],
	['an option deleted and made again under its key', options(first!, option('o9', 'won'), third!), false],
	['two options that swapped keys', options({ ...first!, key: 'won' }, { ...second!, key: 'new' }, third!), false],
];

const wrong = cases.filter(([, now, right]) => rowsStillRight(had, now) !== right).map(([what, , right]) => `${what}: the rows should ${right ? 'stay' : 'be read anew'}`);
if (wrong.length > 0) throw new Error(wrong.join('\n'));
console.log(`fields rows right OK: ${cases.length} changes of the fields, each held to whether the rows stay`);
process.exit(0);
