import { ApiError } from '@synapsedesk/api-client';
import { serverMessage } from './failure';

describe('serverMessage', () => {
  it.each([
    [new ApiError(409, { error: 'Already assigned!' }), 'Already assigned!'],
    [new ApiError(500, { error: 'Try later!' }), 'Try later!'],
    [new TypeError('Failed to fetch'), 'Check your connection and try again.'],
    ['offline', 'Check your connection and try again.'],
    [null, 'Check your connection and try again.'],
  ])('%s → %s', (error, words) => {
    expect(serverMessage(error)).toBe(words);
  });
});
