/**
 * The program `calendar-date.test.ts` runs in a zone of its own (`TZ`): it writes two appointments (the second copies a day of the first) through the generated
 * repository, reads their days back plainly, through a relation and by a finder, and prints them as one JSON line.
 *
 *   bun calendar-date.script.ts <database url>
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.argv[2] });
const { relations } = await import('@gen/generated/relations');
const { AppointmentRepository } = await import('@gen/modules/appointments/appointment.repository');
const repo: any = new AppointmentRepository(drizzle({ client: pool, relations }) as any);

const startsAt = new Date('2027-03-12T09:30:00Z');
// `remind_on` is left to its default.
const first = await repo.create({ title: 'first', startsAt, bookedFor: '2027-03-12' });
const second = await repo.create({ title: 'second', startsAt, bookedFor: '2027-03-28', followsId: first.id });

const plain = await repo.findById(first.id);
const related = await repo.findById(second.id, { with: { follows: true } });
const found = await repo.findByBookedFor('2027-03-12');
// A reference to a row that isn't there: the key over the copied day refuses it (23503).
const missing = await repo.create({ title: 'third', startsAt, followsId: crypto.randomUUID() }).then(
  () => 'stored',
  (error: any) => {
    let cause = error;
    while (cause && !cause.code) cause = cause.cause;
    return cause?.code ?? error.message;
  },
);
const { rows: stored } = await pool.query('select booked_for::text as "bookedFor", remind_on::text as "remindOn" from appointments order by title');
await pool.end();

const days = (row: { bookedFor: unknown; remindOn: unknown }) => ({ bookedFor: row.bookedFor, remindOn: row.remindOn });
console.log(
  JSON.stringify({
    offset: new Date('2027-03-12T00:00:00Z').getTimezoneOffset(),
    created: days(first),
    plain: days(plain),
    related: days(related.follows),
    found: found.map(days),
    copied: second.followedRemindOn,
    missing,
    stored,
  }),
);
