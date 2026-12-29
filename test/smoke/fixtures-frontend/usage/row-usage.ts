// The generated row types, as an app uses them: each shape a REST read answers with, the types of what the hooks, the
// lookups and the resolvers hand out, and a day that is its text beside a moment that is a `Date`. Every refusal is a real `@ts-expect-error`.
import { accountApi, accountNoteApi } from '../apps/frontend/src/generated/api/index';
import { useAccount, useAccountList, useContact } from '../apps/frontend/src/generated/entities/index';
import type {
	Account,
	AccountDetailed,
	AccountNoteAsPart,
	AccountReference,
	AccountSummary,
	Contact,
	ContactCached,
	Opportunity,
	OpportunityTag,
} from '../apps/frontend/src/generated/rows/index';
import { createResolvers, resolveOpportunityRefs } from '../apps/frontend/src/generated/store/module-index';

export async function shapesOfRead(id: string) {
	const page = await accountApi.list();
	const summary: AccountSummary | undefined = page.items[0];
	const parent: AccountReference | null | undefined = summary?.parentAccount;
	const renews: string | null | undefined = parent?.renewsOn;
	const checked: Date | null | undefined = parent?.checkedAt;
	// @ts-expect-error a summary has no part
	summary?.notes;

	const detailed: AccountDetailed = await accountApi.get(id);
	const notes: AccountNoteAsPart[] = detailed.notes;
	const noted: string | null | undefined = notes[0]?.notedOn;
	const note = await accountNoteApi.get(id);
	const owner: AccountReference = note.account;

	// @ts-expect-error a choice is one of its values
	const status: AccountSummary['status'] = 'paused';
	const written: Account = await accountApi.update(id, { renewsOn: '2027-03-12', checkedAt: new Date() });
	// @ts-expect-error a day is sent as its text, never as a `Date`
	await accountApi.update(id, { renewsOn: new Date() });
	// @ts-expect-error what a write answers is the flat row: it has no related rows
	written.parentAccount;
	return { renews, checked, noted, owner, status };
}

// A `timezone: false` field from `<input type="datetime-local">`: its `Date` is read through the UTC fields, so the `Z`
// stores the time as typed. An empty input is no time.
export async function wallClockFromInput(id: string, input: { value: string }) {
	await accountApi.update(id, { checkedAt: input.value ? new Date(`${input.value}Z`) : null });
	// @ts-expect-error the page's field is a `Date`, not the input's text
	await accountApi.update(id, { checkedAt: input.value });
}

export function handedOut(id: string, opportunity: Opportunity, link: OpportunityTag) {
	// A live entity: the rows of its feed, which carry no related rows.
	const live: Account | undefined = useAccount(id).data;
	const list: Account[] = useAccountList().data;
	// @ts-expect-error
	live?.notes;
	// Over REST: what a list, one record and a write all have.
	const contact: ContactCached | undefined = useContact(id).data;
	const flat: Contact | ContactCached | undefined = contact;
	const account: string | null | undefined = createResolvers().account(id)?.renewsOn;
	const refs = resolveOpportunityRefs(opportunity, createResolvers());
	return { live, list, flat, account, refs: refs.account, link: link.opportunityId };
}
