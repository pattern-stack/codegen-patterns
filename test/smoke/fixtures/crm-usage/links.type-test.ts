/**
 * PART-3 — the three link forms' TYPES, in a real consumer project (consumer-skills/entities/links.md).
 *
 * Copied into the relationship smoke's `src/` and compiled by its `tsc` step, like `read-api.type-test.ts`. Each
 * assertion is one the deleted `relationship:` kind failed on the same YAML facts: the row, the DTOs and the schema
 * barrel disagreed with each other there (#771, #867, #942, #943, #944).
 */
import type { ContactRepository } from './modules/contacts/contact.repository';
import type { OpportunityRepository } from './modules/opportunities/opportunity.repository';
import type { ContactLink } from './modules/contact-links/contact-link.entity';
import type { ContactLinkOutputDto } from './modules/contact-links/dto/contact-link-output.dto';
import type { Employment } from './modules/employments/employment.entity';
import type { CreateEmploymentDto } from './modules/employments/dto/create-employment.dto';
import type { EmploymentOutputDto } from './modules/employments/dto/employment-output.dto';
import type { PersonOrganization } from './modules/person-organizations/person-organization.entity';
import type { PersonOrganizationRepository } from './modules/person-organizations/person-organization.repository';
import type { CreatePersonOrganizationDto } from './modules/person-organizations/dto/create-person-organization.dto';
import type { PersonOrganizationOutputDto } from './modules/person-organizations/dto/person-organization-output.dto';
import type { OpportunityContact } from './modules/opportunity-contacts/opportunity-contact.entity';
import type { OpportunityContactOutputDto } from './modules/opportunity-contacts/dto/opportunity-contact-output.dto';
// Two links with a `status` field, both through the one schema barrel (#944: two exports named `statusEnum`).
import { contactLinkStatusEnum, employmentStatusEnum } from './generated/schema';

type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
function assert<T extends true>(): T | undefined {
	return undefined;
}

declare const contactRepo: ContactRepository;
declare const opportunityRepo: OpportunityRepository;
declare const personOrganizationRepo: PersonOrganizationRepository;

/** An output DTO describes the row: a decimal, a date and a json-ish array have one type in both (#867). */
export function outputIsTheRow(): void {
	assert<Equal<EmploymentOutputDto, Pick<Employment, keyof EmploymentOutputDto>>>();
	assert<Equal<ContactLinkOutputDto, Pick<ContactLink, keyof ContactLinkOutputDto>>>();
	assert<Equal<OpportunityContactOutputDto, Pick<OpportunityContact, keyof OpportunityContactOutputDto>>>();
	assert<Equal<PersonOrganizationOutputDto, Pick<PersonOrganization, keyof PersonOrganizationOutputDto>>>();
}

export function fieldsKeepTheirRules(): void {
	// A date is a `Date` where it goes in and where it comes out (#771, #942), and a declared `valid_from` is sent.
	assert<Equal<CreateEmploymentDto['validFrom'], Date>>();
	assert<Equal<Employment['validFrom'], Date>>();
	// `nullable: false` with a default: never null in the row, and optional in the create (#943).
	assert<Equal<Employment['status'], 'active' | 'ended'>>();
	assert<Equal<CreateEmploymentDto['status'], 'active' | 'ended' | undefined>>();
	assert<Equal<(typeof employmentStatusEnum)['enumValues'], ['active', 'ended']>>();
	assert<Equal<(typeof contactLinkStatusEnum)['enumValues'], ['active', 'ended']>>();
}

/** The page's own file (links.md), between a tenant's row and one user's. */
export async function aScopedLink(): Promise<void> {
	assert<Equal<CreatePersonOrganizationDto['validFrom'], Date>>();
	assert<Equal<PersonOrganization['isActive'], boolean>>();
	assert<Equal<PersonOrganization['userId'], string>>();
	// Who made it and for which tenant come from the requester, never from a body.
	assert<Equal<Extract<keyof CreatePersonOrganizationDto, 'tenantId' | 'userId'>, never>>();
	// Either end can be out of reach while the link is not: another user's person, or a soft-deleted organization.
	const link = await personOrganizationRepo.findById('x', {
		columns: { isActive: true },
		with: { person: { columns: { name: true } }, organization: { columns: { name: true } } },
	});
	assert<Equal<typeof link, { isActive: boolean; person: { name: string } | null; organization: { name: string } | null } | null>>();
}

export async function linksAreInTheGraph(): Promise<void> {
	// The owner reads its links, and each link's far end, in one call.
	const opportunity = await opportunityRepo.findById('x', {
		columns: { name: true },
		with: { contacts: { columns: { role: true }, with: { contact: { columns: { email: true } } } } },
	});
	type Role = OpportunityContact['role'];
	assert<Equal<typeof opportunity, { name: string; contacts: Array<{ role: Role; contact: { email: string } }> } | null>>();

	// A self-link reads each way from its one end.
	const contact = await contactRepo.findById('x', {
		columns: { email: true },
		with: {
			linksFrom: { columns: { type: true }, with: { toContact: { columns: { email: true } } } },
			linksTo: { columns: { type: true }, with: { fromContact: { columns: { email: true } } } },
		},
	});
	type Kind = ContactLink['type'];
	assert<
		Equal<
			typeof contact,
			{
				email: string;
				linksFrom: Array<{ type: Kind; toContact: { email: string } }>;
				linksTo: Array<{ type: Kind; fromContact: { email: string } }>;
			} | null
		>
	>();
}
