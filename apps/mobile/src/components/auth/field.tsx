import { CircleAlertIcon } from 'lucide-react-native';
import { useEffect, type ReactNode } from 'react';
import { AccessibilityInfo, type LayoutChangeEvent, View } from 'react-native';
import { Icon } from '@/components/ui/icon';
import { Label } from '@/components/ui/label';
import { Text } from '@/components/ui/text';

/**
 * A labeled control with its help and its error, as the web's field draws
 * it. `announce` reads the error out when it appears: an answer from the
 * server rather than a check as you type.
 *
 * @example
 * <Field label="Email" error={errors.email}>
 *   <Input accessibilityLabel="Email" invalid={Boolean(errors.email)} />
 * </Field>
 */
export function Field({
  label,
  labelAside,
  description,
  error,
  announce = false,
  onLayout,
  children,
}: {
  label: string;
  /** Beside the label, right-aligned: "Forgot password?". */
  labelAside?: ReactNode;
  description?: ReactNode;
  error?: string | null;
  announce?: boolean;
  onLayout?: (event: LayoutChangeEvent) => void;
  children: ReactNode;
}) {
  // Said, not left to a live region: TalkBack reads none that appears together
  // with its text.
  useEffect(() => {
    if (announce && error) AccessibilityInfo.announceForAccessibility(error);
  }, [announce, error]);

  return (
    <View className="gap-2" onLayout={onLayout}>
      <View className="flex-row items-center justify-between gap-2">
        <Label>{label}</Label>
        {labelAside}
      </View>
      {children}
      {description && (
        <Text className="text-sm text-muted-foreground">{description}</Text>
      )}
      {error && (
        <View
          className="flex-row items-start gap-1.5"
          role={announce ? 'alert' : undefined}
        >
          <Icon
            as={CircleAlertIcon}
            className="mt-0.5 size-4 text-destructive"
          />
          <Text className="min-w-0 flex-1 text-sm text-destructive">
            {error}
          </Text>
        </View>
      )}
    </View>
  );
}
