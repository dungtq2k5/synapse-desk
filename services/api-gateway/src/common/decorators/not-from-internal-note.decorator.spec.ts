import { validateSync } from 'class-validator';
import { NotFromInternalNote } from './not-from-internal-note.decorator';

class Message {
  isInternalNote?: unknown;

  @NotFromInternalNote()
  invokeAi?: unknown;
}

const errors = (message: Message) =>
  validateSync(Object.assign(new Message(), message)).map(
    ({ property, constraints }) => [property, constraints],
  );

describe('NotFromInternalNote', () => {
  it('**refuses an internal note that asks the assistant**', () => {
    expect(errors({ isInternalNote: true, invokeAi: true })).toEqual([
      [
        'invokeAi',
        { notFromInternalNote: "An internal note can't ask the assistant" },
      ],
    ]);
  });

  it.each([
    { isInternalNote: false, invokeAi: true },
    { invokeAi: true },
    { isInternalNote: true, invokeAi: false },
    { isInternalNote: true },
    {},
  ])('accepts %j', (message) => {
    expect(errors(message)).toEqual([]);
  });
});
