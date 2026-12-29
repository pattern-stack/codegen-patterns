import { Body, Controller, Get, Inject, Injectable, Module, Post, UseGuards } from '@nestjs/common';
import { CreateHouseholdSchema, type CreateHouseholdDto } from '../modules/home/households/dto/create-household.dto';
import { HouseholdService } from '../modules/home/households/household.service';
import { HouseholdsModule } from '../modules/home/households/households.module';
import { MemberService } from '../modules/home/members/member.service';
import { MembersModule } from '../modules/home/members/members.module';
import { ACCESS, DRIZZLE } from '../shared/constants/tokens';
import { SignedInGuard } from '../shared/nest-signed-in.guard';
import { ZodValidationPipe } from '../shared/pipes/zod-validation.pipe';
import type { IUserContext } from '../shared/user-context';
import { MyHouseholds } from './my-households';

/** Who is asking. Bind it in AppModule's providers. */
@Injectable()
export class SignIn implements IUserContext {
  constructor(@Inject(MyHouseholds) private readonly my: MyHouseholds) {}

  resolveRequester(req: unknown) {
    const { headers } = req as { headers: Record<string, string | undefined> };
    return this.my.asking((name) => headers[name]);
  }

  async getCurrentUserId(req: unknown) {
    return (await this.resolveRequester(req)).userId ?? '';
  }
}

@UseGuards(SignedInGuard)
@Controller('my/households')
export class MyHouseholdsController {
  constructor(@Inject(MyHouseholds) private readonly my: MyHouseholds) {}

  @Post()
  start(@Body(new ZodValidationPipe(CreateHouseholdSchema)) input: CreateHouseholdDto) {
    return this.my.start(input);
  }

  @Get()
  mine() {
    return this.my.mine();
  }
}

@Module({
  imports: [HouseholdsModule, MembersModule],
  controllers: [MyHouseholdsController],
  providers: [
    {
      provide: MyHouseholds,
      inject: [DRIZZLE, ACCESS, HouseholdService, MemberService],
      useFactory: (...deps: ConstructorParameters<typeof MyHouseholds>) => new MyHouseholds(...deps),
    },
  ],
  exports: [MyHouseholds],
})
export class MyHouseholdsModule {}
