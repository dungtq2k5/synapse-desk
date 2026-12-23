import { parseEnv } from 'node:util';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { generateSync } from 'otplib';
import Redis from 'ioredis';

export {
  DEMO_PASSWORD,
  manifest,
  seededActors,
} from '../../system/utils/seeded-actor';
import { REPO_ROOT } from '../../system/utils/services';

/**
 * Clears the gateway's rate-limit counters. Sign-in allows 5 attempts per
 * address and account per 15 minutes, and every row signs in through the same
 * address; the run already starts from a flushed Redis, so this changes
 * nothing a row asserts.
 *
 * Both gateways' counters: `throttle:*`, and the `{…}:hits` / `{…}:blocked`
 * pairs a NestJS throttler's Redis storage writes. Nothing else in the dev
 * Redis has either shape.
 */
export async function clearThrottles(): Promise<void> {
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  try {
    const keys = (
      await Promise.all(THROTTLE_KEYS.map((pattern) => redis.keys(pattern)))
    ).flat();
    if (keys.length > 0) await redis.del(...keys);
  } finally {
    redis.disconnect();
  }
}

/** The rate-limit counters' key shapes, as `KEYS` patterns. */
const THROTTLE_KEYS = ['throttle:*', '{*}:hits', '{*}:blocked'];

/**
 * Waits until the page's layout stops moving: the document's scroll size and
 * `main`'s box hold for 500 ms, or 5 s pass. After a resize or a text-size
 * change, measuring at once catches the layout mid-way.
 *
 * @example
 * await page.setViewportSize({ width: 1280, height: 800 });
 * await settled(page);
 * expect(await sideways(page)).toEqual([]);
 */
export async function settled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const signature = () => {
      const root = document.documentElement;
      const main = document.querySelector('main')?.getBoundingClientRect();
      return [
        root.scrollWidth,
        root.scrollHeight,
        main?.x,
        main?.y,
        main?.width,
        main?.height,
      ].join();
    };
    const start = performance.now();
    let last = signature();
    let since = start;
    while (performance.now() - start < 5000) {
      await new Promise((frame) => requestAnimationFrame(frame));
      const now = signature();
      if (now !== last) {
        last = now;
        since = performance.now();
      } else if (performance.now() - since >= 500) {
        return;
      }
    }
  });
}

/** The current code an authenticator app would show for this secret. */
export function totp(secret: string): string {
  return generateSync({ secret: secret.replaceAll(' ', '') });
}

/** Signs in through the sign-in page, as a person would. */
export async function signIn(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/**
 * The gateway's REST API, for what a row needs to exist before the browser
 * looks: the same calls a client makes, through the same origin.
 */
export async function api<T>(
  request: APIRequestContext,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  data?: unknown,
): Promise<T> {
  const response = await request.fetch(`/api/v1${path}`, { method, data });
  expect(response.ok(), `${method} ${path}: ${await response.text()}`).toBe(
    true,
  );
  return ((await response.json()) as { data: T }).data;
}

/** A service's database, as its own `.env` names it. */
export function databaseUrl(service: string): string {
  const env = readFileSync(join(REPO_ROOT, `services/${service}/.env`), 'utf8');
  const url = parseEnv(env).DATABASE_URL;
  if (!url) throw new Error(`No DATABASE_URL in ${service}/.env`);
  return url;
}
