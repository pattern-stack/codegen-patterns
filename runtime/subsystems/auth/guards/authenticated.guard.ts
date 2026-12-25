/**
 * AuthenticatedGuard — the closed-by-default enforcement point (ADR-043).
 *
 * Bound globally as an `APP_GUARD` by `AuthModule.forRoot` (§2), so it runs on
 * every route with no per-controller wiring. Its job is *authentication* — "is
 * there a verified principal on this request at all" — not authorization (which
 * principal may do what; that stays a consumer concern).
 *
 * ## How it knows
 *
 * It asks nobody again. Every request is entered as somebody or as `NOBODY` before
 * any guard runs, by the boundary the generated `AccessModule` installs
 * (`nest-access.module.ts`), so the guard reads the ambient requester. One that
 * names a role and no person (an API key) is signed in. One that carries only a
 * tenant is not.
 *
 * ## The escape hatch
 *
 * Routes that must be reachable unauthenticated — the OAuth callback, a
 * consumer's login/register, health probes — carry `@Public()`. Everything
 * else is guarded. There is deliberately no global off-switch.
 */
import {
  Inject,
  Injectable,
  type CanActivate,
  type ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { namesNobody, tryGetRequester } from '../../../base-classes/tenant-context';
import { errorBody } from '../../../errors';
import { nobodySignedIn } from '../../../requester';
import { IS_PUBLIC_KEY } from '../../../nest-signed-in.guard';

@Injectable()
export class AuthenticatedGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    const requester = tryGetRequester();
    if (requester !== undefined && !namesNobody(requester)) return true;
    // Nest's own exception with the runtime's body, so an app without `KnownErrorsModule` answers it too.
    throw new UnauthorizedException(errorBody(nobodySignedIn()));
  }
}
