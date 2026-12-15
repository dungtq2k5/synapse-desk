import { announce, quietScreenErrors, toastError } from './toast';

/** `toast`'s announcements, through the two live regions the layout renders. */
describe('toast', () => {
  const regions = () => {
    document.body.innerHTML =
      '<div id="announcer-polite"></div><div id="announcer-assertive"></div>';
    return {
      polite: document.getElementById('announcer-polite')!,
      assertive: document.getElementById('announcer-assertive')!,
    };
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('clears the polite region at once, then says the text 50 ms later', () => {
    const { polite, assertive } = regions();
    polite.textContent = 'the last one';

    announce('Saved.');

    expect(polite.textContent).toBe('');
    jest.advanceTimersByTime(49);
    expect(polite.textContent).toBe('');
    jest.advanceTimersByTime(1);
    expect(polite.textContent).toBe('Saved.');
    expect(assertive.textContent).toBe('');
  });

  it('says nothing, and doesn’t throw, without the region', () => {
    document.body.innerHTML = '';
    expect(() => announce('Saved.', 'assertive')).not.toThrow();
  });

  it('announces an error assertively, title then description', () => {
    const { assertive } = regions();

    toastError('Couldn’t save', 'Try again.');
    jest.advanceTimersByTime(50);

    expect(assertive.textContent).toBe('Couldn’t save. Try again.');
  });

  it('keeps errors quiet for the window, and only for it', () => {
    const { assertive } = regions();
    jest.setSystemTime(new Date('2026-10-17T12:00:00Z'));

    quietScreenErrors(1_000);
    jest.setSystemTime(new Date('2026-10-17T12:00:00.999Z'));
    toastError('Couldn’t save', 'Try again.');
    jest.advanceTimersByTime(50);
    expect(assertive.textContent).toBe('');

    jest.setSystemTime(new Date('2026-10-17T12:00:01Z'));
    toastError('Couldn’t save', 'Try again.');
    jest.advanceTimersByTime(50);
    expect(assertive.textContent).toBe('Couldn’t save. Try again.');
  });
});
