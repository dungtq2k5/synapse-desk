import type { ReactNode } from 'react';
import { View } from 'react-native';
import { Text } from '@/components/ui/text';

/**
 * One section of an account screen, as the web's: a card headed by its
 * title (with a badge beside it, such as two-step's On) and its lead.
 *
 * @example <SectionCard title="Sessions" lead="Where you’re signed in.">…</SectionCard>
 */
export function SectionCard({
  title,
  badge,
  lead,
  children,
}: {
  title: string;
  badge?: ReactNode;
  lead?: string;
  children: ReactNode;
}) {
  return (
    <View className="gap-5 rounded-xl border border-border bg-card p-6">
      <View className="gap-1">
        <View className="flex-row flex-wrap items-center gap-2">
          <Text role="heading" className="text-base font-semibold">
            {title}
          </Text>
          {badge}
        </View>
        {lead && <Text className="text-sm text-muted-foreground">{lead}</Text>}
      </View>
      {children}
    </View>
  );
}
