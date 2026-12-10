import type { ReactNode } from 'react';
import { Modal, Pressable, View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { Text } from '@/components/ui/text';

/**
 * A dialog in the middle of the screen, as design 13 draws "Discard unsaved
 * changes?": the title, an optional line under it, then its content (the
 * actions, stacked full width), lifted above the keyboard. A modal named by
 * its title; Back closes it, and so does tapping the scrim unless
 * `dismissable` is false.
 *
 * @example
 * <Dialog title="Discard unsaved changes?" open={open} onClose={stay}>
 *   <Button variant="destructive" onPress={leave}><Text>Discard changes</Text></Button>
 * </Dialog>
 */
export function Dialog({
  title,
  description,
  open,
  onClose,
  dismissable = true,
  children,
}: {
  title: string;
  description?: string;
  open: boolean;
  onClose: () => void;
  dismissable?: boolean;
  children: ReactNode;
}) {
  return (
    <Modal
      visible={open}
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior="padding"
        className="flex-1 justify-center p-4"
      >
        <Pressable
          testID="dialog-scrim"
          // Back closes the dialog for a screen reader; the scrim is for touch.
          accessible={false}
          importantForAccessibility="no"
          onPress={dismissable ? onClose : undefined}
          className="absolute inset-0 bg-overlay"
        />
        <View
          role="dialog"
          aria-modal
          accessibilityLabel={title}
          className="gap-4 rounded-xl border border-border bg-popover p-5"
        >
          <View className="gap-2">
            <Text
              role="heading"
              className="text-lg font-semibold text-popover-foreground"
            >
              {title}
            </Text>
            {description && (
              <Text className="text-sm text-muted-foreground">
                {description}
              </Text>
            )}
          </View>
          {children}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
