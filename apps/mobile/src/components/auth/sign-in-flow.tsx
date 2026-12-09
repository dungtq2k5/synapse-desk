import type { TenantOptionResponseDto } from '@synapsedesk/api-client';
import { useState } from 'react';
import { useAuth } from '@/lib/auth';
import type { SignInStep } from '@synapsedesk/client-logic';
import { ChooseOrganization } from './choose-organization';
import { CredentialsForm } from './credentials-form';
import { TwoStepCode } from './two-step-code';
import { TwoStepSetup } from './two-step-setup';

type Step =
  | { kind: 'credentials' }
  | { kind: 'code'; justEnrolled: boolean; canRememberDevice: boolean }
  | { kind: 'setup'; superAdmin: boolean }
  | { kind: 'tenant'; tenants: TenantOptionResponseDto[] };

/**
 * Sign-in and every leg the gateway may ask for next, as on the web: email and
 * password, then (as answered) a choice of organization, a two-step code, or
 * two-step setup. Signed in, it loads who signed in, which shows the app.
 */
export function SignInFlow() {
  const auth = useAuth();
  const notice = auth.state.status === 'signed-out' ? auth.state.notice : null;
  const [step, setStep] = useState<Step>({ kind: 'credentials' });
  const [email, setEmail] = useState('');

  const finish = (warning: string | null = null) => void auth.signedIn(warning);
  const advance = (answer: SignInStep) => {
    if (answer.kind === 'signed-in') finish();
    else if (answer.kind === 'code')
      setStep({ ...answer, justEnrolled: false });
    else setStep(answer);
  };
  const back = () => setStep({ kind: 'credentials' });

  switch (step.kind) {
    case 'credentials':
      return (
        <CredentialsForm
          notice={notice}
          email={email}
          onEmail={setEmail}
          onAnswer={advance}
        />
      );
    case 'tenant':
      return (
        <ChooseOrganization
          email={email}
          tenants={step.tenants}
          onAnswer={advance}
          onBack={back}
        />
      );
    case 'code':
      return (
        <TwoStepCode
          justEnrolled={step.justEnrolled}
          canRememberDevice={step.canRememberDevice}
          onSignedIn={finish}
          onBack={back}
        />
      );
    case 'setup':
      return (
        <TwoStepSetup
          superAdmin={step.superAdmin}
          onEnrolled={(signedIn) =>
            signedIn
              ? finish()
              : setStep({
                  kind: 'code',
                  justEnrolled: true,
                  canRememberDevice: !step.superAdmin,
                })
          }
          onBack={back}
        />
      );
  }
}
