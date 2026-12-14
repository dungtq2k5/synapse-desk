import { Prisma } from '../../generated/prisma/client';
import { AMBIGUOUS, RELATIONS } from './relations.generated';

/**
 * The relation map the tenant-scoped client walks, held to what Prisma's
 * generated client publishes rather than to a second reading of the schema.
 */

/** Each model's relation fields as the generated client types them. */
type Objects<M extends Prisma.ModelName> =
  Prisma.TypeMap['model'][M]['payload']['objects'];
type Reached<T> =
  NonNullable<T> extends (infer P)[]
    ? { model: P extends { name: infer N } ? N : never; list: true }
    : {
        model: NonNullable<T> extends { name: infer N } ? N : never;
        list: false;
      };
type FromPrisma = {
  [M in Prisma.ModelName]: { [F in keyof Objects<M>]: Reached<Objects<M>[F]> };
};
type Generated = {
  -readonly [M in keyof typeof RELATIONS]: {
    -readonly [F in keyof (typeof RELATIONS)[M]]: {
      model: (typeof RELATIONS)[M][F] extends { model: infer N } ? N : never;
      list: (typeof RELATIONS)[M][F] extends { list: infer L } ? L : never;
    };
  };
};
type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

describe('the relation map', () => {
  it('**names every relation of every model, with the model it reaches and whether it is a list**', () => {
    // Checked by the compiler: a missing, extra or misread relation makes
    // this `false`, and `npm run typecheck` fails.
    const sameAsPrisma: Same<FromPrisma, Generated> = true;
    expect(sameAsPrisma).toBe(true);
  });

  it('has exactly the models Prisma publishes', () => {
    expect(Object.keys(RELATIONS).sort()).toEqual(
      Object.values(Prisma.ModelName).sort(),
    );
  });

  it('takes no scalar field for a relation', () => {
    const published = Prisma as unknown as Record<
      string,
      Record<string, string>
    >;
    for (const [model, fields] of Object.entries(RELATIONS)) {
      const scalars = Object.keys(published[`${model}ScalarFieldEnum`]);
      expect([
        model,
        Object.keys(fields).filter((f) => scalars.includes(f)),
      ]).toEqual([model, []]);
    }
  });
  it('**lists exactly the models with a `data` or `where` column**, which the walk refuses to update nested', () => {
    const published = Prisma as unknown as Record<
      string,
      Record<string, string>
    >;
    const named = Object.fromEntries(
      Object.values(Prisma.ModelName)
        .map((model) => [
          model,
          Object.keys(published[`${model}ScalarFieldEnum`]).filter(
            (field) => field === 'data' || field === 'where',
          ),
        ])
        .filter(([, columns]) => columns.length > 0),
    );

    expect(AMBIGUOUS).toEqual(named);
  });
});
