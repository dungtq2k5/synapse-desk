import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page } from '@playwright/test';
import { keepNormalized, stopNormalizing } from './normalize';
import { titleFaults } from './title-watch';

/** The two widths every state is drawn at: a laptop, and a phone. */
const WIDTHS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'phone', width: 390, height: 844 },
] as const;
/** A ticket's details beside its thread, at their narrowest; only when asked for. */
const LAPTOP = { name: 'laptop', width: 1024, height: 768 } as const;
const SCHEMES = ['light', 'dark'] as const;

/**
 * What changes from run to run and is masked in every baseline: times (the
 * data is written as the run starts), ticket numbers (one sequence for the
 * whole system, so every run's tickets get new ones) and the screen tenants'
 * email addresses (a domain per run). A row adds its own.
 */
function variable(page: Page): Locator[] {
  return [
    page.locator('time'),
    page.getByText(/^#\d+$/),
    page.getByText(/@[\w.-]+\.example\.test$/),
    // The bell's count: the tenant's own notifications land as the services
    // get to them. The bell's rows assert it by the bell's name.
    page.locator('[data-notification-count]'),
  ];
}

/**
 * Checks a state the row has driven the page into, then draws it: axe in light
 * and dark, failing once with both schemes' findings, then a baseline at each
 * width in each scheme. The page is resized
 * and re-themed in place, so every variant is the same state.
 *
 * Axe fails on a `serious` or `critical` violation, color contrast included.
 * `disabled` names the rules a row turns off, each with its reason beside the
 * call; nothing is disabled globally.
 *
 * @example await look(page, 'sign-in');
 */
export async function look(
  page: Page,
  name: string,
  options: {
    mask?: Locator[];
    disabled?: string[];
    target?: Locator;
    /** A state that exists at one width only, such as the phone's menu sheet. */
    widths?: ('desktop' | 'laptop' | 'phone')[];
    /**
     * The viewport rather than the whole page: for a toast, which is fixed to
     * the viewport and moves when a full-page capture resizes it.
     */
    viewportOnly?: boolean;
    /**
     * The row paused the page's clock to hold a state on a timer (a "Copied"
     * that reverts): axe gets the clock moved on only as far as it needs.
     */
    heldClock?: boolean;
    /**
     * What must show before each capture, for a state a change of width
     * leaves and comes back to: a panel mounted again fetches again.
     */
    shows?: Locator;
    /** The hover is what the row draws: the pointer stays for the captures. */
    hovered?: boolean;
  } = {},
): Promise<void> {
  const initial = page.viewportSize();
  // A toast on screen is held for the checks and captures, as long as they
  // take: its timer would otherwise close it partway on a slow run.
  const held = await holdToasts(page);
  try {
    await settledBell(page);
    // The page never went without its title, or held two, since it loaded.
    expect(await titleFaults(page), `${name}: the document's <title>`).toEqual(
      [],
    );
    // Axe in both schemes before anything fails, then one assertion with
    // every finding: a failure in one scheme can't hide the other's.
    const found: (Finding & { scheme: (typeof SCHEMES)[number] })[] = [];
    for (const scheme of SCHEMES) {
      await page.emulateMedia({ colorScheme: scheme });
      const inScheme = await findings(
        page,
        options.disabled ?? [],
        options.heldClock,
      );
      found.push(...inScheme.map((finding) => ({ scheme, ...finding })));
    }
    expect(found, `${name}: axe, light and dark`).toEqual([]);
    // After axe, which so reads the hover of the control the row clicked last;
    // before the captures, where that hover would depend on what each width and
    // reflow puts under the pointer.
    if (!options.hovered) await page.mouse.move(0, 0);
    for (const scheme of SCHEMES) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const { name: width, ...size } of options.widths
        ? [...WIDTHS, LAPTOP].filter(({ name: each }) =>
            options.widths?.includes(each),
          )
        : WIDTHS) {
        await page.setViewportSize(size);
        // Nothing reaches past the viewport, or out of the dialog or card that
        // holds it, at any width. Checked once per width: a scheme changes
        // colors, not boxes.
        if (scheme === SCHEMES[0]) {
          // After the resize, not during it: a dialog re-centers with a
          // transition, and a box measured mid-way isn't where it lands.
          await page.evaluate(settled);
          expect(
            await page.evaluate(overflowing),
            `${name} at ${width}: what overflows`,
          ).toEqual([]);
        }
        // Held here, not by the baselines: their tolerance takes the page's dark
        // gray and the popover's for one color.
        expect(
          await page.evaluate(offSurface),
          `${name} at ${width}, ${scheme}: what isn't the popover color`,
        ).toEqual([]);
        await page.evaluate(keepNormalized);
        // From the top: a full-page capture draws the fixed sidebar wherever the
        // scroll left it, and focus (an escalation notice) scrolls by timing.
        await page.evaluate(() => window.scrollTo(0, 0));
        const mask = [...variable(page), ...(options.mask ?? [])];
        const file = `${name}-${width}-${scheme}.png`;
        if (options.shows) await expect(options.shows).toBeVisible();
        if (options.target) {
          await expect(options.target).toHaveScreenshot(file, { mask });
        } else {
          await expect(page).toHaveScreenshot(file, {
            mask,
            fullPage: !options.viewportOnly,
          });
        }
      }
    }
    await page.evaluate(stopNormalizing);
    await page.emulateMedia({ colorScheme: 'light' });
    if (initial) await page.setViewportSize(initial);
  } finally {
    if (held) await releaseToasts(page);
  }
}

