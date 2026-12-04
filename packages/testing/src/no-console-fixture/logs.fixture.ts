// Run by `no-console.spec.ts` in a child Jest, never by the suite itself.
it('logs', () => {
  console.warn('a stray warning');
});

it('spies on the log it expects', () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  console.warn('an expected warning');
  expect(warn).toHaveBeenCalledWith('an expected warning');
  warn.mockRestore();
});
