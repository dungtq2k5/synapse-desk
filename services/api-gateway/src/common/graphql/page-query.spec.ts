import { DEFAULT_SEARCH } from '@synapsedesk/contracts';
import { toPageQuery } from './page-query';
import { MAX_PAGE_SIZE } from '../config/graphql-limits.config';

describe('toPageQuery', () => {
  it('**carries the page, newest first, sorted by the default**', () => {
    expect(toPageQuery({ page: 3, first: 20 })).toEqual({
      page: 3,
      limit: 20,
      searchTerm: undefined,
      sortBy: DEFAULT_SEARCH.SORT_BY,
      sortOrder: 'DESC',
    });
  });

  it('**clamps `first` to the page cap**, and keeps a smaller one', () => {
    expect(toPageQuery({ page: 1, first: MAX_PAGE_SIZE + 1 }).limit).toBe(
      MAX_PAGE_SIZE,
    );
    expect(toPageQuery({ page: 1, first: 1 }).limit).toBe(1);
  });

  it('**passes a search term and a sort field through; a null term is none**', () => {
    expect(
      toPageQuery({ page: 1, first: 5, searchTerm: 'printer' }, 'title'),
    ).toMatchObject({
      searchTerm: 'printer',
      sortBy: 'title',
    });
    expect(
      toPageQuery({ page: 1, first: 5, searchTerm: null }).searchTerm,
    ).toBeUndefined();
  });
});
