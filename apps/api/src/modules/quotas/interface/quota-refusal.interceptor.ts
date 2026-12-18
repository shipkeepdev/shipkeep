import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { type Actor, SYSTEM_ACTOR } from '@shipkeep/domain';
import { catchError, from, mergeMap, type Observable, throwError } from 'rxjs';

import { resourceActor } from '../../identity/application/resource-security-context';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { QuotaRefusals } from '../application/quota-refusals';
import { isQuotaRefusal } from '../domain/quota';

/**
 * Audits a route's refusal at a quota (ADR 0037, section 6), once the command that refused it has
 * rolled back: global, so it wraps every other interceptor, a stored-replay transaction included.
 * The refusal itself reaches the caller unchanged.
 */
@Injectable()
export class QuotaRefusalInterceptor implements NestInterceptor {
  constructor(private readonly refusals: QuotaRefusals) {}

  intercept(context: ExecutionContext, next: CallHandler<unknown>): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    return next.handle().pipe(
      catchError((error: unknown) => {
        if (!isQuotaRefusal(error)) return throwError(() => error);
        const request = context.switchToHttp().getRequest<IdentityRequest>();
        return from(this.refusals.record(error.refusal, actorOf(request))).pipe(
          mergeMap(() => throwError(() => error)),
        );
      }),
    );
  }
}

function actorOf(request: IdentityRequest): Actor {
  return request.identity ? resourceActor(resourceContext(request)) : SYSTEM_ACTOR;
}
