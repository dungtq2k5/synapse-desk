import Constants from 'expo-constants';
import { useState } from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  runCookieJarSpike,
  socketHandshake,
  type LegResult,
} from '@/spike/cookie-jar';

const GATEWAY = (Constants.expoConfig?.extra as { gatewayUrl: string })
  .gatewayUrl;

/**
 * The cookie-jar spike against the configured gateway: an account's email and
 * password in, each leg's outcome out (`testID` `leg-1`…`leg-4`, and
 * `spike-done` once it stops).
 */
export default function SpikeScreen() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<LegResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setRunning(true);
    setResults(null);
    setError(null);
    try {
      setResults(
        await runCookieJarSpike(GATEWAY, email, password, {
          fetch,
          handshake: socketHandshake,
        }),
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRunning(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-background">
      <ScrollView contentContainerClassName="gap-4 p-4">
        <Text className="font-sans text-2xl font-semibold text-foreground">
          Cookie-jar spike
        </Text>
        <Text className="font-mono text-sm text-muted-foreground">
          {GATEWAY}
        </Text>
        <TextInput
          testID="email"
          className="rounded-md border border-input px-3 py-2 font-sans text-base text-foreground"
          placeholder="Email"
          autoCapitalize="none"
          keyboardType="email-address"
          value={email}
          onChangeText={setEmail}
        />
        <TextInput
          testID="password"
          className="rounded-md border border-input px-3 py-2 font-sans text-base text-foreground"
          placeholder="Password"
          secureTextEntry
          value={password}
          onChangeText={setPassword}
        />
        <Pressable
          testID="run"
          accessibilityRole="button"
          disabled={running}
          onPress={() => void run()}
          className="items-center rounded-md bg-primary px-4 py-3 disabled:opacity-50"
        >
          <Text className="font-sans text-base font-medium text-primary-foreground">
            {running ? 'Running…' : 'Run the four legs'}
          </Text>
        </Pressable>
        {results?.map((result, index) => (
          <View
            key={result.leg}
            testID={`leg-${index + 1}`}
            className={`gap-1 rounded-lg border p-3 ${result.ok ? 'border-success-border bg-success-subtle' : 'border-destructive-border bg-destructive-subtle'}`}
          >
            <Text
              className={`font-sans text-base font-semibold ${result.ok ? 'text-success-subtle-foreground' : 'text-destructive-subtle-foreground'}`}
            >
              {result.ok ? 'PASS' : 'FAIL'} {result.leg}
            </Text>
            <Text className="font-mono text-xs text-foreground">
              {result.detail}
            </Text>
          </View>
        ))}
        {error && (
          <Text className="font-mono text-sm text-destructive">{error}</Text>
        )}
        {results && (
          <Text
            testID="spike-done"
            className="font-sans text-sm text-muted-foreground"
          >
            Done.
          </Text>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
