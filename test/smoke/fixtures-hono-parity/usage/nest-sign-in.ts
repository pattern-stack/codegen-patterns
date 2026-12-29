/**
 * The Nest app's sign-in and its public route (ACCESS-2b-2). `run-parity-hono.ts` binds both in `app.module.ts`. A request that says
 * a user is signed in as the guide does it (`households/nest.ts`, TEN-2); any other by its key.
 */
import { Body, Controller, Get, HttpCode, Inject, Injectable, Param, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { ApiKeyService } from './modules/crm/api-keys/api-key.service';
import { MemoService } from './modules/crm/memos/memo.service';
import { TicketService } from './modules/crm/tickets/ticket.service';
import { HouseholdRepository } from './modules/home/households/household.repository';
import { HouseholdService } from './modules/home/households/household.service';
import { KEY_HEADER, requesterOfKey } from './api-keys';
import { HouseholdTries } from './household-tries';
import { MyHouseholds } from './households/my-households';
import { SignIn } from './households/nest';
import { NOBODY, type RequesterContext } from './shared/base-classes/tenant-context';
import { Public } from './shared/subsystems/auth';
import type { IUserContext } from './shared/user-context';

@Injectable()
export class ApiKeySignIn implements IUserContext {
  private readonly byUser: SignIn;

  constructor(
    @Inject(ApiKeyService) private readonly keys: ApiKeyService,
    @Inject(MyHouseholds) my: MyHouseholds,
  ) {
    this.byUser = new SignIn(my);
  }

  async getCurrentUserId(req: unknown): Promise<string> {
    return (await this.resolveRequester(req)).userId ?? '';
  }

  async resolveRequester(req: unknown): Promise<RequesterContext> {
    const { headers } = req as { headers: Record<string, string | undefined> };
    if (headers['x-user'] !== undefined) return this.byUser.resolveRequester(req);
    return (await requesterOfKey(this.keys, headers[KEY_HEADER])) ?? NOBODY;
  }
}

// A route the Hono author mounts is in no document either.
@ApiExcludeController()
@Public()
@Controller('public')
export class PublicController {
  constructor(
    @Inject(TicketService) private readonly tickets: TicketService,
    @Inject(MemoService) private readonly memos: MemoService,
  ) {}

  @Get(':what')
  async read(@Param('what') what: string): Promise<unknown> {
    if (what === 'tickets') return this.tickets.page();
    if (what === 'memos') return this.memos.page();
    return { open: true };
  }
}

@ApiExcludeController()
@Controller('tries')
export class TriesController {
  private readonly tries: HouseholdTries;

  constructor(@Inject(HouseholdService) service: HouseholdService, @Inject(HouseholdRepository) repository: HouseholdRepository) {
    this.tries = new HouseholdTries(service, repository);
  }

  @Post('upsert')
  @HttpCode(200)
  upsert(@Body() input: { name: string; slug: string }): Promise<unknown> {
    return this.tries.upsert(input);
  }

  @Post('restore')
  @HttpCode(200)
  restore(@Body() { id }: { id: string }): Promise<unknown> {
    return this.tries.restore(id);
  }
}
