import type { OpenAPIObject } from '@nestjs/swagger';
import { namedEnvelopes } from './named-envelopes';

/** What namedEnvelopes leaves alone, and the narrow cases it names. */
describe('namedEnvelopes: what it leaves alone', () => {
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const envelope = (data?: object, extra: object = {}) => ({
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      ...(data && { data }),
      ...extra,
    },
  });
  const doc = (responses: Record<string, unknown>) =>
    ({
      openapi: '3.0.0',
      info: { title: 't', version: '1' },
      paths: { '/x': { get: { responses } } },
      components: { schemas: {} },
    }) as unknown as OpenAPIObject;
  const schemaAt = (document: OpenAPIObject, status: string) =>
    (
      document.paths['/x'].get!.responses[status] as {
        content?: Record<string, { schema: unknown }>;
      }
    ).content?.['application/json']?.schema;

  it('**leaves an error response, a non-JSON one, and one without `success` as they are**', () => {
    const error = envelope(ref('ThingDto'));
    const plain = { type: 'object', properties: { data: ref('ThingDto') } };
    const document = namedEnvelopes(
      doc({
        '400': {
          description: '',
          content: { 'application/json': { schema: error } },
        },
        '201': {
          description: '',
          content: { 'text/csv': { schema: { type: 'string' } } },
        },
        '202': {
          description: '',
          content: { 'application/json': { schema: plain } },
        },
        '204': { description: '' },
      }),
    );

    expect(schemaAt(document, '400')).toBe(error);
    expect(schemaAt(document, '202')).toBe(plain);
    expect(document.components!.schemas).toEqual({});
  });

  it('**names `Void` only for data that is nullable, null and has no fields**', () => {
    const named = (data: object) =>
      (
        schemaAt(
          namedEnvelopes(
            doc({
              '200': {
                description: '',
                content: { 'application/json': { schema: envelope(data) } },
              },
            }),
          ),
          '200',
        ) as {
          $ref?: string;
        }
      ).$ref;

    expect(named({ type: 'object', nullable: true, example: null })).toBe(
      '#/components/schemas/ApiResponseVoid',
    );
    expect(
      named({ type: 'object', nullable: false, example: null }),
    ).toBeUndefined();
    expect(
      named({ type: 'object', nullable: true, example: {} }),
    ).toBeUndefined();
    expect(
      named({
        type: 'object',
        nullable: true,
        example: null,
        properties: { a: {} },
      }),
    ).toBeUndefined();
  });

  it('a page needs both its items’ type and its meta to be named', () => {
    const named = (data: object) =>
      (
        schemaAt(
          namedEnvelopes(
            doc({
              '200': {
                description: '',
                content: { 'application/json': { schema: envelope(data) } },
              },
            }),
          ),
          '200',
        ) as {
          $ref?: string;
        }
      ).$ref;

    expect(
      named({
        type: 'object',
        properties: { items: { type: 'array', items: ref('ThingDto') } },
      }),
    ).toBeUndefined();
    expect(
      named({
        type: 'object',
        properties: { items: { type: 'array' }, meta: {} },
      }),
    ).toBeUndefined();
    expect(named({ type: 'array', items: { type: 'string' } })).toBeUndefined();
    expect(named({})).toBeUndefined();
  });

  it('**a JSON response whose schema has no properties is left alone**', () => {
    const schema = { type: 'string' };
    const document = namedEnvelopes(
      doc({
        '200': { description: '', content: { 'application/json': { schema } } },
      }),
    );

    expect(schemaAt(document, '200')).toBe(schema);
  });

  it('**a list of one type is named `List<type>`**', () => {
    const document = namedEnvelopes(
      doc({
        '200': {
          description: '',
          content: {
            'application/json': {
              schema: envelope({ type: 'array', items: ref('ThingDto') }),
            },
          },
        },
      }),
    );

    expect(schemaAt(document, '200')).toEqual({
      $ref: '#/components/schemas/ApiResponseListThingDto',
    });
  });
});
