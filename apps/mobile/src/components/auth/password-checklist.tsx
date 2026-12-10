import { PASSWORD_RULES, type PasswordRule } from '@synapsedesk/client-logic';
import { CircleCheckIcon, CircleXIcon } from 'lucide-react-native';
import { View } from 'react-native';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';

/**
 * The password rules, ticked as they're met, as the web's checklist. Each
 * rule's state is in its accessible name, not its color alone.
 *
 * @example <PasswordChecklist value={password} />
 */
export function PasswordChecklist({
  value,
  rules = PASSWORD_RULES,
}: {
  value: string;
  rules?: PasswordRule[];
}) {
  return (
    <View role="list" className="gap-1">
      {rules.map((rule) => {
        const met = rule.test(value);
        return (
          <View
            key={rule.label}
            role="listitem"
            accessible
            accessibilityLabel={`${rule.label}, ${met ? 'met' : 'not met'}`}
            className="flex-row items-center gap-2"
          >
            <Icon
              as={met ? CircleCheckIcon : CircleXIcon}
              className={
                met ? 'size-4 text-success' : 'size-4 text-muted-foreground'
              }
            />
            <Text
              className={
                met
                  ? 'text-sm text-foreground'
                  : 'text-sm text-muted-foreground'
              }
            >
              {rule.label}
            </Text>
          </View>
        );
      })}
    </View>
  );
}
