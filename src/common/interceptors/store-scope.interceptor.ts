import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { runWithStoreScope } from '../../database/store-scope.js';
import type { AuthenticatedRequest } from '../interfaces/request-context.js';

/**
 * Runs the handler of an organization-scoped request inside its store scope, so every database transaction it opens tells the
 * database which organization and (optionally) which store the request is about. Guards have already verified the membership.
 */
@Injectable()
export class StoreScopeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const org = context.switchToHttp().getRequest<AuthenticatedRequest>().org;
    if (!org) return next.handle();
    return new Observable((subscriber) =>
      runWithStoreScope({ tenantId: org.tenantId, storeId: org.storeId }, () =>
        next.handle().subscribe(subscriber),
      ),
    );
  }
}
