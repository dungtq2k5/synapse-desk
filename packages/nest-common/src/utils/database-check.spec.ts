import { assertTablesExist } from './database-check';

describe('assertTablesExist', () => {
  const db = (present: string[]) => ({
    $queryRaw: <T>() =>
      Promise.resolve(present.map((table_name) => ({ table_name })) as T),
  });

  it('names every expected table the database lacks', async () => {
    await expect(
      assertTablesExist(db(['tickets']), ['tickets', 'ticket_messages']),
    ).rejects.toThrow('missing 1 expected table(s): ticket_messages');
    await expect(
      assertTablesExist(db(['tickets']), ['tickets']),
    ).resolves.toBeUndefined();
    // Each table is found among several, not only when it is the one row.
    await expect(
      assertTablesExist(db(['tickets', 'ticket_messages']), [
        'tickets',
        'ticket_messages',
      ]),
    ).resolves.toBeUndefined();
  });
});
