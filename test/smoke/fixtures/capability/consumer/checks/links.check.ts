/**
 * Type-level checks for a link with a scoped end (LINK-1), compiled by the smoke's `tsc` leg — never executed.
 *
 * `contact` soft-deletes, so `meeting_contact` is in scope only while its contact is. Two things follow, and each is
 * wrong in a way only the compiler can see: a link that was read has its contact, and a link repository that doesn't
 * say what its ends are is not one that reads them unscoped.
 */
import {
	JunctionIntegrationRepository,
	type JunctionIntegrationConfig,
} from '__RUNTIME_BASE_CLASSES__/junction-integration-repository';
import { contacts } from '@modules/contacts/contact.entity';
import { meetingContacts, type MeetingContact } from '@modules/meeting-contacts/meeting-contact.entity';
import type { MeetingContactRepository } from '@modules/meeting-contacts/meeting-contact.repository';
import { meetings } from '@modules/meetings/meeting.entity';
import { rootScope, SCOPES, type Relations } from '../generated/relations';

type Db = ConstructorParameters<typeof MeetingContactRepository>[0];

/** The hop to an end is never null: no `?.` and no `!` on `contact`. */
export async function attendeeEmails(db: Db, meetingId: string): Promise<string[]> {
	const links = await db.query.meetingContacts.findMany({
		where: { AND: [{ meetingId }, rootScope.meetingContacts('attendeeEmails')] },
		with: { contact: true },
	});
	return links.map((link) => link.contact.email);
}

abstract class HandWrittenLinks extends JunctionIntegrationRepository<MeetingContact, typeof meetingContacts, Relations, object, object> {
	readonly table = meetingContacts;
	protected readonly integrationConfig: JunctionIntegrationConfig = {
		left: { column: 'meetingId', refTable: meetings },
		right: { column: 'contactId', refTable: contacts },
		roleColumn: null,
	};
}

export class ScopedLinks extends HandWrittenLinks {
	protected override readonly behaviors = {
		timestamps: true,
		softDelete: false,
		userTracking: false,
		tenantScoped: false as const,
		ends: SCOPES.meetingContacts.ends,
	};
}

export class LinksThatNeverSay extends HandWrittenLinks {
	// @ts-expect-error — `ends` is required: without it this repository would read every link there is
	protected override readonly behaviors = {
		timestamps: true,
		softDelete: false,
		userTracking: false,
		tenantScoped: false as const,
	};
}
