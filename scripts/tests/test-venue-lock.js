/**
 * Admin venue lock: the EventEditPage save path stamps manual_overrides.venues
 * through these helpers whenever the linked venue set changes, and
 * setEventVenue (scripts/lib/normalize.js) skips replacing venue links on any
 * event whose manual_overrides has that key. If the key goes missing, an
 * admin venue fix is deleted by the next SMP / Eventbrite scrape.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { venueLinksChanged, withVenueLock } from '../../src/lib/admin/useOverrides.ts'

describe('venueLinksChanged', () => {
  it('is false for the same set, regardless of order or duplicates', () => {
    assert.equal(venueLinksChanged([], []), false)
    assert.equal(venueLinksChanged(['a', 'b'], ['b', 'a']), false)
    assert.equal(venueLinksChanged(['a'], ['a', 'a']), false)
  })

  it('is true when a venue is added, removed or swapped', () => {
    assert.equal(venueLinksChanged([], ['a']), true)
    assert.equal(venueLinksChanged(['a', 'b'], ['a']), true)
    assert.equal(venueLinksChanged(['a'], ['b']), true)
  })
})

describe('withVenueLock', () => {
  const at = '2026-12-04T09:00:00.000Z'

  it('stamps a `venues` key in the canonical { at } marker shape', () => {
    assert.deepEqual(withVenueLock(null, at), { venues: { at } })
  })

  it('preserves (and normalizes) every other lock', () => {
    assert.deepEqual(
      withVenueLock({ category: { at: '2026-08-20T12:00:00Z' }, title: true }, at),
      { category: { at: '2026-08-20T12:00:00Z' }, title: { at: null }, venues: { at } },
    )
  })

  it('keeps an existing venues lock timestamp (idempotent pin)', () => {
    const old = '2026-01-01T00:00:00Z'
    assert.deepEqual(withVenueLock({ venues: { at: old } }, at), { venues: { at: old } })
  })
})
