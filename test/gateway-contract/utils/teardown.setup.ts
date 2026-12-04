import { stopEverything } from './started';

// Registered before any spec's hooks, at the root, so it runs once the file's
// own `afterAll`s have, thrown or not (see `started.ts`).
afterAll(stopEverything);
