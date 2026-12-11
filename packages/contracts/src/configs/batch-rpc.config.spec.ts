import { normalizeBatchIds } from './batch-rpc.config';

describe('normalizeBatchIds', () => {
  it('reads a missing id list as an empty batch', () => {
    expect(normalizeBatchIds(undefined)).toEqual({ ids: [], overLimit: false });
  });

  it('removes repeated ids, keeping the first order', () => {
    expect(normalizeBatchIds(['b', 'a', 'b', 'a'], 5)).toEqual({
      ids: ['b', 'a'],
      overLimit: false,
    });
  });

  it('passes a batch at the limit and refuses one over it, counting what was asked for', () => {
    expect(normalizeBatchIds(['a', 'b', 'c'], 3)).toEqual({
      ids: ['a', 'b', 'c'],
      overLimit: false,
    });
    expect(normalizeBatchIds(['a', 'b', 'c', 'd'], 3)).toEqual({
      ids: [],
      overLimit: true,
    });
    // Repetition does not slip a batch under the cap.
    expect(normalizeBatchIds(['a', 'a', 'a', 'a'], 3)).toEqual({
      ids: [],
      overLimit: true,
    });
  });
});
