import { mapKnownRows } from './known-rows';

describe('mapKnownRows', () => {
  const map = ({ id, status }: { id: string; status: string }) => {
    if (status === 'RETIRED') throw new Error('"RETIRED" is not one of SENT');
    return id;
  };

  it('**leaves out the row that can’t be mapped, naming its id and value**, and keeps the rest in order', () => {
    const error = jest.fn();

    expect(
      mapKnownRows(
        [
          { id: 'd-1', status: 'SENT' },
          { id: 'd-2', status: 'RETIRED' },
          { id: 'd-3', status: 'SENT' },
        ],
        map,
        { error } as never,
        'webhook delivery',
      ),
    ).toEqual(['d-1', 'd-3']);
    expect(error.mock.calls).toEqual([
      ['Left out webhook delivery d-2: "RETIRED" is not one of SENT!'],
    ]);
  });
});
