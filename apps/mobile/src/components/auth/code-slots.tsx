import { type ComponentRef, useRef, useState } from 'react';
import { type LayoutChangeEvent, TextInput, View } from 'react-native';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

/**
 * A 6-digit code as the web draws it: two joined groups of three slots with a
 * dash between. One text field over them takes the typing (and the keyboard's
 * one-time-code suggestion); the slots show it. Digits only.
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
  invalid,
  label = 'Verification code',
  autoFocus = true,
  testID = 'code',
  spaced = false,
  onLayout,
}: {
  value: string;
  onChange: (value: string) => void;
  /** Called with the code once all six digits are in. */
  onComplete?: (value: string) => void;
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
    const digits = text.replace(/\D/g, '').slice(0, 6);
    onChange(digits);
    if (digits.length === 6) onComplete?.(digits);
  };

  const slot = (index: number) => {
    const first = index % 3 === 0;
    const last = index % 3 === 2;
    const active = focused && index === Math.min(value.length, 5);
    return (
      <View
        key={index}
        className={cn(
          'h-11 w-11 items-center justify-center border-y border-r border-input bg-background dark:bg-input/30',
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
      className="flex-row items-center gap-3 self-start"
      onLayout={onLayout}
    >
      <View className={cn('flex-row', spaced && 'gap-2')}>
        {[0, 1, 2].map(slot)}
      </View>
      <Text className="text-muted-foreground">–</Text>
      <View className={cn('flex-row', spaced && 'gap-2')}>
        {[3, 4, 5].map(slot)}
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
        maxLength={6}
        autoFocus={autoFocus}
        caretHidden
        className="absolute inset-0"
        style={{ opacity: 0.02 }}
      />
    </View>
  );
}
