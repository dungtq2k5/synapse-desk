import { Logger } from '@nestjs/common';
import { fromStoredCitations } from './message.mapper';

/**
 * A stored citation only `toStoredCitations` wrote: anything else is named in
 * an error and left out as before. Nest's logger prints nothing under the test
 * console guard, so each row spies on the call itself.
 */
describe('unreadable stored citations', () => {
  const good = {
    chunkId: 'c1',
    documentId: 'd1',
    documentTitle: 'Handbook',
    pageNumber: null,
    vectorPointId: 'v1',
  };
  let error: jest.SpyInstance;
  beforeEach(() => {
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('**names a malformed entry and the message**, and keeps the good ones', () => {
    const bad = { chunkId: 'c2', documentId: 7 };

    expect(fromStoredCitations([good, bad], 'm-9')).toEqual({
      items: [{ ...good, pageNumber: undefined }],
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `Message m-9 has an unreadable citation, left out: ${JSON.stringify(bad)}`,
    );
  });

  it.each([
    ['not an object', 'c'],
    ['null', null],
    ['a numeric chunk id', { ...good, chunkId: 1 }],
    ['a numeric document id', { ...good, documentId: 1 }],
    ['a numeric title', { ...good, documentTitle: 1 }],
    ['a page that is text', { ...good, pageNumber: '4' }],
    ['a missing page', { ...good, pageNumber: undefined }],
    ['a numeric vector point', { ...good, vectorPointId: 1 }],
  ])('**drops and names an entry with %s**', (_case, bad) => {
    expect(fromStoredCitations([bad, good], 'm-9')).toEqual({
      items: [{ ...good, pageNumber: undefined }],
    });
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('keeps a numbered page', () => {
    expect(fromStoredCitations([{ ...good, pageNumber: 4 }], 'm-9')).toEqual({
      items: [{ ...good, pageNumber: 4 }],
    });
    expect(error).not.toHaveBeenCalled();
  });

  it('**names a column that is not a list**, and reads it as no citations as before', () => {
    expect(fromStoredCitations({ items: [good] }, 'm-9')).toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      `Message m-9 has citations that are not a list: ${JSON.stringify({ items: [good] })}`,
    );
  });

  it('says nothing for no citations or readable ones', () => {
    expect(fromStoredCitations(null, 'm-9')).toBeUndefined();
    expect(fromStoredCitations([], 'm-9')).toEqual({ items: [] });
    expect(fromStoredCitations([good], 'm-9')).toEqual({
      items: [{ ...good, pageNumber: undefined }],
    });

    expect(error).not.toHaveBeenCalled();
  });
});
