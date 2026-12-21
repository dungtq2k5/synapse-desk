import { initials } from '@synapsedesk/client-logic';
import { useState } from 'react';
import { Image, View, type ViewProps } from 'react-native';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

/**
 * A person's photo in a circle, or their initials when there's none or it
 * doesn't load: the link is signed without checking the object is still
 * there, so a 404 must not leave an empty circle. The web's Radix Avatar does
 * the same. A new `uri` gets a fresh try.
 *
 * @example <Avatar uri={user.avatarUrl} name={user.fullName} className="size-10" />
 */
export function Avatar({
  uri,
  name,
  className,
  textClassName,
  imageClassName,
  imageTestID,
  children,
  ...props
}: ViewProps & {
  uri: string | null | undefined;
  name: string;
  textClassName?: string;
  imageClassName?: string;
  imageTestID?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <View
      className={cn(
        'items-center justify-center overflow-hidden rounded-full bg-secondary',
        className,
      )}
      {...props}
    >
      {uri && failed !== uri ? (
        <Image
          testID={imageTestID}
          source={{ uri }}
          onError={() => setFailed(uri)}
          className={cn('size-full', imageClassName)}
        />
      ) : (
        <Text
          className={cn(
            'text-sm font-medium text-secondary-foreground',
            textClassName,
          )}
        >
          {initials(name)}
        </Text>
      )}
      {children}
    </View>
  );
}
