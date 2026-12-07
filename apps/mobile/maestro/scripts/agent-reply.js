// The support team replies to the requester's newest ticket, through the
// runner's hook (test/e2e-mobile/run.ts); its text goes in output.reply.
const response = http.post(`${HOOK_URL}/agent-reply`, { body: '' });
if (!response.ok) {
  throw new Error(`agent-reply answered ${response.status}: ${response.body}`);
}
output.reply = json(response.body).content;
