import { type ReactNode, useState } from 'react';
import { type LayoutChangeEvent, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Lockup } from '@/components/brand/lockup';
import { Text } from '@/components/ui/text';

/** The space kept between the keyboard and what it must not cover. */
const KEYBOARD_GAP = 24;

/**
 * How far a code screen's primary button reaches below the field's input,
 * for `AuthScreen`'s `reach`. The field (its label, input and error) and the
 * button are children of one view; the input is a child of the field. Each
 * reports its layout: the field where it starts, the input and the button
 * where they end.
 *
 * @example const { reach, onFieldLayout, onInputLayout, onButtonLayout } = useReach();
 */
export function useReach() {
  const [field, setField] = useState(0);
  const [input, setInput] = useState(0);
  const [button, setButton] = useState(0);
  const layout =
    (set: (value: number) => void, edge: 'top' | 'bottom') =>
    ({ nativeEvent: { layout: box } }: LayoutChangeEvent) =>
      set(edge === 'top' ? box.y : box.y + box.height);
  return {
    reach: Math.max(0, button - field - input),
    onFieldLayout: layout(setField, 'top'),
    onInputLayout: layout(setInput, 'bottom'),
    onButtonLayout: layout(setButton, 'bottom'),
  };
}

/**
 * A sign-in screen, as the web's phone layout draws it: the lockup centered,
 * then one column with the screen's heading, its lead, and the form. Scrolls,
 * and scrolls the focused field above the keyboard (which, edge to edge, no
 * longer resizes the window), along with `reach` more below it: a code
 * screen's primary button, from `useReach`.
 */
export function AuthScreen({
  title,
  lead,
  above,
  reach = 0,
  children,
}: {
  title: string;
  lead?: ReactNode;
  /** Shown above the heading, e.g. "Step 1 of 2". */
  above?: string;
  /** How far below the focused field the keyboard leaves clear, in dp. */
  reach?: number;
  children: ReactNode;
}) {
  return (
    <SafeAreaView className="flex-1 bg-background">
      <KeyboardAwareScrollView
        testID="auth-screen"
        keyboardShouldPersistTaps="handled"
        bottomOffset={KEYBOARD_GAP + reach}
        style={{ flex: 1 }}
      >
        <View className="gap-8 px-4 py-12">
          <View className="items-center">
            <Lockup />
          </View>
          <View className="gap-6">
            <View className="gap-1.5">
              {above && (
                <Text className="text-sm text-muted-foreground">{above}</Text>
              )}
              <Text
                role="heading"
                className="text-2xl font-semibold tracking-tight"
              >
                {title}
              </Text>
              {lead && (
                <Text className="text-sm text-muted-foreground">{lead}</Text>
              )}
            </View>
            {children}
          </View>
        </View>
      </KeyboardAwareScrollView>
    </SafeAreaView>
  );
}
