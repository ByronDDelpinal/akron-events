/**
 * test-automated-browser.js - the client-side guard that keeps automated
 * browsers out of GA4 (src/lib/automatedBrowser.ts, used by analytics.ts).
 *
 * The cost of a false positive is a real reader silently missing from every
 * metric, so the cases that matter most are the ones that must stay human.
 *
 * Run:  node --test scripts/tests/test-automated-browser.js
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { isAutomatedBrowser } from '../../src/lib/automatedBrowser.ts'

const UA = {
  androidChrome: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1',
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  windowsChrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
}

describe('isAutomatedBrowser: automation is caught', () => {
  it('flags navigator.webdriver regardless of the rest', () => {
    assert.equal(isAutomatedBrowser({ webdriver: true, userAgent: UA.windowsChrome, platform: 'Win32' }), true)
    assert.equal(isAutomatedBrowser({ webdriver: true }), true)
  })

  it('flags a phone user agent on a desktop platform (the 2026-12 crawler)', () => {
    for (const platform of ['Win32', 'MacIntel', 'Linux x86_64']) {
      assert.equal(isAutomatedBrowser({ userAgent: UA.androidChrome, platform }), true, `Android UA on ${platform}`)
      assert.equal(isAutomatedBrowser({ userAgent: UA.iphoneChrome, platform }), true, `iPhone UA on ${platform}`)
    }
  })
})

describe('isAutomatedBrowser: real readers are never caught', () => {
  it('passes real phones', () => {
    assert.equal(isAutomatedBrowser({ webdriver: false, userAgent: UA.androidChrome, platform: 'Linux armv8l' }), false)
    assert.equal(isAutomatedBrowser({ webdriver: false, userAgent: UA.androidChrome, platform: 'Linux aarch64' }), false)
    assert.equal(isAutomatedBrowser({ webdriver: false, userAgent: UA.iphoneSafari, platform: 'iPhone' }), false)
    assert.equal(isAutomatedBrowser({ webdriver: false, userAgent: UA.iphoneChrome, platform: 'iPhone' }), false)
  })

  it('passes real desktops', () => {
    assert.equal(isAutomatedBrowser({ webdriver: false, userAgent: UA.windowsChrome, platform: 'Win32' }), false)
    assert.equal(isAutomatedBrowser({ webdriver: false, userAgent: UA.macSafari, platform: 'MacIntel' }), false)
  })

  it('passes an iPad requesting the desktop site (Macintosh in both fields)', () => {
    assert.equal(isAutomatedBrowser({ webdriver: false, userAgent: UA.macSafari, platform: 'MacIntel' }), false)
  })

  it('treats missing or unreadable signals as human', () => {
    assert.equal(isAutomatedBrowser(null), false)
    assert.equal(isAutomatedBrowser(undefined), false)
    assert.equal(isAutomatedBrowser({}), false)
    assert.equal(isAutomatedBrowser({ userAgent: UA.androidChrome }), false)
    assert.equal(isAutomatedBrowser({ userAgent: UA.androidChrome, platform: '' }), false)
    assert.equal(isAutomatedBrowser({ platform: 'Win32' }), false)
  })

  it('only an explicit true counts for webdriver', () => {
    assert.equal(isAutomatedBrowser({ webdriver: undefined, userAgent: UA.windowsChrome, platform: 'Win32' }), false)
  })
})
