/**
 * automatedBrowser.ts
 *
 * Decides whether this document is being driven by an automated browser, so
 * analytics.ts can decline to load GA4 for it. Zero local imports, for the
 * same reason as planPathRedaction.ts: it is unit-tested directly via
 * `node --test` (scripts/tests/test-automated-browser.js) without pulling in
 * analytics.ts's whole graph.
 *
 * Why this exists: headless crawlers execute our JavaScript, so GA4 counts
 * them as visitors. Three waves so far (2026-09/10 Chrome-on-Windows from
 * China and Singapore, 2026-11 an unidentified US agent, 2026-12 desktop
 * Chrome emulating a phone through a proxy pool) each reported as record
 * traffic until a reporting filter was added to scripts/ga-snapshot.js. Those
 * filters clean the stored numbers after the fact; this keeps the hit from
 * being sent at all, which is the only thing that also cleans the GA4 UI.
 *
 * It is deliberately conservative. A false positive silently drops a real
 * reader from every metric, so each signal is one a real browser does not
 * produce, and anything unknown or unreadable counts as human. It is NOT a
 * security control: a crawler that hides these signals is simply counted, and
 * the reporting filters remain the backstop.
 */

/** The slice of `navigator` this check reads. Structural, so tests pass plain objects. */
export interface BrowserSignals {
  webdriver?: boolean
  userAgent?: string
  platform?: string
}

/** navigator.platform values that only a desktop OS reports. */
const DESKTOP_PLATFORM = /^(Win|Mac|Linux x86_64|Linux i686)/

/**
 * True when the signals show an automated browser.
 *
 * 1. `navigator.webdriver` is true. The WebDriver spec requires it of any
 *    browser under automation (Selenium, Playwright, Puppeteer, headless
 *    Chrome by default). No ordinary browser sets it.
 * 2. The user agent claims a phone while `navigator.platform` reports a
 *    desktop OS. Overriding the UA string does not change `platform`, so this
 *    is the mark of device emulation: the 2026-12 crawler claimed Android and
 *    iPhone from desktop Chrome. Real Android reports `Linux armv8l` or
 *    `Linux aarch64`; a real iPhone reports `iPhone`. An iPad requesting the
 *    desktop site claims Macintosh in BOTH fields, so it is never caught.
 *    A developer using DevTools device mode IS caught, and should be.
 */
export function isAutomatedBrowser(signals: BrowserSignals | null | undefined): boolean {
  if (!signals) return false
  if (signals.webdriver === true) return true
  const ua = signals.userAgent ?? ''
  const platform = signals.platform ?? ''
  if (!ua || !platform) return false
  const claimsPhone = /Android|iPhone/.test(ua)
  return claimsPhone && DESKTOP_PLATFORM.test(platform)
}
