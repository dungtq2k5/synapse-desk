import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { DEFAULT_SEARCH } from '@synapsedesk/contracts';
import { SortOrder } from './generated/synapsedesk/auth/common';
import { emptyPage, toPrismaPage, toSearchFilter } from './pagination';

const page = (over: Partial<ReturnType<typeof emptyPage>> = {}) => ({
  ...emptyPage(),
  ...over,
});

describe('toPrismaPage', () => {
  const SORTABLE = ['createdAt', 'name'] as const;

  it('**sorts by the first sortable field, in the default order, when the caller chose none**', () => {
    expect(toPrismaPage(page(), SORTABLE)).toEqual({
      skip: 0,
      take: DEFAULT_SEARCH.LIMIT,
      orderBy: { createdAt: 'asc' },
    });
  });

  it('pages by the limit, and sorts by the field and direction asked', () => {
    expect(
      toPrismaPage(
        page({
          page: 3,
          limit: 20,
          sortBy: 'name',
          sortOrder: SortOrder.SORT_ORDER_ASC,
        }),
        SORTABLE,
      ),
    ).toEqual({ skip: 40, take: 20, orderBy: { name: 'asc' } });
    expect(
      toPrismaPage(page({ sortOrder: SortOrder.SORT_ORDER_DESC }), SORTABLE)
        .orderBy,
    ).toEqual({ createdAt: 'desc' });
  });

  it('**refuses a field it can’t sort by**, naming the ones it can', () => {
    let error: unknown;
    try {
      toPrismaPage(page({ sortBy: 'passwordHash' }), SORTABLE);
    } catch (caught) {
      error = caught;
    }

    expect((error as RpcException).getError()).toEqual({
      code: status.INVALID_ARGUMENT,
      message:
        "Cannot sort by 'passwordHash'. Sortable fields: createdAt, name",
    });
  });
});

describe('toSearchFilter', () => {
  it('is a case-insensitive contains on the trimmed term, or nothing for a blank one', () => {
    expect(toSearchFilter('  maya ')).toEqual({
      contains: 'maya',
      mode: 'insensitive',
    });
    expect(toSearchFilter('   ')).toBeUndefined();
    expect(toSearchFilter('')).toBeUndefined();
  });
});

describe('emptyPage', () => {
  it('is every field at its proto zero value', () => {
    expect(emptyPage()).toEqual({
      page: 0,
      limit: 0,
      searchTerm: '',
      sortBy: '',
      sortOrder: SortOrder.SORT_ORDER_UNSPECIFIED,
    });
  });
});
