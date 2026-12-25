import { Icon } from '@/components/ui/icon';
import { Text, TextClassContext } from '@/components/ui/text';
import { sentencesOf, useAnnounced, wordsOf } from '@/lib/announce';
import { cn } from '@/lib/utils';
import { cva, type VariantProps } from 'class-variance-authority';
import type { LucideIcon } from 'lucide-react-native';
import * as React from 'react';
import { View } from 'react-native';

/** The web's alert variants: each a subtle background, border and text pair. */
const alertVariants = cva('relative w-full rounded-lg border px-4 py-3', {
  variants: {
    variant: {
      default: 'border-border bg-card',
      destructive: 'border-destructive-border bg-destructive-subtle',
      success: 'border-success-border bg-success-subtle',
      warning: 'border-warning-border bg-warning-subtle',
      info: 'border-info-border bg-info-subtle',
    },
  },
  defaultVariants: { variant: 'default' },
});

const alertTextVariants = cva('text-sm', {
  variants: {
    variant: {
      default: 'text-card-foreground',
      destructive: 'text-destructive-subtle-foreground',
      success: 'text-success-subtle-foreground',
      warning: 'text-warning-subtle-foreground',
      info: 'text-info-subtle-foreground',
    },
  },
  defaultVariants: { variant: 'default' },
});

/**
 * A message box with an icon, a title and a description. An error, the
 * `destructive` one, is said to a screen reader when it appears; any other kind
 * only with `announce`, for what answers something the person just did.
 *
 * @example
 * <Alert variant="destructive" icon={CircleAlertIcon}>
 *   <AlertTitle>Email or password is incorrect</AlertTitle>
 *   <AlertDescription>Check both and try again.</AlertDescription>
 * </Alert>
 */
function Alert({
  className,
  variant,
  children,
  icon,
  announce = variant === 'destructive',
  ...props
}: React.ComponentProps<typeof View> &
  React.RefAttributes<View> &
  VariantProps<typeof alertVariants> & {
    icon: LucideIcon;
    /** Or the words to say, when those shown go on changing: a countdown. */
    announce?: boolean | string;
  }) {
  const text = alertTextVariants({ variant });
  useAnnounced(announce === true ? sentencesOf(children) : announce);
  return (
    <TextClassContext.Provider value={text}>
      <View
        role="alert"
        className={cn(alertVariants({ variant }), className)}
        {...props}
      >
        <View className="absolute left-4 top-3.5">
          <Icon as={icon} className={cn('size-4', text)} />
        </View>
        {children}
      </View>
    </TextClassContext.Provider>
  );
}

function AlertTitle({
  className,
  ...props
}: React.ComponentProps<typeof Text>) {
  return (
    <Text className={cn('pl-7 font-medium leading-5', className)} {...props} />
  );
}

function AlertDescription({
  className,
  ...props
}: React.ComponentProps<typeof Text>) {
  return <Text className={cn('pl-7 leading-5', className)} {...props} />;
}

/**
 * An error in a line of text, beside what it's about, said to a screen reader
 * when it appears.
 *
 * @example {failed && <AlertText className="text-xs">Couldn’t save. Try again.</AlertText>}
 */
function AlertText({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof Text>, 'role'>) {
  useAnnounced(wordsOf(children));
  return (
    <Text
      role="alert"
      className={cn('text-sm text-destructive', className)}
      {...props}
    >
      {children}
    </Text>
  );
}

export { Alert, AlertDescription, AlertText, AlertTitle };
