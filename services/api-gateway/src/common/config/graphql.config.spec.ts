import { ConfigService } from '@nestjs/config';
import { getGraphqlConfig, GRAPHQL_PATH, SCHEMA_PATH } from './graphql.config';

const configFor = (NODE_ENV: string) => {
  const client = { getService: () => ({}) } as never;
  return getGraphqlConfig(
    new ConfigService({ NODE_ENV }),
    client,
    client,
    {} as never,
  );
};

describe('the GraphQL driver options', () => {
  it('**production builds the schema in memory and turns introspection off**', () => {
    expect(configFor('production')).toMatchObject({
      path: GRAPHQL_PATH,
      autoSchemaFile: true,
      introspection: false,
    });
  });

  it('**elsewhere the schema is written to its file and introspection is on**', () => {
    expect(configFor('development')).toMatchObject({
      autoSchemaFile: SCHEMA_PATH,
      introspection: true,
    });
  });

  it('**never serves the landing page or stack traces, and limits depth and cost**', () => {
    const options = configFor('development');

    expect(options).toMatchObject({
      sortSchema: true,
      graphiql: false,
      includeStacktraceInErrorResponses: false,
    });
    expect(options.validationRules).toHaveLength(1);
    expect(options.plugins).toHaveLength(1);
  });

  it('**each request’s context carries its request, its response and its own loaders**', () => {
    const context = configFor('development').context as (
      input: object,
    ) => Record<string, unknown>;
    const req = { headers: {}, socket: {}, get: () => undefined };
    const res = {};

    const built = context({ req, res });

    expect(built.req).toBe(req);
    expect(built.res).toBe(res);
    expect(Object.keys(built.loaders as object).sort()).toEqual([
      'departments',
      'documents',
      'permissions',
      'users',
    ]);
    expect(context({ req, res }).loaders).not.toBe(built.loaders);
  });
});
