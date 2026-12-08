import { Pressable, type PressableProps } from 'react-native';
import { SvgXml } from 'react-native-svg';
import { GOOGLE_G } from '@/components/brand/google-g-svg';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

/**
 * Google's sign-in button, as the web draws it from Google's branding
 * guidelines: the four-color "G", "Continue with Google" in Roboto Medium
 * 14/20, 40 px tall, a 1 px border and 4 px corners, on Google's light or
 * dark surface through the `google-button` tokens. Not a `Button`: its colors
 * are Google's.
 *
 * @example <GoogleButton disabled={busy} onPress={start} />
 */
export function GoogleButton({
  disabled,
  className,
  ...props
}: PressableProps & { className?: string }) {
  return (
    <Pressable
      role="button"
      testID="google"
      disabled={disabled}
      className={cn(
        'h-10 w-full flex-row items-center justify-center gap-2.5 rounded-sm border border-google-button-border bg-google-button-bg px-3',
        disabled && 'opacity-50',
        className,
      )}
      {...props}
    >
      <SvgXml xml={GOOGLE_G} width={18} height={18} />
      <Text className="font-google text-sm font-medium text-google-button-fg">
        Continue with Google
      </Text>
    </Pressable>
  );
}
