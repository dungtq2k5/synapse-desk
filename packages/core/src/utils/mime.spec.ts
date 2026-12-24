import { mimeEssence } from './mime';

describe('mimeEssence', () => {
  it.each([
    ['audio/webm;codecs=opus', 'audio/webm'],
    [' Audio/WebM ; codecs=opus', 'audio/webm'],
    ['image/png', 'image/png'],
    [null, ''],
    [undefined, ''],
  ])('%j is %j', (contentType, essence) => {
    expect(mimeEssence(contentType)).toBe(essence);
  });
});
