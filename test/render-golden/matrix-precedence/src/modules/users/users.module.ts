
import { Inject, Module } from '@nestjs/common';
import { OPENAPI_REGISTRY, type OpenApiRegistry } from '@shared/openapi';
import { DatabaseModule } from '@shared/database/database.module';

import { UserRepository } from './user.repository';
import { UserService } from './user.service';
import { UserController } from './user.controller';
// OPENAPI-2: Zod schemas registered with OpenApiRegistry at module init.
import { CreateUserSchema } from './dto/create-user.dto';
import { UpdateUserSchema } from './dto/update-user.dto';
import { UserOutputSchema } from './dto/user-output.dto';
import { UserSummarySchema } from './user.shapes';
import { UserDetailedSchema } from './user.shapes';
import { FindUserByIdUseCase } from './use-cases/find-user-by-id.use-case';
import { ListUsersUseCase } from './use-cases/list-users.use-case';
import { CreateUserUseCase } from './use-cases/create-user.use-case';
import { UpdateUserUseCase } from './use-cases/update-user.use-case';
import { DeleteUserUseCase } from './use-cases/delete-user.use-case';

@Module({
  imports: [
    DatabaseModule,
    // TODO: Add subsystem modules as needed (EventsSubsystemModule, IntegrationsSubsystemModule, etc.)
  ],
  controllers: [UserController],
  providers: [
    UserRepository,
    UserService,
    FindUserByIdUseCase,
    ListUsersUseCase,
    CreateUserUseCase,
    UpdateUserUseCase,
    DeleteUserUseCase,
  ],
  // ADR-002 (revised): the service is the public API; the repository is ALSO
  // exported so sibling modules that compose this entity cross-module (junction
  // `.list()`, EAV value→definition resolution) inject the home-module instance
  // — the only place the repo's own deps are wired (e.g. an EAV entity's repo
  // injects FieldValueService for the #374 integration dual-write tx). Local-providing
  // such a repo elsewhere can't satisfy those deps. Use-case internals stay unexported.
  exports: [UserService, UserRepository],
})
export class UsersModule {
  // OPENAPI-2: register this entity's Zod schemas when Nest constructs the
  // module (in `NestFactory.create`), so they are in the registry before
  // main.ts builds /docs-json. A lifecycle hook (`onModuleInit`) runs too late.
  constructor(@Inject(OPENAPI_REGISTRY) openApi: OpenApiRegistry) {
    openApi.registerSchema('CreateUserDto', CreateUserSchema);
    openApi.registerSchema('UpdateUserDto', UpdateUserSchema);
    // The response schema is named <Entity>OutputDto (matches
    // classNames.outputDto); the OPENAPI-2 spec sketch uses "ResponseDto"
    // but the generated code publishes OutputDto everywhere, so we
    // keep consistency. OPENAPI-3 decorators reference the same name.
    openApi.registerSchema('UserOutputDto', UserOutputSchema);
    openApi.registerSchema('UserSummaryDto', UserSummarySchema);
    openApi.registerSchema('UserDetailedDto', UserDetailedSchema);
  }
}
