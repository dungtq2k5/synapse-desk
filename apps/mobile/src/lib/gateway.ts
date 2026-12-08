import Constants from 'expo-constants';

/**
 * One of the origins `app.config.ts` puts in `extra`, which checks them when
 * Metro starts or a build runs.
 *
 * @throws Error when the app was built without it.
 */
function readOrigin(key: 'gatewayUrl' | 'webUrl'): string {
  // `extra` is typed as `any` by Expo: read as unknown and checked.
  const url: unknown = Constants.expoConfig?.extra?.[key];
  if (typeof url !== 'string' || url === '') {
    throw new Error(`extra.${key} is missing from the app config`);
  }
  return url;
}

/** The gateway: every REST call and the socket. @example `${GATEWAY_URL}/ws` // 'http://localhost:3000/ws' */
export const GATEWAY_URL = readOrigin('gatewayUrl');

/** The web app, for the pages the app opens in the browser. @example `${WEB_URL}/sign-up` // 'http://localhost:5173/sign-up' */
export const WEB_URL = readOrigin('webUrl');

/** What Google sign-in needs from the Firebase project. */
export type FirebaseConfig = {
  projectId: string;
  apiKey: string;
  /** The project's web OAuth client: the audience of Google's ID token. */
  webClientId: string;
};

/**
 * The Firebase project, from `extra.firebase`, which `app.config.ts` reads
 * from `google-services.json`.
 *
 * @throws Error when the app was built without it.
 */
function readFirebase(): FirebaseConfig {
  // `extra` is typed as `any` by Expo: read as unknown and checked.
  const value: unknown = Constants.expoConfig?.extra?.firebase;
  const config = (value ?? {}) as Partial<
    Record<keyof FirebaseConfig, unknown>
  >;
  const { projectId, apiKey, webClientId } = config;
  if (
    typeof projectId !== 'string' ||
    typeof apiKey !== 'string' ||
    typeof webClientId !== 'string'
  ) {
    throw new Error('extra.firebase is missing from the app config');
  }
  return { projectId, apiKey, webClientId };
}

/** @example FIREBASE.projectId // 'synapse-desk-9f270' */
export const FIREBASE = readFirebase();
