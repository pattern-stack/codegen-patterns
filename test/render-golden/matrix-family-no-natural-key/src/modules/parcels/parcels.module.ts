
import { Inject, Module } from '@nestjs/common';
import { OPENAPI_REGISTRY, type OpenApiRegistry } from '@shared/openapi';
import { DatabaseModule } from '@shared/database/database.module';

import { ParcelRepository } from './parcel.repository';
import { ParcelService } from './parcel.service';
import { ParcelController } from './parcel.controller';
// OPENAPI-2: Zod schemas registered with OpenApiRegistry at module init.
import { CreateParcelSchema } from './dto/create-parcel.dto';
import { UpdateParcelSchema } from './dto/update-parcel.dto';
import { ParcelOutputSchema } from './dto/parcel-output.dto';
import { ParcelSummarySchema } from './parcel.shapes';
import { ParcelDetailedSchema } from './parcel.shapes';
import { FindParcelByIdUseCase } from './use-cases/find-parcel-by-id.use-case';
import { ListParcelsUseCase } from './use-cases/list-parcels.use-case';
import { CreateParcelUseCase } from './use-cases/create-parcel.use-case';
import { UpdateParcelUseCase } from './use-cases/update-parcel.use-case';
import { DeleteParcelUseCase } from './use-cases/delete-parcel.use-case';

@Module({
  imports: [
    DatabaseModule,
    // TODO: Add subsystem modules as needed (EventsSubsystemModule, IntegrationsSubsystemModule, etc.)
  ],
  controllers: [ParcelController],
  providers: [
    ParcelRepository,
    ParcelService,
    FindParcelByIdUseCase,
    ListParcelsUseCase,
    CreateParcelUseCase,
    UpdateParcelUseCase,
    DeleteParcelUseCase,
  ],
  // ADR-002 (revised): the service is the public API; the repository is ALSO
  // exported so sibling modules that compose this entity cross-module (junction
  // `.list()`, EAV value→definition resolution) inject the home-module instance
  // — the only place the repo's own deps are wired (e.g. an EAV entity's repo
  // injects FieldValueService for the #374 integration dual-write tx). Local-providing
  // such a repo elsewhere can't satisfy those deps. Use-case internals stay unexported.
  exports: [ParcelService, ParcelRepository],
})
export class ParcelsModule {
  // OPENAPI-2: register this entity's Zod schemas when Nest constructs the
  // module (in `NestFactory.create`), so they are in the registry before
  // main.ts builds /docs-json. A lifecycle hook (`onModuleInit`) runs too late.
  constructor(@Inject(OPENAPI_REGISTRY) openApi: OpenApiRegistry) {
    openApi.registerSchema('CreateParcelDto', CreateParcelSchema);
    openApi.registerSchema('UpdateParcelDto', UpdateParcelSchema);
    // The response schema is named <Entity>OutputDto (matches
    // classNames.outputDto); the OPENAPI-2 spec sketch uses "ResponseDto"
    // but the generated code publishes OutputDto everywhere, so we
    // keep consistency. OPENAPI-3 decorators reference the same name.
    openApi.registerSchema('ParcelOutputDto', ParcelOutputSchema);
    openApi.registerSchema('ParcelSummaryDto', ParcelSummarySchema);
    openApi.registerSchema('ParcelDetailedDto', ParcelDetailedSchema);
  }
}
