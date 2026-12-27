// HTTP-1: what the browser can ask for. The backend refuses a key its route doesn't take, so what it would refuse must not
// compile here. Every refusal is a real `@ts-expect-error`: `tsc` reports one that nothing needs (TS2578).
import type { Account } from '../apps/frontend/src/generated/rows/index';
import { accountApi, meetingApi, type MeetingWithBase } from '../apps/frontend/src/generated/api/index';
import { useAccountList, useCreateAccount, useUpdateAccount, useUpdateMeeting } from '../apps/frontend/src/generated/entities/index';

export function usageOfAList() {
	// A page, sorted, with an include.
	const page = accountApi.list({ page: 2, pageSize: 20, sort_by: 'name', sort_order: 'asc', include: 'contacts' });
	const hook = useAccountList({ page: 2, pageSize: 20, orderBy: { field: 'name', direction: 'asc' } });
	// @ts-expect-error a list takes no filter: declare a search
	accountApi.list({ name: 'Initech' });
	// @ts-expect-error nor does its hook, whose `where` would be sent as one
	useAccountList({ where: { name: 'Initech' } });
	return { page, hook };
}

export function usageOfAWrite(account: Account, meeting: MeetingWithBase) {
	// The fields that change, by any of the ways in.
	accountApi.create({ name: 'Initech' });
	accountApi.update(account.id, { name: account.name });
	useCreateAccount().mutate({ name: 'Initech' });
	useUpdateAccount().mutate({ id: account.id, data: { name: 'Initech 2' } });
	useUpdateMeeting().mutate({ id: meeting.id, data: { title: 'Weekly', source: meeting.source } });

	// @ts-expect-error a row is no body: the backend refuses its id and every other column it sets itself
	accountApi.update(account.id, account);
	// @ts-expect-error nor is it a create's
	accountApi.create(account);
	// @ts-expect-error the hook takes what the client takes
	useUpdateAccount().mutate({ id: account.id, data: account });
	// @ts-expect-error a child's row neither, its base's columns included
	meetingApi.update(meeting.id, meeting);
	// @ts-expect-error through its hook as well
	useUpdateMeeting().mutate({ id: meeting.id, data: meeting });
	// @ts-expect-error a misspelt field
	accountApi.create({ nmae: 'Initech' });
}
