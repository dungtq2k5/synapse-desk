import Constants from 'expo-constants';

/**
 * The gateway's origin, from `app.config.ts`'s `extra.gatewayUrl`, which
 * checks it when Metro starts or a build runs.
 *
 * @throws Error when the app was built without it.
 */
function readGatewayUrl(): string {
  const extra = Constants.expoConfig?.extra as
    { gatewayUrl?: unknown } | undefined;
  const url = extra?.gatewayUrl;
  if (typeof url !== 'string' || url === '') {
    throw new Error('extra.gatewayUrl is missing from the app config');
  }
  return url;
}

/** @example `${GATEWAY_URL}/ws` // 'http://localhost:3000/ws' */
export const GATEWAY_URL = readGatewayUrl();
