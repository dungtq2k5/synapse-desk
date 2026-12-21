import { fireEvent, render, screen } from '@testing-library/react-native';
import { Avatar } from './avatar';

const PHOTO = 'https://storage.test/priya.jpg';

describe('Avatar', () => {
  it('shows the photo when there is one', async () => {
    await render(<Avatar uri={PHOTO} name="Priya Shah" imageTestID="photo" />);
    expect(screen.getByTestId('photo')).toHaveProp('source', { uri: PHOTO });
    expect(screen.queryByText('PS')).toBeNull();
  });

  it('shows initials when there is no photo', async () => {
    await render(<Avatar uri={null} name="Priya Shah" imageTestID="photo" />);
    expect(screen.getByText('PS')).toBeOnTheScreen();
    expect(screen.queryByTestId('photo')).toBeNull();
  });

  it('falls back to initials when the photo doesn’t load, and tries a new one', async () => {
    const view = await render(
      <Avatar uri={PHOTO} name="Priya Shah" imageTestID="photo" />,
    );
    await fireEvent(screen.getByTestId('photo'), 'error', {
      nativeEvent: { error: 'HTTP 404' },
    });
    expect(screen.getByText('PS')).toBeOnTheScreen();
    expect(screen.queryByTestId('photo')).toBeNull();

    await view.rerender(
      <Avatar
        uri="https://storage.test/priya-2.jpg"
        name="Priya Shah"
        imageTestID="photo"
      />,
    );
    expect(screen.getByTestId('photo')).toHaveProp('source', {
      uri: 'https://storage.test/priya-2.jpg',
    });
  });
});
