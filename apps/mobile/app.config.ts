import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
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

/**
 * A theme color as hex, for native config that can't read the app's CSS:
 * `--{name}` in `src/theme/tokens.css`, the light block or the dark one.
 * Fails the start or the build, naming the token, when it isn't there.
 *
 * @example themeColor('background', 'dark') // '#21282b'
 */
function themeColor(name: string, scheme: 'light' | 'dark'): string {
  const css = readFileSync(join(__dirname, 'src/theme/tokens.css'), 'utf8');
  const [light, dark] = css.split('@media (prefers-color-scheme: dark)');
  const match = new RegExp(`--${name}: (\\d+) (\\d+) (\\d+);`).exec(
    (scheme === 'light' ? light : dark) ?? '',
  );
  if (!match) {
    throw new Error(`src/theme/tokens.css has no ${scheme} --${name}`);
  }
  return `#${match
    .slice(1)
    .map((channel) => Number(channel).toString(16).padStart(2, '0'))
    .join('')}`;
}

/**
 * A brand primitive from `@synapsedesk/design-tokens`, for the icon, the
 * splash and the notification, which are fixed brand colors, not themed.
 *
 * @example primitive('teal', '700') // '#006e75'
 */
function primitive(hue: string, step: string): string {
  const file = join(
    dirname(
      createRequire(__filename).resolve(
        '@synapsedesk/design-tokens/package.json',
      ),
    ),
    'primitives.json',
  );
  const value = (
    JSON.parse(readFileSync(file, 'utf8')) as {
      color?: Record<string, Record<string, { $value?: unknown }>>;
    }
  ).color?.[hue]?.[step]?.$value;
  if (typeof value !== 'string') {
    throw new Error(`${file} has no color.${hue}.${step}`);
  }
  return value;
}

/** The brand's teal: the icon's background, the splash's circle, the notification's accent. */
const BRAND = primitive('teal', '700');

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
  version: '2.0.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  // The legacy icon; Android 8+ draws the adaptive one. The glyph is Figma's
  // `App glyph` (443:109), white.
  icon: './assets/icon.png',
  android: {
    package: PACKAGE,
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon-foreground.png',
      // Android 13's themed icon tints the same glyph.
      monochromeImage: './assets/adaptive-icon-foreground.png',
      backgroundColor: BRAND,
    },
    // FCM's registration token, for push, comes from this project.
    googleServicesFile: './google-services.json',
  },
  plugins: [
    'expo-router',
    'expo-web-browser',
    // Photos and the camera take still images only. Its `microphonePermission:
    // false` would block RECORD_AUDIO for the whole app, dictation's included.
    'expo-image-picker',
    // Dictation: RECORD_AUDIO, asked for with Android's own prompt. Recording
    // stops when the app leaves the front, and nothing is played, so neither
    // background service (nor its foreground-service permissions) is added.
    [
      'expo-audio',
      { enableBackgroundRecording: false, enableBackgroundPlayback: false },
    ],
    [
      'expo-notifications',
      // The notification's small icon (white on transparent) and its accent.
      { icon: './assets/notification-icon.png', color: BRAND },
    ],
    [
      'expo-splash-screen',
      // Android 12's splash: the glyph in a teal circle, on the theme's
      // background, which follows the phone's light or dark setting.
      {
        image: './assets/splash-icon.png',
        imageWidth: 160,
        backgroundColor: themeColor('background', 'light'),
        dark: { backgroundColor: themeColor('background', 'dark') },
      },
    ],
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