/**
 * Waits for every animation and transition that ends to finish (a spinner's
 * never does, so it isn't waited for). Runs in the page.
 */
async function settled(): Promise<void> {
  await Promise.all(
    document
      .getAnimations()
      .filter(
        (animation) =>
          animation.effect?.getComputedTiming().endTime !== Infinity,
      )
      .map((animation) => animation.finished.catch(() => undefined)),
  );
}

/**
 * What overflows, each named by its element and text: the page wider than the
 * viewport (it scrolls sideways), and any text that ends outside the dialog,
 * alert dialog or card that holds it. A long name, email or URL that can't
 * wrap is the usual cause.
 *
 * Measured on the rendered TEXT, not on element boxes: an empty helper box (an
 * OTP input's) may reach past its container on purpose, and text can spill
 * out of a box that itself fits. Text inside a box that scrolls or clips
 * sideways (a table's scroll container, a truncated line, screen-reader-only
 * text) is that box's business and is skipped. Runs in the page.
 */
function overflowing(): string[] {
  const named = (element: Element) =>
    `${element.tagName.toLowerCase()}${[...element.classList]
      .slice(0, 4)
      .map((name) => `.${name}`)
      .join('')} "${(element.textContent ?? '').trim().slice(0, 50)}"`;
  const clipped = (from: Element | null, box: Element) => {
    for (let up = from; up && up !== box; up = up.parentElement) {
      if (getComputedStyle(up).overflowX !== 'visible') return true;
    }
    return false;
  };
  /** The first text under `box` whose rendered extent passes `left`..`right`. */
  const spilling = (box: Element, left: number, right: number) => {
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      range.selectNodeContents(node);
      const extent = range.getBoundingClientRect();
      if (extent.width === 0) continue;
      if (extent.right <= right + 1 && extent.left >= left - 1) continue;
      if (clipped(node.parentElement, box)) continue;
      return node.parentElement;
    }
    return null;
  };
  const found: string[] = [];

  const viewport = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > viewport) {
    const widest = spilling(document.body, 0, viewport);
    found.push(
      `the page is ${document.documentElement.scrollWidth}px wide in ${viewport}px: ${widest ? named(widest) : 'no text past the edge'}`,
    );
  }

  for (const box of document.querySelectorAll(
    '[role="dialog"], [role="alertdialog"], [data-slot="card"]',
  )) {
    const edge = box.getBoundingClientRect();
    if (edge.width === 0) continue;
    const out = spilling(box, edge.left, edge.right);
    if (out) found.push(`out of ${named(box).slice(0, 60)}…: ${named(out)}`);
  }
  return found;
}

/**
 * What should have the `popover` color and doesn't, each by its slot and the
 * color it has: the open dialogs and sheets (the phone's menu is its own
 * `sidebar`, with a slot of its own), and the round behind a notification's type
 * icon. Runs in the page.
 */
