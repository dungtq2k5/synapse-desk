import { questionAlert, type QuestionFailure } from '@synapsedesk/client-logic';
import { router } from 'expo-router';
import { CircleAlertIcon, InfoIcon } from 'lucide-react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Text } from '@/components/ui/text';

/**
 * Why a question or a new ticket wasn't sent, over its form. One that may
 * still arrive links to My requests, where it will appear.
 *
 * @example {failure && <QuestionAlertView form="question" failure={failure} />}
 */
export function QuestionAlertView({
  form,
  failure,
}: {
  form: 'question' | 'ticket';
  failure: QuestionFailure;
}) {
  const { title, text, afterLink } = questionAlert(form, failure);
  const pending = failure.kind === 'pending';
  return (
    <Alert
      variant={pending ? 'info' : 'destructive'}
      icon={pending ? InfoIcon : CircleAlertIcon}
    >
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        {text}
        {pending && (
          <Text
            role="link"
            className="text-primary underline"
            onPress={() => router.navigate('/requests')}
          >
            My requests
          </Text>
        )}
        {afterLink}
      </AlertDescription>
    </Alert>
  );
}
