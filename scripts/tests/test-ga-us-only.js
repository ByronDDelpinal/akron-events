/**
 * test-ga-us-only.js - the US-only scope every GA4 report goes through.
 *
 * All four GA scripts route their runReport bodies through realTrafficOnly(),
 * which is usOnly() plus the non-human exclusions (NOT_BOT_FILTERS). What
 * needs pinning is that it composes rather than replaces: a report that
 * already filters on eventName or a custom dimension must keep that filter
 * AND gain the country one, or the install / embed numbers quietly become
 * site-wide numbers while still looking filtered.
 *
 * Run:  node --test scripts/tests/test-ga-us-only.js
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  usOnly,
  US_ONLY_FILTER,
  realTrafficOnly,
  NOT_GENERIC_AGENT_FILTER,
  NOT_EMULATED_PHONE_FILTER,
  NOT_BOT_FILTERS,
} from '../ga-snapshot.js'

describe('usOnly', () => {
  it('adds the country filter to a body that has none', () => {
    const body = { dateRanges: [{ startDate: 'yesterday', endDate: 'yesterday' }], metrics: [{ name: 'sessions' }] }
    const out = usOnly(body)
    assert.deepEqual(out.dimensionFilter, US_ONLY_FILTER)
    assert.deepEqual(out.dateRanges, body.dateRanges)
    assert.deepEqual(out.metrics, body.metrics)
  })

  it('ANDs the country filter with an existing dimensionFilter instead of replacing it', () => {
    const existing = { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'pwa_standalone_launch', caseSensitive: true } } }
    const out = usOnly({ dimensionFilter: existing })
    assert.deepEqual(out.dimensionFilter, { andGroup: { expressions: [US_ONLY_FILTER, existing] } })
  })

  it('never mutates the input body', () => {
    const body = { dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: ['x'] } } } }
    const snapshot = JSON.stringify(body)
    usOnly(body)
    assert.equal(JSON.stringify(body), snapshot)
  })

  it('matches the exact country name GA4 reports', () => {
    assert.equal(US_ONLY_FILTER.filter.fieldName, 'country')
    assert.equal(US_ONLY_FILTER.filter.stringFilter.value, 'United States')
    assert.equal(US_ONLY_FILTER.filter.stringFilter.matchType, 'EXACT')
  })
})

describe('realTrafficOnly', () => {
  it('scopes a bare body to US traffic minus every known bot fingerprint', () => {
    const out = realTrafficOnly({ metrics: [{ name: 'sessions' }] })
    assert.deepEqual(out.dimensionFilter, {
      andGroup: {
        expressions: [
          US_ONLY_FILTER,
          { andGroup: { expressions: [NOT_GENERIC_AGENT_FILTER, NOT_EMULATED_PHONE_FILTER] } },
        ],
      },
    })
    assert.deepEqual(out.metrics, [{ name: 'sessions' }])
  })

  it('keeps an existing dimensionFilter alongside every scope filter', () => {
    const existing = { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'pwa_standalone_launch', caseSensitive: true } } }
    const out = realTrafficOnly({ dimensionFilter: existing })
    assert.deepEqual(out.dimensionFilter, {
      andGroup: {
        expressions: [
          US_ONLY_FILTER,
          { andGroup: { expressions: [NOT_GENERIC_AGENT_FILTER, NOT_EMULATED_PHONE_FILTER, existing] } },
        ],
      },
    })
  })

  it('applies every entry of NOT_BOT_FILTERS, so a new fingerprint cannot be left out', () => {
    const inner = realTrafficOnly({}).dimensionFilter.andGroup.expressions[1].andGroup.expressions
    assert.deepEqual(inner, NOT_BOT_FILTERS)
    assert.ok(NOT_BOT_FILTERS.includes(NOT_GENERIC_AGENT_FILTER))
    assert.ok(NOT_BOT_FILTERS.includes(NOT_EMULATED_PHONE_FILTER))
  })

  it('does not share the NOT_BOT_FILTERS array with the request body', () => {
    const inner = realTrafficOnly({}).dimensionFilter.andGroup.expressions[1].andGroup.expressions
    assert.notEqual(inner, NOT_BOT_FILTERS)
  })

  it('never mutates the input body', () => {
    const body = { dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: ['x'] } } } }
    const snapshot = JSON.stringify(body)
    realTrafficOnly(body)
    assert.equal(JSON.stringify(body), snapshot)
  })

  it('excludes by the exact browser label GA4 reports, as a negation', () => {
    const f = NOT_GENERIC_AGENT_FILTER.notExpression.filter
    assert.equal(f.fieldName, 'browser')
    assert.equal(f.stringFilter.value, 'Mozilla Compatible Agent')
    assert.equal(f.stringFilter.matchType, 'EXACT')
  })

  it('excludes the emulated phone only when browser AND resolution both match', () => {
    const parts = NOT_EMULATED_PHONE_FILTER.notExpression.andGroup.expressions.map((e) => e.filter)
    assert.deepEqual(
      parts.map((f) => [f.fieldName, f.stringFilter.value, f.stringFilter.matchType]),
      [
        ['browser', 'Chrome', 'EXACT'],
        ['screenResolution', '375x812', 'EXACT'],
      ]
    )
  })
})
