/**
 * Nest's `ACCESS` (ACCESS-2a): the step that turns a requester's roles into its grants, for the way in that resolves the
 * requester. Global, and listed in `GENERATED_MODULES` over `<generated>/permissions.ts`, so nothing imports it:
 *
 * ```typescript
 * constructor(@Inject(ACCESS) private readonly access: GrantResolver) {}
 * ```
 *
 * Asking for a permission needs no injection: `new Access<Permission>()` reads the requester.
 */
import { Module, type DynamicModule } from '@nestjs/common';
import { createGrantResolver, type GrantResolverOptions } from './access/grant-resolver';
import { ACCESS } from './constants/tokens';

@Module({})
export class AccessModule {
  static forRoot(options: GrantResolverOptions): DynamicModule {
    return {
      module: AccessModule,
      global: true,
      providers: [{ provide: ACCESS, useFactory: () => createGrantResolver(options) }],
      exports: [ACCESS],
    };
  }
}
