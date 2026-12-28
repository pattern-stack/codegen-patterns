/**
 * The vendors: each surface's records in memory, every key of the package's canonical type. `Required<…>`, so that a key added
 * to one, optional or not, fails `tsc` here until it is given. CRM has no canonical type: its record is the app's own.
 */
import type { CanonicalMeeting } from '@pattern-stack/codegen-calendar';
import type { CanonicalEmail } from '@pattern-stack/codegen-mail';
import type { CanonicalMessage } from '@pattern-stack/codegen-messaging';
import type { CanonicalTranscript } from '@pattern-stack/codegen-transcript';

export const WHEN = new Date('2027-03-12T10:00:00.000Z');
const LATER = new Date('2027-03-12T11:00:00.000Z');
const three = <R>(one: (n: number) => R): R[] => [one(1), one(2), one(3)];

export const accounts = three((n) => ({ externalId: `acc-${n}`, name: `account ${n}`, industry: 'printing', employees: 40, tags: ['paper', 'ink'] }));

export const meetings = three<Required<CanonicalMeeting>>((n) => ({
	externalId: `mtg-${n}`,
	title: `meeting ${n}`,
	description: 'agenda',
	startAt: WHEN,
	endAt: LATER,
	organizerEmail: 'host@mail.example',
	attendeeEmails: ['guest@mail.example'],
	location: 'the hall',
	status: 'confirmed',
}));

export const emails = three<Required<CanonicalEmail>>((n) => ({
	externalId: `eml-${n}`,
	threadId: 'thread-1',
	messageId: `<${n}@mail.example>`,
	fromEmail: 'host@mail.example',
	fromName: 'Host',
	toEmails: ['guest@mail.example', 'second@mail.example'],
	ccEmails: ['copy@mail.example'],
	subject: `email ${n}`,
	snippet: 'first words',
	bodyText: 'words',
	bodyHtml: '<p>words</p>',
	isRead: true,
	isStarred: false,
	labels: ['inbox', 'important'],
	receivedAt: WHEN,
	sentAt: WHEN,
}));

export const transcripts = three<Required<CanonicalTranscript>>((n) => ({
	externalId: `trn-${n}`,
	meetingExternalId: 'mtg-1',
	title: `transcript ${n}`,
	occurredAt: WHEN,
	duration: 60,
	language: 'en',
	// One member left undefined: what the database keeps of it has no such member, and it is no change at the next read.
	segments: [
		{ speaker: 'Host', speakerEmail: 'host@mail.example', text: 'good morning', startMs: 0, endMs: 1500 },
		{ speaker: 'Guest', speakerEmail: undefined, text: 'and to you', startMs: 1500, endMs: 2750 },
	],
	fullText: `words ${n}`,
	summary: 'a greeting',
	attendeeEmails: ['guest@mail.example'],
	organizerEmail: 'host@mail.example',
	externalLink: 'https://scribe.example/1',
}));

export const messages = three<Required<CanonicalMessage>>((n) => ({
	externalId: `msg-${n}`,
	channelExternalId: 'channel-1',
	authorExternalId: 'author-1',
	authorEmail: 'host@mail.example',
	occurredAt: WHEN,
	threadExternalId: 'thread-1',
	text: `message ${n}`,
	mentionExternalIds: ['author-2'],
	subtype: 'note',
	reactions: [{ emoji: 'wave', count: 2 }],
	files: [{ externalId: 'file-1', name: undefined, mime: 'text/plain' }],
	editedAt: LATER,
	// A message with a time here was deleted at the source: `check.ts` gives one its time on a later run.
	deletedAt: null,
	visibility: 'public',
	isAppAuthored: false,
}));
