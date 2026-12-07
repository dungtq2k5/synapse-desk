import { View } from 'react-native';
import { Text } from '@/components/ui/text';

/** The "or" between Google and the email form. */
export function OrDivider() {
  return (
    <View className="flex-row items-center gap-3">
      <View className="h-px flex-1 bg-border" />
      <Text className="text-xs text-muted-foreground">or</Text>
      <View className="h-px flex-1 bg-border" />
    </View>
  );
}
