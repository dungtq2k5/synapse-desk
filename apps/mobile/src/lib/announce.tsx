import {
  Children,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AccessibilityInfo } from 'react-native';

/** Whether something that appears now is news to whoever is listening. */
const IsNews = createContext<() => boolean>(() => true);

type ScreenProps = {
  navigation: { isFocused: () => boolean };
  children: ReactNode;
};

/**
 * The navigators' `screenLayout`: what is on a screen when it opens isn't
 * announced, and neither is what appears on it while another screen is in front
 * (a tab stays mounted).
 *
 * @example <Stack screenLayout={announcingScreen}>
 */
export function announcingScreen({ navigation, children }: ScreenProps) {
  // The navigator calls this while it draws, so the hooks need a component.
  return (
    <ScreenAnnouncements navigation={navigation}>
      {children}
    </ScreenAnnouncements>
  );
}

function ScreenAnnouncements({ navigation, children }: ScreenProps) {
  // A parent's effect runs after its children's: what comes with the screen
  // finds it still false.
  const opened = useRef(false);
  useEffect(() => {
    opened.current = true;
  }, []);
  const [isNews] = useState(
    () => () => opened.current && navigation.isFocused(),
  );
  return <IsNews value={isNews}>{children}</IsNews>;
}

/**
 * Says `words` to a screen reader when they appear, and again when they change.
 * TalkBack reads no live region that appears together with its text, and a
 * `role="alert"` says nothing by itself.
 *
 * @example useAnnounced(announce && error);
 */
export function useAnnounced(words: string | false | null | undefined): void {
  const isNews = useContext(IsNews);
  useEffect(() => {
    if (words && isNews()) AccessibilityInfo.announceForAccessibility(words);
  }, [words, isNews]);
}

/**
 * The words in `children` as a screen reader should hear them: a label in place
 * of the text it stands for, and no buttons, which are read where they are.
 *
 * @example wordsOf(<Text>Try again in {3} minutes.</Text>) // 'Try again in 3 minutes.'
 */
export function wordsOf(children: ReactNode): string {
  return Children.toArray(children)
    .map((child) => {
      if (typeof child === 'string' || typeof child === 'number')
        return String(child);
      if (!isValidElement<SpokenProps>(child)) return '';
      const { accessibilityLabel, onPress, role } = child.props;
      if (onPress && role !== 'link') return '';
      return accessibilityLabel ?? wordsOf(child.props.children);
    })
    .join('');
}

type SpokenProps = {
  accessibilityLabel?: string;
  onPress?: unknown;
  role?: string;
  children?: ReactNode;
};

/**
 * {@link wordsOf} each of `children`, as sentences: a title has no full stop.
 *
 * @example sentencesOf([<AlertTitle>Couldn’t sign in</AlertTitle>, <AlertDescription>Try again.</AlertDescription>]) // 'Couldn’t sign in. Try again.'
 */
export function sentencesOf(children: ReactNode): string {
  return Children.toArray(children)
    .map((child) => wordsOf(child).trim())
    .filter(Boolean)
    .map((words) => (/[.!?…]$/.test(words) ? words : `${words}.`))
    .join(' ');
}
