import {
  applyDecorators,
  HttpStatus,
  RequestMethod,
  type Type,
} from '@nestjs/common';
import {
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import {
  ApiExtraModels,
  ApiResponse,
  getSchemaPath,
  type ApiResponseOptions,
} from '@nestjs/swagger';
import type {
  ReferenceObject,
  SchemaObject,
} from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';

/**
 * The success envelope's own fields, declared ONCE.
 *
 * Both decorators below reference this rather than inlining the property list.
 * Two copies of an envelope shape drift the first time a field is added, and
 * `warning` is exactly the field somebody will add a sibling to — at which
 * point half the API documents the new field and half does not, with nothing
 * failing.
 *
 * Field-for-field identical to `SuccessResponse` in
 * `common/interfaces/http-response.interface.ts`, which is the shape
 * `TransformInterceptor` actually produces.
 */
export const ENVELOPE_PROPERTIES = {
  success: { type: 'boolean', example: true },
  statusCode: { type: 'number', example: 200 },
  message: { type: 'string', example: 'OK' },
  warning: {
    type: 'string',
    nullable: true,
    description:
      'A non-fatal advisory about a request that otherwise succeeded — a ' +
      'degraded search, a partially-applied bulk operation. Null when there ' +
      'is nothing to say.',
  },
} as const satisfies Record<string, SchemaObject>;

/** The error envelope, from `ErrorResponse`. Same reasoning as above. */
export const ERROR_ENVELOPE_PROPERTIES = {
  success: { type: 'boolean', example: false },
  statusCode: { type: 'number' },
  path: { type: 'string', example: '/api/v1/tickets' },
  timestamp: { type: 'string', format: 'date-time' },
  error: { type: 'string' },
  details: {
    type: 'object',
    additionalProperties: true,
    description:
      'Data for the refusals a client acts on, absent on every other error: ' +
      '`overLimit` (`[{ dimension: SEATS | STORAGE | DOCUMENTS, inUse, allowed }]`) ' +
      'when a plan change or Checkout does not fit, and `organizationStatus` ' +
      '(`SUSPENDED_PAST_DUE` | `FROZEN`) when the organization’s status ' +
      'refuses the request, `fields` (`["phoneNumber", "attachments.0.fileName"]`) ' +
      'when a 400 is about fields of the request, and `code` with the data ' +
      'it names: `DOCUMENT_TOO_LARGE` (`limitBytes`), `STRIPE_PRICE_UNKNOWN`, ' +
      '`STRIPE_PRICE_OTHER_PRODUCT` and `STRIPE_PRICE_IN_USE` ' +
      '(`stripePriceId`), `PERMISSION_NOT_HELD` (`permissions`), ' +
      '`DEPARTMENT_HAS_MEMBERS` (`memberCount`), and with nothing beside it ' +
      '`DOCUMENT_STORAGE_FULL`, `DOCUMENT_LIMIT_REACHED`, `SLUG_TAKEN`, ' +
      '`DOMAIN_TAKEN`, `STATUS_CHANGE_REFUSED`, `LAST_ORG_ADMIN` and ' +
      '`PRIMARY_DEPARTMENT`. `POST /transcriptions` has its own codes.',
  },
} as const satisfies Record<string, SchemaObject>;

/**
 * Whether this route reads a request BODY, asked of Nest's own metadata.
 *
 * **Derived, never declared.** 415 belongs on a route exactly when there is a
 * body to reject, and that fact is already written — as `@Body()` on the
 * handler. A `body: true` option beside `throttled` would be the same fact in
 * two places across 88 routes, and the one that drifts is the one nobody
 * reads.
 *
 * Measured: a METHOD decorator can see PARAMETER metadata, because TypeScript
 * applies parameter decorators first. The probe reported
 * `{"withBody": ["3:0"], "noBody": null}` — `3` being
 * {@link RouteParamtypes.BODY}, and the key shape `paramtype:index`.
 */
function readsABody(target: object, key: string | symbol): boolean {
  const args = Reflect.getMetadata(
    ROUTE_ARGS_METADATA,
    target.constructor,
    key as string,
  ) as Record<string, unknown> | undefined;

  return Object.keys(args ?? {}).some(
    (entry) => entry.split(':')[0] === String(RouteParamtypes.BODY),
  );
}

/** What a route may declare. `500` is always added; `429` unless opted out. */
export type ApiErrorStatus =
  '400' | '401' | '402' | '403' | '404' | '409' | '413' | '422' | '502' | '503';

const ERROR_DESCRIPTIONS: Record<
  ApiErrorStatus | '415' | '429' | '500',
  string
> = {
  '415':
    'The request carried a body in something other than `application/json`. ' +
    'Added automatically to every route that reads a body, and to no other.',
  '400': 'Validation failed, or the request is malformed.',
  '401': 'No valid session cookie, or the session has expired.',
  '402':
    'The workspace has used its AI allowance. Reached only by routes that ' +
    'GENERATE — it arrives as `PERMISSION_DENIED` carrying an `[http:402]` ' +
    'marker precisely so it does not surface as 403 and send an admin ' +
    'hunting role grants for a billing problem.',
  '403': 'Authenticated, but lacking the permission this route requires.',
  '404':
    'No such resource — or one the caller may not see. The two are ' +
    'deliberately indistinguishable, so a by-id route cannot be used as an ' +
    'existence oracle across tenants.',
  '409': 'The request conflicts with the current state of the resource.',
  '413':
    'The upload is over the route’s size cap. Carried only by the routes ' +
    'that take a file in the request itself (`POST /transcriptions`).',
  '422': 'Well-formed, but semantically rejected by a business rule.',
  '429':
    'Rate limited. Nearly every route is throttled — see the tier on the ' +
    'route. The exceptions are the webhook intakes, which carry no 429 at all.',
  '500': 'Unexpected server error. The response body carries no internals.',
  '502':
    'A peer service failed or did not answer in time, on a route that ' +
    'names that outcome for its client (`details.code`).',
  '503':
    'A dependency this route REFUSES without could not be reached. Carried ' +
    'only by routes whose check may not degrade — a plan change verifies ' +
    'usage before it is applied, and an unreadable usage leg is a refusal ' +
    'rather than an allow with that dimension unchecked.',
};

/**
 * Marks a model as the ITEM type of a paginated list.
 *
 * `PaginationResponseDto<T>` is generic, and a generic class has no runtime
 * identity — `getSchemaPath(PaginationResponseDto)` would document `items` as
 * an array of nothing for every list route in the API. So the item type is
 * passed separately and the envelope is built around it here.
 */
export function Paginated<T>(model: Type<T>): PaginatedModel<T> {
  return { paginatedItem: model };
}

type PaginatedModel<T> = { paginatedItem: Type<T> };

const isPaginated = (value: unknown): value is PaginatedModel<unknown> =>
  typeof value === 'object' && value !== null && 'paginatedItem' in value;

/** The `meta` block every list route returns, from `PaginationResponseDto`. */
const PAGINATION_META: SchemaObject = {
  type: 'object',
  required: [
    'totalItems',
    'itemCount',
    'itemsPerPage',
    'totalPages',
    'currentPage',
  ],
  properties: {
    totalItems: {
      type: 'number',
      description: 'Total matching records, across every page.',
    },
    itemCount: { type: 'number', description: 'Records on THIS page.' },
    itemsPerPage: { type: 'number' },
    totalPages: { type: 'number' },
    currentPage: { type: 'number' },
  },
};

/**
 * Documents the SUCCESS response, envelope included.
 *
 * A handler returns `TicketResponseDto`; `TransformInterceptor` wraps it, so the
 * wire carries `{ success, statusCode, message, warning, data }`. Swagger sees
 * only the handler's return type, so without this the generated schema
 * describes the payload while the client receives the envelope — and a
 * generated client fails on every call.
 *
 * ```ts
 * ＠ApiWrappedResponse(TicketResponseDto)            // data: { $ref: … }
 * ＠ApiWrappedResponse([TicketDto, DraftDto])        // data: { oneOf: [ … ] }
 * ＠ApiWrappedResponse()                             // data: null, for void; no body at all on a 204
 * ＠ApiWrappedResponse(TicketResponseDto, { isArray: true })  // data: [ … ]
 * ```
 *
 * **The status is derived, not hardcoded**, from what Nest will answer: the
 * route's `@HttpCode` when it has one, else 201 for a `@Post` and 200 for
 * everything else. Reaching for `ApiOkResponse` makes every `@Post` document a
 * 200 while returning 201, and a client generator emits it — so every
 * successful create reads as an error. Pass `status` only to document
 * something Nest does not decide, such as a handler that sets the code itself.
 *
 * **Place it ABOVE `@Post()` and `@HttpCode()`**, as every route does:
 * decorators run bottom-up, so those two have written their metadata by the
 * time this reads it. `openapi.e2e-spec.ts` fails any POST whose documented
 * status is not the one it answers.
 *
 * See `docs/decisions/0028-swagger-envelope-is-a-per-route-decorator.md`.
 */
export function ApiWrappedResponse(
  model?: Type<unknown> | Type<unknown>[] | PaginatedModel<unknown>,
  options: {
    /**
     * Overrides the derived status: the route's `@HttpCode`, else 201 for a
     * `@Post`, else 200.
     */
    status?: HttpStatus | number;
    isArray?: boolean;
    description?: string;
  } = {},
): MethodDecorator & ClassDecorator {
  const page = isPaginated(model) ? model.paginatedItem : null;
  const models: Type<unknown>[] = page
    ? [page]
    : model // NOSONAR
      ? Array.isArray(model) // NOSONAR
        ? model
        : [model as Type<unknown>]
      : [];

  const data: SchemaObject | ReferenceObject = (() => {
    if (page) {
      return {
        type: 'object',
        required: ['items', 'meta'],
        properties: {
          items: { type: 'array', items: { $ref: getSchemaPath(page) } },
          meta: PAGINATION_META,
        },
      };
    }

    if (models.length === 0) {
      // A void handler. `nullable` with no type is how OpenAPI 3.0 says "this
      // key is present and is null" — omitting `data` entirely would document a
      // body the interceptor does not produce.
      return { type: 'object', nullable: true, example: null };
    }

    const one: SchemaObject | ReferenceObject =
      models.length === 1
        ? { $ref: getSchemaPath(models[0]) }
        : { oneOf: models.map((m) => ({ $ref: getSchemaPath(m) })) };

    return options.isArray ? { type: 'array', items: one } : one;
  })();

  return (
    target: object,
    key?: string | symbol,
    descriptor?: PropertyDescriptor,
  ): void => {
    const status = options.status ?? answeredStatus(descriptor);
    const description = options.description ?? 'Success.';

    // A 204 has no body at all: the interceptor's envelope never reaches the
    // wire, so documenting one would describe a body no client receives.
    if (status === Number(HttpStatus.NO_CONTENT)) {
      if (models.length > 0) {
        throw new Error(
          `${String(key)} answers 204, which carries no body, so it can't document a model`,
        );
      }
      ApiResponse({ status, description })(
        target,
        key as string,
        descriptor as PropertyDescriptor,
      );
      return;
    }

    applyDecorators(
      // Required for a `$ref` to resolve when the model is not otherwise
      // reachable from a handler signature — the classic cause of a dangling
      // reference in a `oneOf`.
      ApiExtraModels(...models),
      ApiResponse({
        status,
        description,
        schema: {
          type: 'object',
          required: ['success', 'statusCode', 'message', 'data'],
          properties: { ...ENVELOPE_PROPERTIES, data },
        },
      }),
    )(target, key as string, descriptor as PropertyDescriptor);
  };
}

/**
 * The status Nest answers a handler with: its `@HttpCode`, else 201 for a
 * `@Post`, else 200. A class-level application has no handler to ask, and
 * documents 200.
 */
function answeredStatus(descriptor?: PropertyDescriptor): number {
  const handler = descriptor?.value as object | undefined;
  if (!handler) return HttpStatus.OK;
  const code = Reflect.getMetadata(HTTP_CODE_METADATA, handler) as
    number | undefined;
  if (code !== undefined) return code;
  return Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.POST
    ? HttpStatus.CREATED
    : HttpStatus.OK;
}

/**
 * A `403` that means the password or code a signed-in caller re-entered is
 * wrong, not a missing permission: for `ApiFilterErrors`' `descriptions`.
 */
export const WRONG_PASSWORD_OR_CODE = 'The password or code is wrong.';

/**
 * Documents the ERROR responses a route can produce.
 *
 * `500` is added unconditionally and `429` by default, because the global
 * exception filter and the global throttler apply to every gateway route.
 *
 * ```ts
 * ＠ApiFilterErrors(['404'])                       // 404, 429, 500
 * ＠ApiFilterErrors(['401'], { throttled: false })  // 401, 500 — see @SkipEveryTier
 * ```
 *
 * Only `429` can be turned off, and **`throttled: false` must mirror
 * `@SkipEveryTier()` on the same route** — nothing in the type system enforces
 * that, so `openapi.e2e-spec.ts` asserts the pairing in both directions.
 *
 * `'429'` and `'500'` are deliberately absent from {@link ApiErrorStatus}:
 * passing them is a no-op, and a parameter that does nothing is worse than one
 * that does not exist.
 */
export function ApiFilterErrors(
  statuses: ApiErrorStatus[] = [],
  options: {
    /**
     * Whether the global throttler reaches this route. `false` ONLY for a route
     * carrying `@SkipEveryTier()` — it removes the documented `429`.
     */
    throttled?: boolean;
    /**
     * A status's description for this route, where the shared one would
     * mislead: a `403` that means a wrong password rather than a missing
     * permission.
     */
    descriptions?: Partial<Record<ApiErrorStatus, string>>;
  } = {},
): MethodDecorator & ClassDecorator {
  const automatic = options.throttled === false ? ['500'] : ['429', '500'];

  const all = [...new Set([...statuses, ...automatic])] as Array<
    ApiErrorStatus | '415' | '429' | '500'
  >;

  // `415` cannot be listed by hand and is not in `ApiErrorStatus`, for the
  // same reason `429` and `500` are not: it is decided here, and a parameter
  // that does nothing is worse than one that does not exist.
  return (
    target: object,
    key?: string | symbol,
    descriptor?: PropertyDescriptor,
  ): void => {
    // A CLASS-level application documents every route on the controller, and
    // there is no single handler whose `@Body()` could be read — so no 415
    // there. That is the honest answer rather than a guess: a route needing
    // it carries its own method-level decorator, which is how all 88 do.
    const forThisRoute =
      key !== undefined && readsABody(target, key)
        ? ([...all, '415'] as typeof all)
        : all;

    applyDecorators(
      ...[...forThisRoute]
        .sort((a, b) => Number(a) - Number(b))
        .map((status) =>
          ApiResponse(
            errorResponse(
              Number(status),
              options.descriptions?.[status as ApiErrorStatus] ??
                ERROR_DESCRIPTIONS[status],
            ),
          ),
        ),
    )(target, key as string, descriptor as PropertyDescriptor);
  };
}

function errorResponse(
  status: number,
  description: string,
): ApiResponseOptions {
  return {
    status,
    description,
    schema: {
      type: 'object',
      required: ['success', 'statusCode', 'path', 'timestamp', 'error'],
      properties: {
        ...ERROR_ENVELOPE_PROPERTIES,
        statusCode: { type: 'number', example: status },
      },
    },
  };
}
