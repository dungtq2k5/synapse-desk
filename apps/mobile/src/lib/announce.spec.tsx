import { render, renderHook } from '@testing-library/react-native';
import { AccessibilityInfo, Pressable, Text } from 'react-native';
import {
  announcingScreen,
  sentencesOf,
  useAnnounced,
  wordsOf,
} from './announce';

const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
/** What a screen reader was told, in order. */
const heard = () => announce.mock.calls.map(([words]) => words);

beforeEach(() => {
  announce.mockReset().mockImplementation(() => undefined);
});

function Error({ words }: { words: string | null }) {
  useAnnounced(words);
  return null;
}

describe('useAnnounced', () => {
  it('says words when they appear, once while they stay, and again after they went', async () => {
    const { rerender } = await renderHook<void, { words: string | null }>(
      ({ words }) => useAnnounced(words),
      { initialProps: { words: null } },
    );
    expect(heard()).toEqual([]);
    await rerender({ words: 'Couldn’t save.' });
    await rerender({ words: 'Couldn’t save.' });
    expect(heard()).toEqual(['Couldn’t save.']);
    await rerender({ words: 'Too long.' });
    await rerender({ words: null });
    await rerender({ words: 'Too long.' });
    expect(heard()).toEqual(['Couldn’t save.', 'Too long.', 'Too long.']);
  });
});

describe('announcingScreen', () => {
  let focused = true;
  const navigation = { isFocused: () => focused };
  // Called, as the navigators do, not drawn as a component.
  const screenWith = (words: string | null) =>
    announcingScreen({ navigation, children: <Error words={words} /> });
  beforeEach(() => {
    focused = true;
  });

  it('says what appears once the screen is open, not what it opened with', async () => {
    const view = await render(screenWith('Already here.'));
    expect(heard()).toEqual([]);
    await view.rerender(screenWith('New.'));
    expect(heard()).toEqual(['New.']);
  });

  it('says nothing for a screen that isn’t in front', async () => {
    const view = await render(screenWith(null));
    focused = false;
    await view.rerender(screenWith('Behind.'));
    expect(heard()).toEqual([]);
  });
});

describe('wordsOf and sentencesOf', () => {
  it('reads text through its parts, a label for what it stands for, and no button', () => {
    expect(
      wordsOf([
        <Text key="a">
          Try again in {3} {'minutes'}
          {false}.
        </Text>,
        <Text key="b">
          {' '}
          Sent to <Text accessibilityLabel="p, hidden, at n.health">p•••</Text>
        </Text>,
        <Text key="c" role="link" onPress={() => undefined}>
          {' My requests'}
        </Text>,
        <Pressable key="d" onPress={() => undefined}>
          <Text>Try again</Text>
        </Pressable>,
      ]),
    ).toBe(
      'Try again in 3 minutes. Sent to p, hidden, at n.health My requests',
    );
  });

  it.each([
    ['Couldn’t sign in', 'Couldn’t sign in. Again.'],
    ['Not valid!', 'Not valid! Again.'],
    ['Really?', 'Really? Again.'],
    ['Sending…', 'Sending… Again.'],
  ])('ends a part with a stop only when it has none: %s', (title, words) => {
    expect(
      sentencesOf([
        <Text key="t">{title}</Text>,
        <Text key="empty"> </Text>,
        <Text key="d">Again.</Text>,
      ]),
    ).toBe(words);
  });
});
