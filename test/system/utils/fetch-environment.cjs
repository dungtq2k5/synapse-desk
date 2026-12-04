const { TestEnvironment } = require('jest-environment-node');

/** Node's own key for the dispatcher its built-in `fetch` uses (undici). */
const DISPATCHER = Symbol.for('undici.globalDispatcher.1');

/**
 * Jest's Node environment, with Node's fetch dispatcher on the test's
 * `globalThis`.
 *
 * Node keeps that dispatcher on its own `globalThis`, and a test file runs in
 * a sandbox with a different one. `@google/genai` reads it from `globalThis`
 * to send without timeouts, so inside Jest it found nothing and every Gemini
 * call failed with "Undici globalDispatcher is not available". Outside Jest
 * (in the services) it's there. This runs in Node's realm: it makes Node
 * create the dispatcher, then hands the sandbox the same object.
 */
class FetchEnvironment extends TestEnvironment {
  async setup() {
    await super.setup();
    // Node builds its dispatcher lazily; creating a Headers builds it.
    if (!globalThis[DISPATCHER]) new Headers();
    this.global[DISPATCHER] = globalThis[DISPATCHER];
  }
}

module.exports = FetchEnvironment;
