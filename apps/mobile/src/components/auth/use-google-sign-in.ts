import { authControllerGoogleSignInV1 } from '@synapsedesk/api-client';
import { useState } from 'react';
import { googleIdToken } from '@/lib/google-sign-in';
import { deviceName } from '@/lib/session';
import { signInStep, type SignInStep } from '@synapsedesk/client-logic';

/**
 * "Continue with Google": Google's account picker, then `POST /auth/google`
 * with the Firebase ID token, answered with the same legs as a password
 * sign-in (signed in, a two-step code or setup, a choice of organization).
 * Closing the picker isn't a failure; anything else is, and says so until
 * the next try.
 */
export function useGoogleSignIn(onAnswer: (step: SignInStep) => void) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const start = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const idToken = await googleIdToken();
      if (idToken === null) {
        setBusy(false);
        return;
      }
      const answer = await authControllerGoogleSignInV1({
        idToken,
        deviceName: deviceName(),
      });
      if (!answer.data)
        throw new Error('The Google sign-in answer had no data');
      onAnswer(signInStep(answer.data));
    } catch (error) {
      console.warn('Google sign-in failed', error);
      setBusy(false);
      setFailed(true);
    }
  };

  return { busy, failed, start };
}
