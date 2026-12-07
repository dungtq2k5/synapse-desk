import { EyeIcon, EyeOffIcon } from 'lucide-react-native';
import { useState } from 'react';
import { View } from 'react-native';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input, type InputProps } from '@/components/ui/input';

/** A password field with a show/hide button inside its right edge. */
export function PasswordInput(props: Omit<InputProps, 'secureTextEntry'>) {
  const [shown, setShown] = useState(false);

  return (
    <View className="justify-center">
      <Input {...props} secureTextEntry={!shown} className="pr-12" />
      <Button
        variant="ghost"
        size="icon"
        className="absolute right-0"
        accessibilityLabel={shown ? 'Hide password' : 'Show password'}
        accessibilityState={{ selected: shown }}
        onPress={() => setShown((value) => !value)}
      >
        <Icon
          as={shown ? EyeOffIcon : EyeIcon}
          className="size-4 text-muted-foreground"
        />
      </Button>
    </View>
  );
}
