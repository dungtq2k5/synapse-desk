/**
 * auth-service's lookups, stubbed the way auth scopes them, for a suite where
 * auth-service isn't running.
 *
 * A call that dies on an unreachable auth-service answers the same for any
 * id, so a cross-tenant probe would read it as clean without ever reaching the
 * tenant check. These answer as auth does: `GetUser` and `GetDepartment` find
 * an id only for the tenant the metadata names (any tenant for a system call
 * with none), and NOT_FOUND otherwise.
 *
 * @example Reflect.set(authReference, 'userService', scopedAuth(holdings).userService);
 */
import { status } from '@grpc/grpc-js';
import type { Metadata } from '@grpc/grpc-js';
import { of, throwError, type Observable } from 'rxjs';
import { unpackCallerContext } from '../metadata';

/** What each tenant holds, by organization id. */
export type Holdings = Map<
  string,
  { users: Set<string>; departments: Set<string> }
>;

export function scopedAuth(holdings: Holdings) {
  const lookup =
    (kind: 'users' | 'departments') =>
    (
      request: { id: string },
      metadata?: Metadata,
    ): Observable<{ id: string }> => {
      const tenant = unpackCallerContext(metadata).organizationId;
      const held = tenant
        ? (holdings.get(tenant)?.[kind].has(request.id) ?? false)
        : [...holdings.values()].some((held) => held[kind].has(request.id));

      return held
        ? of({ id: request.id })
        : throwError(() =>
            Object.assign(new Error(`No such ${kind.slice(0, -1)}`), {
              code: status.NOT_FOUND,
            }),
          );
    };

  return {
    userService: { getUser: lookup('users') },
    departmentService: { getDepartment: lookup('departments') },
  };
}
