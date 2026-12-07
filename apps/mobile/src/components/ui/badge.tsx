import { TextClassContext } from '@/components/ui/text';
import { cn } from '@/lib/utils';
import { cva, type VariantProps } from 'class-variance-authority';
import { View, type ViewProps } from 'react-native';

const badgeVariants = cva(
  'shrink-0 flex-row items-center justify-center gap-1 self-start overflow-hidden rounded-full border border-transparent px-2 py-0.5',
  {
    variants: {
      variant: {
        default: 'bg-primary',
        secondary: 'bg-secondary',
        outline: 'border-border',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

const badgeTextVariants = cva('text-xs font-medium', {
  variants: {
    variant: {
      default: 'text-primary-foreground',
      secondary: 'text-secondary-foreground',
      outline: 'text-foreground',
    },
  },
  defaultVariants: { variant: 'default' },
});

/**
 * The web's badge: a small rounded label. Its text (and an icon's color)
 * comes from the variant, or from `textClassName`.
 *
 * @example <Badge className="bg-status-ticket-new-bg" textClassName="text-status-ticket-new-fg"><Text>New</Text></Badge>
 */
function Badge({
  className,
  textClassName,
  variant,
  ...props
}: ViewProps &
  VariantProps<typeof badgeVariants> & {
    className?: string;
    textClassName?: string;
  }) {
  return (
    <TextClassContext.Provider
      value={cn(badgeTextVariants({ variant }), textClassName)}
    >
      <View className={cn(badgeVariants({ variant }), className)} {...props} />
    </TextClassContext.Provider>
  );
}

export { Badge };
