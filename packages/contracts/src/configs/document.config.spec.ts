import { asDocumentFileType } from './document.config';

describe('asDocumentFileType', () => {
  it('passes a stored type through and refuses one confirm never writes', () => {
    expect(asDocumentFileType('pdf')).toBe('pdf');
    expect(() => asDocumentFileType('exe')).toThrow("'exe'");
  });
});
