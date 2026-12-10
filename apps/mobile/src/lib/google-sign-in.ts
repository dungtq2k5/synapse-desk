import {
  GoogleSignin,
  isCancelledResponse,
  isErrorWithCode,
  statusCodes,
} from '@react-native-google-signin/google-signin';
import { getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  inMemoryPersistence,
  initializeAuth,
  signInWithCredential,
  signOut,
  type Auth,
} from 'firebase/auth';
import { FIREBASE } from './gateway';

/**
 * Firebase Auth for the project, held in memory only: it's used for one
 * exchange, and the gateway's session is the app's session. Made once; a
 * fast refresh that runs this module again finds it made.
 */
function firebaseAuth(): Auth {
  const existing = getApps()[0];
  if (existing) return getAuth(existing);
  const app = initializeApp({
    apiKey: FIREBASE.apiKey,
    authDomain: `${FIREBASE.projectId}.firebaseapp.com`,
    projectId: FIREBASE.projectId,
  });
  return initializeAuth(app, { persistence: inMemoryPersistence });
}

/**
 * Google's account picker, then the Firebase ID token `POST /auth/google`
 * takes, as the web's popup gives it: Google's ID token (for the project's
 * web client) signed in to Firebase, and Firebase's token read back. Both
 * sign-ins end at once, so the picker asks again next time. `null` when the
 * person closed the picker or a sign-in was already open.
 *
 * @throws Error from Google or Firebase for anything else, Play services
 *   missing included.
 * @example const idToken = await googleIdToken(); // null when cancelled
 */
export async function googleIdToken(): Promise<string | null> {
  GoogleSignin.configure({ webClientId: FIREBASE.webClientId });
  try {
    await GoogleSignin.hasPlayServices({
      showPlayServicesUpdateDialog: true,
    });
    const response = await GoogleSignin.signIn();
    if (isCancelledResponse(response)) return null;
    const googleToken = response.data.idToken;
    if (!googleToken) {
      throw new Error(
        'Google returned no ID token: check the web client id in google-services.json',
      );
    }
    const auth = firebaseAuth();
    const { user } = await signInWithCredential(
      auth,
      GoogleAuthProvider.credential(googleToken),
    );
    const idToken = await user.getIdToken();
    await Promise.all([signOut(auth), GoogleSignin.signOut()]);
    return idToken;
  } catch (error) {
    if (isErrorWithCode(error) && error.code === statusCodes.IN_PROGRESS) {
      return null;
    }
    throw error;
  }
}
