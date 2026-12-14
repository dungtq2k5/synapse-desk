import {
  canonicalizeEnums,
  listNullInNullableEnums,
} from './openapi-canonical';

describe('canonicalizeEnums', () => {
  it('**sorts every primitive `enum` array, at any depth**', () => {
    const document = {
      components: {
        schemas: {
          NotificationResponseDto: {
            properties: {
              type: { enum: ['ticket.escalated', 'ticket.assigned'] },
              channels: {
                items: { enum: ['sms', 'email', 'in_app'] },
              },
            },
          },
        },
      },
    };

    canonicalizeEnums(document);

    const { properties } = document.components.schemas.NotificationResponseDto;
    expect(properties.type.enum).toEqual([
      'ticket.assigned',
      'ticket.escalated',
    ]);
    expect(properties.channels.items.enum).toEqual(['email', 'in_app', 'sms']);
  });

  it('**never reorders object keys** — SDK generators read them as field order', () => {
    const document = {
      properties: { zeta: { type: 'string' }, alpha: { type: 'string' } },
    };

    canonicalizeEnums(document);

    expect(Object.keys(document.properties)).toEqual(['zeta', 'alpha']);
  });

  it('leaves an `enum` of objects alone, and orders mixed primitives by type then value', () => {
    const objects = { enum: [{ b: 1 }, { a: 1 }] };
    const mixed = { enum: ['b', 10, 'a', 2] };

    canonicalizeEnums(objects);
    canonicalizeEnums(mixed);

    expect(objects.enum).toEqual([{ b: 1 }, { a: 1 }]);
    expect(mixed.enum).toEqual([2, 10, 'a', 'b']);
  });

  it('**the same set in two orders canonicalizes to the same bytes**', () => {
    const one = {
      enum: ['ticket.reassigned', 'ticket.assigned', 'ticket.escalated'],
    };
    const two = {
      enum: ['ticket.escalated', 'ticket.reassigned', 'ticket.assigned'],
    };

    expect(JSON.stringify(canonicalizeEnums(one))).toBe(
      JSON.stringify(canonicalizeEnums(two)),
    );
  });
});

describe('listNullInNullableEnums', () => {
  it('**adds `null` to a nullable enum, at any depth, once, and leaves others alone**', () => {
    const document = {
      a: { nullable: true, enum: ['B', 'A'] },
      nested: { items: { nullable: true, enum: ['X'] } },
      listed: { nullable: true, enum: ['Y', null] },
      plain: { enum: ['Z'] },
    };

    expect(listNullInNullableEnums(document)).toEqual({
      a: { nullable: true, enum: ['B', 'A', null] },
      nested: { items: { nullable: true, enum: ['X', null] } },
      listed: { nullable: true, enum: ['Y', null] },
      plain: { enum: ['Z'] },
    });
  });
});

describe('canonicalizeEnums, in the corners of a document', () => {
  it('sorts an enum inside a list of schemas, such as oneOf', () => {
    const document = { oneOf: [{ enum: ['b', 'a'] }, { enum: [2, 1] }] };

    expect(canonicalizeEnums(document)).toEqual({
      oneOf: [{ enum: ['a', 'b'] }, { enum: [1, 2] }],
    });
  });

  it('passes over null values, and keeps every other list in its order', () => {
    const document = {
      example: null,
      required: ['zeta', 'alpha'],
      properties: { kind: { enum: ['b', 'a'] } },
    };

    expect(canonicalizeEnums(document)).toEqual({
      example: null,
      required: ['zeta', 'alpha'],
      properties: { kind: { enum: ['a', 'b'] } },
    });
  });

  it('orders an enum of every primitive type by type name, then value', () => {
    expect(canonicalizeEnums({ enum: ['a', 1, null, true, false] })).toEqual({
      enum: [false, true, null, 1, 'a'],
    });
  });
});

describe('listNullInNullableEnums, inside lists', () => {
  it('adds null to a nullable enum inside a list of schemas', () => {
    expect(
      listNullInNullableEnums({ anyOf: [{ nullable: true, enum: ['A'] }] }),
    ).toEqual({ anyOf: [{ nullable: true, enum: ['A', null] }] });
  });
});
