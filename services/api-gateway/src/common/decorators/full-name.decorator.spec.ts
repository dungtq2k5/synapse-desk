import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { FullName } from './full-name.decorator';

class Person {
  @FullName()
  fullName!: string;
}

const read = (fullName: unknown) => {
  const person = plainToInstance(Person, { fullName });
  return {
    fullName: person.fullName,
    refused: validateSync(person).flatMap(({ constraints }) =>
      Object.keys(constraints ?? {}),
    ),
  };
};

describe('FullName', () => {
  it('**trims, then takes 2 to 150 characters**', () => {
    expect(read('  Ada Lovelace ')).toEqual({
      fullName: 'Ada Lovelace',
      refused: [],
    });
    expect(read('Li').refused).toEqual([]);
    expect(read('x'.repeat(150)).refused).toEqual([]);
  });

  it.each([
    ['only spaces', '   ', 'minLength'],
    ['one character', 'A', 'minLength'],
    ['one character and spaces', ' A ', 'minLength'],
    ['151 characters', 'x'.repeat(151), 'maxLength'],
    ['an emoji', 'Ada 🚀', 'noEmoji'],
  ])('**refuses %s**', (_what, value, rule) => {
    expect(read(value).refused).toEqual([rule]);
  });

  it('refuses a name that is not a string', () => {
    expect(read(42).refused).toContain('isString');
  });
});
