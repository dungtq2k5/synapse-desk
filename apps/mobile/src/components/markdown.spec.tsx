import { fireEvent, render, screen } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { Markdown } from './markdown';

describe('Markdown', () => {
  it('renders what agents write: emphasis, lists, code and links', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await render(
      <Markdown>
        {
          '# Steps\n\nClaim **€450**, then:\n\n1. Send the `receipt`\n2. Read [the policy](https://example.com/policy)'
        }
      </Markdown>,
    );

    expect(screen.getByText('Steps')).toBeOnTheScreen();
    expect(screen.getByText('€450').props.className).toContain('font-semibold');
    expect(screen.getByText('1.')).toBeOnTheScreen();
    expect(screen.getByText('2.')).toBeOnTheScreen();
    expect(screen.getByText('receipt')).toBeOnTheScreen();
    await fireEvent.press(screen.getByRole('link', { name: 'the policy' }));
    expect(open).toHaveBeenCalledWith('https://example.com/policy');
  });

  /** The guard: no raw HTML. A message's HTML shows as the text it is. */
  it.each([
    '<script>alert(1)</script>',
    '<img src="x" onerror="alert(1)">',
    'Hi <b onmouseover="alert(1)">there</b>',
  ])('shows %s as text, never as HTML', async (source) => {
    await render(<Markdown>{source}</Markdown>);

    expect(screen.getByText(source, { exact: false })).toBeOnTheScreen();
  });

  it.each([
    ['[click](javascript:alert(1))', 'click'],
    ['[data](data:text/html;base64,PHNjcmlwdD4=)', 'data'],
    ['[file](file:///etc/passwd)', 'file'],
    ['[mixed](JaVaScRiPt:alert(1))', 'mixed'],
    ['[space](< javascript:alert(1)>)', 'space'],
    ['[coded](&#32;javascript:alert(1))', 'coded'],
    ['<javascript:alert(1)>', 'javascript:alert(1)'],
    ['[app](intent://scan/#Intent;scheme=zxing;end)', 'app'],
    ['[here](/tickets/1)', 'here'],
    ['[host](//evil.test/a)', 'host'],
  ])('keeps %s as text, never a link', async (source, text) => {
    await render(<Markdown>{source}</Markdown>);

    expect(screen.getByText(text)).toBeOnTheScreen();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('links a mail address, and http in any case', async () => {
    await render(
      <Markdown>
        {'[mail](mailto:help@example.com) [web](HTTPS://example.com)'}
      </Markdown>,
    );
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it('shows an image as its alt text, loading nothing', async () => {
    await render(
      <Markdown>{'![the chart](https://example.com/c.png)'}</Markdown>,
    );

    expect(screen.getByText('the chart')).toBeOnTheScreen();
    expect(JSON.stringify(screen.toJSON())).not.toMatch(
      /"type":"Image"|https:\/\/example\.com\/c\.png/,
    );
  });

  describe('with gfm', () => {
    const TABLE = '| Item | Limit |\n| --- | --- |\n| Desk | 200 |';

    it('renders a table, its header row strong', async () => {
      await render(<Markdown gfm>{TABLE}</Markdown>);
      expect(screen.getByText('Item').props.className).toContain(
        'font-semibold',
      );
      expect(screen.getByText('Desk').props.className).not.toContain(
        'font-semibold',
      );
      expect(screen.getByText('200')).toBeOnTheScreen();
      expect(screen.queryByText(/---/)).toBeNull();
    });

    it('strikes through, and ticks a task list', async () => {
      await render(
        <Markdown gfm>{'~~old~~ new\n\n- [x] Sent\n- [ ] Approved'}</Markdown>,
      );
      expect(screen.getByText('old').props.className).toContain('line-through');
      expect(screen.getByText('☑')).toBeOnTheScreen();
      expect(screen.getByText('☐')).toBeOnTheScreen();
    });

    it('leaves a table as its text without gfm, as messages have it', async () => {
      await render(<Markdown>{TABLE}</Markdown>);
      expect(screen.getByText(/\| Item \| Limit \|/)).toBeOnTheScreen();
    });
  });
});