function offSurface(): string[] {
  const probe = document.createElement('div');
  probe.style.background = 'var(--popover)';
  document.body.append(probe);
  const popover = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return [
    ...document.querySelectorAll<HTMLElement>(
      '[data-slot="dialog-content"], [data-slot="alert-dialog-content"], [data-slot="sheet-content"], [data-slot="type-icon"]',
    ),
  ]
    .map((surface) => ({
      slot: surface.dataset.slot,
      color: getComputedStyle(surface).backgroundColor,
    }))
    .filter(({ color }) => color !== popover)
    .map(({ slot, color }) => `${slot}: ${color}, not ${popover}`);
}

/**
 * Holds every toast on screen: the page reads as hidden, and sonner pauses a
 * toast's timer then. Nothing drawn changes. The event goes to the document
 * only, so a query that refetches on focus (it listens on the window) isn't
 * woken by it.
 *
 * @returns whether there was a toast to hold
 */
async function holdToasts(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    if (!document.querySelector('[data-sonner-toast]')) return false;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => true,
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    return true;
  });
}

/** The page visible again: the toasts' timers carry on from where they were. */
async function releaseToasts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const own = document as unknown as Record<string, unknown>;
    delete own.hidden;
    delete own.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

/**
 * The bell as the server counts it, before anything is drawn: it fetches the
 * count on its own schedule, so a capture could land before or after its
 * badge appears. Asked through the page, so a row's own answers count; a page
 * with no bell, or signed out, has nothing to wait for.
 */
async function settledBell(page: Page): Promise<void> {
  const bell = page
    .getByRole('button', {
      name: /^Notifications(, \d+ unread)?$/,
      includeHidden: true,
    })
    .first();
  if ((await bell.count()) === 0) return;
  // Asked again each time: the page marks a ticket's notices read just after
  // it opens, so an early answer can be one the bell has already moved past.
  await expect
    .poll(async () => {
      const count = await page.evaluate(async () => {
        const answer = await fetch('/api/v1/notifications/unread-count');
        if (!answer.ok) return null;
        const body = (await answer.json()) as { data?: { count?: number } };
        return body.data?.count ?? null;
      });
      if (count === null) return 'settled';
      // Its label, not its accessible name: an open dialog hides the bell,
      // and a hidden element's name is empty.
      const label = await bell.getAttribute('aria-label');
      const expected =
        count > 0 ? `Notifications, ${count} unread` : 'Notifications';
      return label === expected ? 'settled' : `${label} ≠ ${expected}`;
    })
    .toBe('settled');
}

/**
 * A Radix menu, dialog or listbox still playing its exit: it keeps the rest of
 * the page `aria-hidden` until it unmounts, so axe run now reports the page's
 * own controls as hidden and focusable.
 */
const CLOSING_LAYER =
  ':is([role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"])[data-state="closed"]';

/** An axe violation, as a failure lists it. */
type Finding = { id: string; help: string; targets: string[] };

/**
 * The `serious` and `critical` axe violations on the page as it is now, once
 * any layer that is closing has gone.
 */
async function findings(
  page: Page,
  disabled: string[],
  heldClock = false,
): Promise<Finding[]> {
  await expect(page.locator(CLOSING_LAYER)).toHaveCount(0);
  const run = new AxeBuilder({ page }).disableRules(disabled).analyze();
  // Axe waits on the page's timers, so a paused clock would hang it: move it
  // on a millisecond at a time until axe is done (about 15 ms a pass). The
  // clock is the context's, so a tick can land as axe closes its own helper
  // page and fail; `run` still says how axe went.
  let done = false;
  const settle = () => {
    done = true;
  };
  void run.then(settle, settle);
  while (heldClock && !done) {
    await page.clock.runFor(1).catch(() => undefined);
  }
  const { violations } = await run;
  return violations
    .filter(({ impact }) => impact === 'serious' || impact === 'critical')
    .map(({ id, help, nodes }) => ({
      id,
      help,
      targets: nodes.map((node) => node.target.join(' ')),
    }));
}

/**
 * Tab from where focus is now, asserting each stop by its accessible name in
 * order: a screen's focus order, as its accessibility notes give it.
 */
export async function tabsThrough(page: Page, stops: RegExp[]): Promise<void> {
  for (const stop of stops) {
    await page.keyboard.press('Tab');
    await expect(page.locator(':focus')).toHaveAccessibleName(stop);
  }
}
