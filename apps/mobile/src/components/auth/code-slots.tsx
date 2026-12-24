import { TOTP_CODE_LENGTH } from '@synapsedesk/contracts';
import { type ComponentRef, useRef, useState } from 'react';
import { type LayoutChangeEvent, TextInput, View } from 'react-native';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

/**
 * A numeric code as the web draws it: its slots in two joined halves (6 is
 * 3 + 3) with a dash between. It's an authenticator app's length unless given
 * another: a texted code is as long as the server says. One text field over
 * them takes the typing (and the keyboard's one-time-code suggestion); the
 * slots show it. Digits only.
 *
 * Three things keep that field working on Android: it's nearly, not fully,
 * transparent (a view at opacity 0 leaves the accessibility tree, and the
 * opacity is inline because an arbitrary opacity class isn't applied to it);
 * nothing pressable wraps it (the wrapper would take the touch); and the
 * active slot gets no z-index, which would make the renderer re-parent the
 * field and drop its focus the moment it's gained.
 *
 * @example <CodeSlots value={code} onChange={setCode} onComplete={verify} invalid={Boolean(error)} />
 */
export function CodeSlots({
  value,
  onChange,
  onComplete,
  length = TOTP_CODE_LENGTH,
  invalid,
  label = 'Verification code',
  autoFocus = true,
  testID = 'code',
  spaced = false,
  onLayout,
}: {
  value: string;
  onChange: (value: string) => void;
  /** Called with the code once all its digits are in. */
  onComplete?: (value: string) => void;
  /** How many digits the code has. */
  length?: number;
  invalid?: boolean;
  label?: string;
  autoFocus?: boolean;
  testID?: string;
  /** Each slot on its own, a gap between, as the web's signed-in dialogs draw them. */
  spaced?: boolean;
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [focused, setFocused] = useState(false);

  const change = (text: string) => {
    const digits = text.replace(/\D/g, '').slice(0, length);
    onChange(digits);
    if (digits.length === length) onComplete?.(digits);
  };

  const half = Math.ceil(length / 2);
  const slot = (index: number) => {
    const first = index === 0 || index === half;
    const last = index === half - 1 || index === length - 1;
    const active = focused && index === Math.min(value.length, length - 1);
    return (
      <View
        key={index}
        testID="code-slot"
        className={cn(
          'h-11 w-11 shrink items-center justify-center border-y border-r border-input bg-background dark:bg-input/30',
          (first || spaced) && 'rounded-l-md border-l',
          (last || spaced) && 'rounded-r-md',
          invalid && 'border-destructive',
          active && 'border-2 border-ring',
        )}
      >
        <Text className="text-xl font-medium">{value[index] ?? ''}</Text>
      </View>
    );
  };

  return (
    <View
      // A long code's slots narrow to fit the screen.
      className="max-w-full flex-row items-center gap-3 self-start"
      onLayout={onLayout}
    >
      <View className={cn('shrink flex-row', spaced && 'gap-2')}>
        {Array.from({ length: half }, (_, index) => slot(index))}
      </View>
      <Text className="text-muted-foreground">–</Text>
      <View className={cn('shrink flex-row', spaced && 'gap-2')}>
        {Array.from({ length: length - half }, (_, index) =>
          slot(half + index),
        )}
      </View>
      <TextInput
        ref={input}
        testID={testID}
        accessibilityLabel={label}
        aria-invalid={invalid || undefined}
        value={value}
        onChangeText={change}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        keyboardType="number-pad"
        textContentType="oneTimeCode"
        autoComplete="one-time-code"
        maxLength={length}
        autoFocus={autoFocus}
        caretHidden
        className="absolute inset-0"
        style={{ opacity: 0.02 }}
      />
    </View>
  );
}
