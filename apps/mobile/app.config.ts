import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

/** The Android application id, as registered in the Firebase project. */
const PACKAGE = 'com.synapsedesk.mobile';

/** Where each developer puts the Firebase Android config; gitignored. */
const GOOGLE_SERVICES = join(__dirname, 'google-services.json');

type GoogleServices = {
  project_info?: { project_id?: string };
  client?: {
    client_info?: { android_client_info?: { package_name?: string } };
    api_key?: { current_key?: string }[];
    oauth_client?: { client_id?: string; client_type?: number }[];
  }[];
};

/**
 * What Google sign-in needs from the Firebase project, read from
 * `google-services.json`: the project, its API key, and its web OAuth client
 * (type 3), whose audience Google's ID token carries. Fails the start or the
 * build, naming the file, when it is missing or lacks any of them.
 *
 * @example firebase() // { projectId: 'synapse-desk-9f270', apiKey: '…', webClientId: '….apps.googleusercontent.com' }
 */
function firebase(): {
  projectId: string;
  apiKey: string;
  webClientId: string;
} {
  if (!existsSync(GOOGLE_SERVICES)) {
    throw new Error(
      `${GOOGLE_SERVICES} is missing: download it from the Firebase console (Project settings, the Android app ${PACKAGE}) and put it there.`,
    );
  }
  const json = JSON.parse(
    readFileSync(GOOGLE_SERVICES, 'utf8'),
  ) as GoogleServices;
  // One entry per Android app in the project: this app's, by its package.
  const client = json.client?.find(
    (entry) => entry.client_info?.android_client_info?.package_name === PACKAGE,
  );
  const projectId = json.project_info?.project_id;
  const apiKey = client?.api_key?.[0]?.current_key;
  const webClientId = client?.oauth_client?.find(
    (oauth) => oauth.client_type === 3,
  )?.client_id;
  if (!projectId || !apiKey || !webClientId) {
    throw new Error(
      `${GOOGLE_SERVICES} lacks ${[!projectId && 'project_info.project_id', !client && `the Android app ${PACKAGE}`, !apiKey && 'an API key', !webClientId && 'a web OAuth client (client_type 3)'].filter(Boolean).join(', ')}: download it again after adding the Android app's SHA-1 in the Firebase console.`,
    );
  }
  return { projectId, apiKey, webClientId };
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
    package: PACKAGE,
    // FCM's registration token, for push, comes from this project.
    googleServicesFile: './google-services.json',
  },
  plugins: [
    'expo-router',
    'expo-web-browser',
    'expo-notifications',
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
    firebase: firebase(),
  },
};

export default config;
