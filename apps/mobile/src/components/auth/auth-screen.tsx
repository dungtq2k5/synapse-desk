import type { ReactNode } from 'react';
import { View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Lockup } from '@/components/brand/lockup';
import { Text } from '@/components/ui/text';

/**
 * A sign-in screen, as the web's phone layout draws it: the lockup centered,
 * then one column with the screen's heading, its lead, and the form. Scrolls,
 * and scrolls the focused field above the keyboard (which, edge to edge, no
 * longer resizes the window).
 */
export function AuthScreen({
  title,
  lead,
  above,
  children,
}: {
  title: string;
  lead?: ReactNode;
  /** Shown above the heading, e.g. "Step 1 of 2". */
  above?: string;
  children: ReactNode;
}) {
  return (
    <SafeAreaView className="flex-1 bg-background">
      <KeyboardAwareScrollView
        keyboardShouldPersistTaps="handled"
        bottomOffset={24}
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
