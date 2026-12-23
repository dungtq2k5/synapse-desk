// Someone speaks into the emulator's microphone, through the runner's hook
// (test/e2e-mobile/run.ts), which answers once the sentence is said.
const response = http.post(`${HOOK_URL}/speak`, { body: '' });
if (!response.ok) {
  throw new Error(`speak answered ${response.status}: ${response.body}`);
}
