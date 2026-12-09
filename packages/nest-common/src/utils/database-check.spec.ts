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
  });
});
