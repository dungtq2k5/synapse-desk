import { Text } from '@/components/ui/text';

/**
 * A screen's title, the web's page `h1`.
 *
 * @example <PageTitle>Knowledge</PageTitle>
 */
export function PageTitle({ children }: { children: string }) {
  return (
    <Text role="heading" className="text-3xl font-semibold tracking-tight">
      {children}
    </Text>
  );
}
