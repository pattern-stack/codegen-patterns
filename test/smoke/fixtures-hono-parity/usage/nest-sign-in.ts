/** The Nest app's sign-in and its public route (ACCESS-2b-2). `run-parity-hono.ts` binds both in `app.module.ts`. */
import { Controller, Get, Inject, Injectable, Param } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { ApiKeyService } from './modules/crm/api-keys/api-key.service';
import { MemoService } from './modules/crm/memos/memo.service';
import { TicketService } from './modules/crm/tickets/ticket.service';
import { KEY_HEADER, requesterOfKey } from './api-keys';
import { NOBODY, type RequesterContext } from './shared/base-classes/tenant-context';
import { Public } from './shared/subsystems/auth';
import type { IUserContext } from './shared/user-context';

@Injectable()
export class ApiKeySignIn implements IUserContext {
  constructor(@Inject(ApiKeyService) private readonly keys: ApiKeyService) {}

  async getCurrentUserId(req: unknown): Promise<string> {
    return (await this.resolveRequester(req)).userId ?? '';
  }

  async resolveRequester(req: unknown): Promise<RequesterContext> {
    const { headers } = req as { headers: Record<string, string | undefined> };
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
