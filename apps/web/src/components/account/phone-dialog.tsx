'use client';

import { phoneNumberFrom } from '@synapsedesk/client-logic';
import {
  otpControllerRequestPhoneVerificationV1,
  otpControllerVerifyPhoneV1,
} from '@synapsedesk/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState, type SubmitEvent } from 'react';
import { toast } from 'sonner';
import { Field } from '@/components/auth/field';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { CodeEntry, SentTo } from './code-entry';
import { useCodeChallenge } from './use-code-challenge';

/**
 * Add or change the phone number: the number, then the texted code, in one
 * dialog. The current number stays until a new one is verified. A number the
 * first code couldn't be sent to comes back as typed, with why under it.
 */
export function PhoneDialog({
  open,
  onOpenChange,
  current,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The verified number now, when changing it. */
  current: string | null;
}) {
  const [number, setNumber] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [refused, setRefused] = useState<string | null>(null);

  const close = (next: boolean) => {
    if (!next) {
      setNumber(null);
      setTyped('');
      setRefused(null);
    }
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        {number ? (
          <CodeStep
            number={number}
            onChangeNumber={() => {
              setTyped('');
              setRefused(null);
              setNumber(null);
            }}
            onVerified={() => close(false)}
            onRefused={(reason) => {
              setRefused(reason);
              setNumber(null);
            }}
          />
        ) : (
          <NumberStep
            current={current}
            typed={typed}
            refused={refused}
            onSend={(next, value) => {
              setTyped(value);
              setNumber(next);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function NumberStep({
  current,
  typed,
  refused,
  onSend,
}: {
  current: string | null;
  /** What the field starts with: a number the server refused, as it was typed. */
  typed: string;
  /** Why the server refused it. */
  refused: string | null;
  onSend: (number: string, typed: string) => void;
}) {
  const [value, setValue] = useState(typed);
  const [error, setError] = useState(refused);

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const number = phoneNumberFrom(value);
    if (!number) {
      return setError('Enter the number with its country code, like +1.');
    }
    onSend(number, value);
  };

  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle>
          {current ? 'Change phone number' : 'Add a phone number'}
        </DialogTitle>
        <DialogDescription>
          {current
            ? 'Your current number stays until the new one is verified.'
            : 'We’ll text a code to confirm it.'}
        </DialogDescription>
      </DialogHeader>
      {current && (
        <p className="text-sm">
          <span className="text-muted-foreground">Current: </span>
          {current}
        </p>
      )}
      <Field
        id="phone-number"
        label={current ? 'New phone number' : 'Phone number'}
        description="Include the country code."
        error={error}
        announce={error !== null && error === refused}
      >
        {(aria) => (
          <Input
            id="phone-number"
            type="tel"
            autoComplete="tel"
            placeholder="+1 555 010 0199"
            autoFocus
            value={value}
            onChange={(event) => setValue(event.target.value)}
            {...aria}
          />
        )}
      </Field>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit">Send code</Button>
      </DialogFooter>
    </form>
  );
}

function CodeStep({
  number,
  onChangeNumber,
  onVerified,
  onRefused,
}: {
  number: string;
  onChangeNumber: () => void;
  onVerified: () => void;
  /** The first code couldn't be sent, and why. */
  onRefused: (reason: string) => void;
}) {
  const queryClient = useQueryClient();
  const request = useCallback(
    async () =>
      (await otpControllerRequestPhoneVerificationV1({ phoneNumber: number }))
        .data,
    [number],
  );
  const state = useCodeChallenge({
    status: null,
    request,
    verify: async (code) => (await otpControllerVerifyPhoneV1({ code })).data,
    onVerified: () => {
      void queryClient.invalidateQueries({ queryKey: ['/api/v1/users/me'] });
      toast.success('Phone number verified');
      onVerified();
    },
  });

  const { challenge, problem } = state;
  const refused =
    !challenge && problem?.kind === 'failed' ? problem.message : null;
  useEffect(() => {
    if (refused) onRefused(refused);
  }, [refused, onRefused]);

  return (
    <div className="flex flex-col gap-5">
      <DialogHeader>
        <DialogTitle>Enter the code</DialogTitle>
        <DialogDescription>
          {state.challenge ? (
            <SentTo challenge={state.challenge} digits={false} />
          ) : state.phase === 'ready' ? (
            number
          ) : (
            'Sending…'
          )}
        </DialogDescription>
      </DialogHeader>
      <CodeEntry
        state={state}
        after={
          <Button
            variant="link"
            className="h-auto self-start p-0"
            onClick={onChangeNumber}
          >
            Change number
          </Button>
        }
      />
    </div>
  );
}
