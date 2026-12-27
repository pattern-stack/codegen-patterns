/**
 * Type-level checks for the library `Communication` capability (CAP-3),
 * compiled by the smoke's `tsc` leg — never executed.
 *
 * `findByRole`'s `role` is typed by the generated `communicationConfig.roles`
 * keys, on the repository AND through the generated service forwarder. Each
 * `@ts-expect-error` below must be consumed: if the role parameter ever widens
 * back to `string`, the directive is unused and `tsc` fails (TS2578).
 */
import type { MeetingRepository } from '@modules/meetings/meeting.repository';
import type { MeetingService } from '@modules/meetings/meeting.service';
import type { Meeting } from '@modules/meetings/meeting.entity';
import { MeetingShapes } from '@modules/meetings/meeting.shapes';

export async function rolesAreTyped(repo: MeetingRepository, service: MeetingService): Promise<Meeting[]> {
	const attended: Meeting[] = await repo.findByRole('attendees', 'contact-id');
	const hosted: Meeting[] = await service.findByRole('host', 'contact-id');
	const about: Meeting[] = await service.findByRole('about', 'account-id');
	// @ts-expect-error — not a declared role of meeting
	await repo.findByRole('organizer', 'contact-id');
	// @ts-expect-error — not a declared role, through the service forwarder
	await service.findByRole('atendees', 'contact-id');
	const participants = await service.participants('meeting-id');
	const roles: string[] = participants.map((p) => p.role);
	void roles;
	return [...attended, ...hosted, ...about];
}

/**
 * A role reads through the repository like any relation (CAP-2 edge, LAYER-1's replacement for the deleted
 * `meetingService.host(id)`): one statement, the actor on the row. A to-one role is the actor's reference in
 * `detailed`; a many-role is the list through its junction. If the role edge goes, each key is a TS2353.
 */
export async function rolesReadThroughTheRepository(repo: MeetingRepository, service: MeetingService): Promise<string[]> {
	const row = await repo.findById('meeting-id', { with: { host: true, about: true, attendees: true } });
	const hostEmail: string | undefined = row?.host?.email;
	const aboutName: string | undefined = row?.about?.name;
	const attendeeEmails: string[] = row?.attendees.map((c) => c.email) ?? [];
	const detailed = await service.findById('meeting-id', MeetingShapes.detailed);
	const hostId: string | undefined = detailed?.host?.id;
	// @ts-expect-error — the detailed shape carries the host's reference, not its columns
	void detailed?.host?.email;
	// @ts-expect-error — not a role or relation of meeting
	await repo.findById('meeting-id', { with: { organizer: true } });
	return [hostEmail ?? '', aboutName ?? '', ...attendeeEmails, hostId ?? ''];
}
