import type { ExpoConfig } from 'expo/config';

/**
 * An origin the app talks to, from the environment variable `name` when set,
 * else `fallback`. Read when Metro starts (or a build runs) and handed to the
 * app in `extra`. Fails the start on anything but a bare http(s) origin.
 *
 * @example origin('GATEWAY_URL', 'http://localhost:3000') // 'http://localhost:3000'
 */
function origin(name: string, fallback: string): string {
  // Typed here because `expo-modules-core` widens every `process.env` key to `any`.
  const env: Record<string, string | undefined> = process.env;
  const value = env[name] ?? fallback;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL: ${JSON.stringify(value)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must be http or https: ${JSON.stringify(value)}`);
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(
      `${name} is an origin, with no path or query: ${JSON.stringify(value)}`,
    );
  }
  return url.origin;
}

/** Inter and JetBrains Mono, as on the web, embedded as Android font families with their weights. */
const font = (
  family: string,
  file: string,
  weights: Record<number, string>,
) => ({
  fontFamily: family,
  fontDefinitions: Object.entries(weights).map(([weight, face]) => ({
    path: require.resolve(
      `@expo-google-fonts/${file}/${face}/${family}_${face}.ttf`,
    ),
    weight: Number(weight),
  })),
});

const config: ExpoConfig = {
  name: 'SynapseDesk',
  slug: 'synapsedesk',
  scheme: 'synapsedesk',
  version: '1.0.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  android: {
    package: 'com.synapsedesk.mobile',
  },
  plugins: [
    'expo-router',
    'expo-web-browser',
    [
      'expo-font',
      {
        android: {
          fonts: [
            font('Inter', 'inter', {
              400: '400Regular',
              500: '500Medium',
              600: '600SemiBold',
              700: '700Bold',
            }),
            font('JetBrainsMono', 'jetbrains-mono', {
              400: '400Regular',
              500: '500Medium',
            }),
          ],
        },
      },
    ],
  ],
  extra: {
    // The development gateway and web, through `adb reverse` on each port.
    gatewayUrl: origin('GATEWAY_URL', 'http://localhost:3000'),
    webUrl: origin('WEB_URL', 'http://localhost:5173'),
  },
};

export default config;
