import { Logger } from '@nestjs/common';
import { buildSchema, GraphQLError, parse } from 'graphql';
import {
  listFieldDefaults,
  queryCostPlugin,
  scoreDocument,
} from './query-cost.plugin';
import { FIELD_COST } from '../config/graphql-limits.config';

const cost = (query: string, operationName?: string) =>
  scoreDocument(parse(query), operationName);

describe('Query complexity: the edges', () => {
  it('**the named operation is the one scored**, else the first', () => {
    const document =
      'query Cheap { ticket { title } } query Dear { ticket { assignee { fullName } } }';

    expect(cost(document, 'Dear')).toBe(
      cost('{ ticket { assignee { fullName } } }'),
    );
    expect(cost(document, 'Cheap')).toBe(cost('{ ticket { title } }'));
    expect(cost(document)).toBe(cost('{ ticket { title } }'));
  });

  it('a type definition in the document is not an operation', () => {
    expect(cost('type Extra { a: Int } { ticket { title } }')).toBe(
      cost('{ ticket { title } }'),
    );
  });

  it('**an inline fragment costs what its fields cost**', () => {
    expect(cost('{ ticket { ... on Ticket { assignee { fullName } } } }')).toBe(
      cost('{ ticket { assignee { fullName } } }'),
    );
  });

  it('a spread of a fragment the document does not define adds nothing', () => {
    expect(cost('{ ticket { title ...Missing } }')).toBe(
      cost('{ ticket { title } }'),
    );
  });

  it('**`limit` sizes a list as `first` does**', () => {
    const one = cost('{ items(limit: 1) { assignee { fullName } } }');
    const five = cost('{ items(limit: 5) { assignee { fullName } } }');

    expect(five - FIELD_COST.scalar).toBe((one - FIELD_COST.scalar) * 5);
  });

  it('**a schema’s `limit` default is read too, and the map is built once per schema**', () => {
    const schema = buildSchema(
      'type Query { items(limit: Int = 7): [Item] } type Item { id: ID }',
    );

    expect(listFieldDefaults(schema).get('items')).toBe(7);
    expect(listFieldDefaults(schema)).toBe(listFieldDefaults(schema));
  });
});

describe('queryCostPlugin', () => {
  const schema = buildSchema('type Query { a: Int }');
  const resolve = async (
    maxComplexity: number,
    operationName?: string | null,
  ) => {
    const hooks = await (
      queryCostPlugin(maxComplexity) as {
        requestDidStart: () => Promise<{
          didResolveOperation: (r: object) => Promise<void>;
        }>;
      }
    ).requestDidStart();
    return hooks.didResolveOperation({
      document: parse('query Q { a }'),
      operationName,
      schema,
    });
  };
  afterEach(() => jest.restoreAllMocks());

  it('**an operation costing exactly the maximum is allowed**', async () => {
    await expect(resolve(1, 'Q')).resolves.toBeUndefined();
  });

  it('**one point over is refused, naming both numbers, and logged by operation**', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});

    const refusal = await resolve(0, 'Q').catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(GraphQLError);
    expect((refusal as GraphQLError).message).toBe(
      'Query is too complex: 1 exceeds the maximum of 0. Request fewer items, or fewer fields that resolve across services.',
    );
    expect((refusal as GraphQLError).extensions).toEqual({
      code: 'QUERY_TOO_COMPLEX',
      cost: 1,
      maxComplexity: 0,
    });
    expect(warn).toHaveBeenCalledWith('Refused operation Q: cost 1 exceeds 0');

    await resolve(0, null).catch(() => undefined);
    expect(warn).toHaveBeenLastCalledWith(
      'Refused operation (anonymous): cost 1 exceeds 0',
    );
  });
});
