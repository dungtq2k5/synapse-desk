import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { SearchBox } from './toolbar';

/** The box and a "Clear filters" button, as a console list wires them. */
function Harness() {
  const [value, setValue] = useState<string | undefined>('acme');
  return (
    <>
      <SearchBox label="Search by name" value={value} onSearch={setValue} />
      <p data-testid="sent">{value ?? 'none'}</p>
      <button type="button" onClick={() => setValue(undefined)}>
        Clear filters
      </button>
    </>
  );
}

describe('the console search box', () => {
  it('clears itself, and empties when the filters clear', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const box = screen.getByRole('searchbox', { name: 'Search by name' });
    expect(box).toHaveValue('acme');

    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(box).toHaveValue('');
    expect(screen.getByTestId('sent')).toHaveTextContent('none');
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();

    await user.type(box, 'northwind');
    await waitFor(() =>
      expect(screen.getByTestId('sent')).toHaveTextContent('northwind'),
    );

    // The list's own Clear filters empties the box, not just the results.
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(box).toHaveValue('');
  });
});
