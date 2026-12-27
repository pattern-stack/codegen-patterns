/**
 * Refuses a body that isn't JSON (HTTP-1), on the create and the update a controller generates. Nest's parser skips such
 * a body and hands the handler `{}`, so an update sent without its header would answer 200 and change nothing. A guard,
 * because it reads what was sent before any pipe sees what the parser made of it; on the generated handlers alone, so an
 * upload route of yours keeps its body. The Hono routes refuse the same (`jsonBody`).
 */
import { BadRequestException, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { isJsonBody, NOT_JSON } from './request';

@Injectable()
export class JsonBodyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { headers } = context.switchToHttp().getRequest<{ headers: Record<string, string | undefined> }>();
    // A request says that it has a body with one of these two headers, or it has none.
    const empty = headers['transfer-encoding'] === undefined && Number(headers['content-length'] ?? 0) === 0;
    if (!isJsonBody(headers['content-type'], empty)) throw new BadRequestException(NOT_JSON);
    return true;
  }
}
