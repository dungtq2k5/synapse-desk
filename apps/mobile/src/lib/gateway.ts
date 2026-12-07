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
