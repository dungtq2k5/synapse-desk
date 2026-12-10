import { CheckIcon, XIcon, type LucideIcon } from 'lucide-react-native';
import type { ReactNode } from 'react';
import { Modal, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';

/**
 * A bottom sheet, as design 13 draws Sort: a handle, the title, then its rows,
 * over a scrim. A modal named by its title; tapping the scrim or Back closes
 * it, and so does its Close button when it has one (`closable`). A line under
 * the title when given (`description`). Scrolls when its rows don't fit.
 *
 * @example
 * <Sheet title="Type" open={open} onClose={() => setOpen(false)}>
 *   <SheetOption label="All types" checked onPress={…} />
 * </Sheet>
 */
export function Sheet({
  title,
  open,
  onClose,
  closable = false,
  description,
  children,
}: {
  title: string;
  description?: string;
  open: boolean;
  onClose: () => void;
  closable?: boolean;
  children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <Modal
      visible={open}
      transparent
      animationType="slide"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <View className="flex-1 justify-end">
        <Pressable
          testID="sheet-scrim"
          // Back closes the sheet for a screen reader; the scrim is for touch.
          accessible={false}
          importantForAccessibility="no"
          onPress={onClose}
          className="absolute inset-0 bg-overlay"
        />
        <View
          role="dialog"
          aria-modal
          accessibilityLabel={title}
          className="max-h-[80%] items-center rounded-t-[16px] bg-popover pt-2"
          style={{ paddingBottom: 24 + insets.bottom }}
        >
          <View className="h-1 w-8 rounded-full bg-muted-foreground" />
          <View className="w-full flex-row items-center py-2 pl-4 pr-2">
            <Text
              role="heading"
              className="flex-1 text-base font-semibold tracking-[-0.08px] text-popover-foreground"
            >
              {title}
            </Text>
            {closable && (
              <Button
                variant="ghost"
                size="icon"
                accessibilityLabel="Close"
                onPress={onClose}
              >
                <Icon as={XIcon} className="size-4 text-popover-foreground" />
              </Button>
            )}
          </View>
          {description && (
            <Text className="-mt-1 w-full px-4 pb-2 text-xs text-muted-foreground">
              {description}
            </Text>
          )}
          <ScrollView className="w-full">{children}</ScrollView>
        </View>
      </View>
    </Modal>
  );
}

/** A choice in a sheet: one of several (`radio`), the chosen one checked. */
export function SheetOption({
  label,
  checked,
  onPress,
}: {
  label: string;
  checked: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      role="radio"
      accessibilityState={{ checked }}
      onPress={onPress}
      className="h-12 w-full flex-row items-center gap-3 px-4 active:bg-accent"
    >
      <Text className="flex-1 text-sm text-popover-foreground">{label}</Text>
      {checked && (
        <Icon as={CheckIcon} className="size-4 text-popover-foreground" />
      )}
    </Pressable>
  );
}

/** A group's label among a sheet's options, as the web's select labels one. */
export function SheetLabel({ children }: { children: string }) {
  return (
    <Text className="px-4 pb-1 pt-3 text-xs font-medium text-muted-foreground">
      {children}
    </Text>
  );
}

/**
 * An action in a sheet, which closes it; an icon before it when given, and
 * in the destructive color when it deletes (`destructive`).
 */
export function SheetAction({
  label,
  icon,
  role = 'button',
  destructive = false,
  onPress,
}: {
  label: string;
  icon?: LucideIcon;
  role?: 'button' | 'link';
  destructive?: boolean;
  onPress: () => void;
}) {
  const color = destructive ? 'text-destructive' : 'text-popover-foreground';
  return (
    <Pressable
      role={role}
      onPress={onPress}
      className="h-12 w-full flex-row items-center gap-3 px-4 active:bg-accent"
    >
      {icon && <Icon as={icon} className={`size-4 ${color}`} />}
      <Text className={`text-sm ${color}`}>{label}</Text>
    </Pressable>
  );
}
