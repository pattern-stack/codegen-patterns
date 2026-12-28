import type { CreateHouseholdDto } from '../modules/home/households/dto/create-household.dto';
import type { Household } from '../modules/home/households/household.entity';
import type { HouseholdService } from '../modules/home/households/household.service';
import type { MemberService } from '../modules/home/members/member.service';
import { userOf } from '../session'; // yours: the id of whoever signed in, or null
import type { GrantResolver } from '../shared/access/index';
import { namesUser, NOBODY, requireRequester, withAllTenants, type RequesterContext } from '../shared/base-classes/tenant-context';
import { personRequired } from '../shared/requester';
import type { DrizzleClient } from '../shared/types/drizzle';

export class MyHouseholds {
  constructor(
    private readonly db: DrizzleClient,
    private readonly access: GrantResolver,
    private readonly households: HouseholdService,
    private readonly members: MemberService,
  ) {}

  /** Your sign-in's answer: who sent this request, and in which household. */
  async asking(header: (name: string) => string | undefined): Promise<RequesterContext> {
    const userId = await userOf(header);
    if (userId === null) return NOBODY;
    // Anybody can write any id in the header. Only a member of that household gets it as their tenant.
    const member = (await this.membershipsOf(userId)).find((m) => m.householdId === header('x-household'));
    if (member === undefined) return { userId, roles: ['newcomer'] };
    return { userId, tenantId: member.householdId, roles: [member.role] };
  }

  /** Makes a household, with whoever asks as its first member. Both rows are saved, or neither is. */
  async start(input: CreateHouseholdDto): Promise<Household> {
    const userId = whoAsks();
    const founder = { userId, roles: ['founder'] };
    return this.db.transaction(async (tx) => {
      const household = await this.access.runAs(founder, () => this.households.create(input, tx));
      const inside = { ...founder, tenantId: household.id };
      await this.access.runAs(inside, () => this.members.create({ userId, role: 'owner' }, tx));
      return household;
    });
  }

  /** Every household whoever asks is a member of. */
  async mine(): Promise<Household[]> {
    const ids = (await this.membershipsOf(whoAsks())).map((m) => m.householdId);
    return withAllTenants(() => this.households.findByIds(ids));
  }

  /** Read over all households: which ones they are in is the question. */
  private membershipsOf(userId: string) {
    return withAllTenants(() => this.members.findByUserId(userId));
  }
}

function whoAsks(): string {
  const requester = requireRequester();
  if (!namesUser(requester)) throw personRequired();
  return requester.userId;
}
