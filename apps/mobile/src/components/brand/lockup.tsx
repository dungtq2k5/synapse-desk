import { useColorScheme } from 'nativewind';
import { SvgXml } from 'react-native-svg';
import { LOCKUP_DARK, LOCKUP_LIGHT } from './lockup-svg';

/** The SynapseDesk lockup in the current theme, 145 × 24 as on the web. */
export function Lockup() {
  const { colorScheme } = useColorScheme();
  return (
    <SvgXml
      xml={colorScheme === 'dark' ? LOCKUP_DARK : LOCKUP_LIGHT}
      width={145}
      height={24}
      accessibilityRole="image"
      accessibilityLabel="SynapseDesk"
    />
  );
}
