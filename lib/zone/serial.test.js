import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { nextSerial } from './serial.js'

const now = new Date(2026, 11, 20)

describe('nextSerial', () => {
  for (const [name, current, expected] of [
    ['adds one to a counter', 5, 6],
    ['starts a zone without a serial', null, 1],
    ['reads a unix time as a counter', 1766240000, 1766240001],
    ['moves an older date to today', 2024010107, 2026122000],
    ['adds one to a serial of today', 2026122000, 2026122001],
    ['carries into the next day after 99 changes', 2026122099, 2026122100],
    ['never moves a future date back', 2030010100, 2030010101],
    ['wraps to 1 at the 32-bit limit', 4294967295, 1],
  ]) {
    it(name, () => assert.equal(nextSerial(current, now), expected))
  }
})
