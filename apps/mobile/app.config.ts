import type { ExpoConfig } from 'expo/config';

/**
 * The gateway the app talks to: `GATEWAY_URL` when set, else the development
 * gateway through `adb reverse tcp:3000 tcp:3000`. Read when Metro starts (or
 * a build runs) and handed to the app as `extra.gatewayUrl`.
 *
 * @example GATEWAY_URL=https://synapsedeskapp.com npm start
 */
function gatewayUrl(): string {
  // Typed here because `expo-modules-core` widens every `process.env` key to `any`.
  const env: Record<string, string | undefined> = process.env;
  const value = env.GATEWAY_URL ?? 'http://localhost:3000';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`GATEWAY_URL is not a URL: ${JSON.stringify(value)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(
      `GATEWAY_URL must be http or https: ${JSON.stringify(value)}`,
    );
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(
      `GATEWAY_URL is an origin, with no path or query: ${JSON.stringify(value)}`,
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
  extra: { gatewayUrl: gatewayUrl() },
};

export default config;
