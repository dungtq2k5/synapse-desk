import { Pressable, View } from 'react-native';
import { cn } from '@/lib/utils';

/**
 * An on/off switch, 36 × 20 as the web's: the primary track when on, the
 * input track when off; disabled, it dims and ignores presses. The name says
 * what it turns on.
 *
 * @example <Switch accessibilityLabel="All types, Email" checked={on} onCheckedChange={save} />
 */
export function Switch({
  checked,
  onCheckedChange,
  disabled = false,
  accessibilityLabel,
  accessibilityHint,
  testID,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  accessibilityLabel: string;
  accessibilityHint?: string;
  testID?: string;
}) {
  return (
    <Pressable
      testID={testID}
      role="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={() => onCheckedChange(!checked)}
      hitSlop={12}
      className={cn(
        'h-5 w-9 justify-center rounded-full px-0.5',
        checked ? 'items-end bg-primary' : 'items-start bg-input',
        disabled && 'opacity-50',
      )}
    >
      <View className="size-4 rounded-full bg-background" />
    </Pressable>
  );
}
