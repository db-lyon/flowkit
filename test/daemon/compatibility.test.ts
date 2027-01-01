import { expect, it } from 'vitest'
import { apiVersionsOverlap, supportsApiVersion } from '../../src/daemon/compatibility.js'

it('accepts either boundary and rejects disjoint or inverted ranges', () => {
  const supported = { min: 2, max: 4 }
  expect(supportsApiVersion(supported, 2)).toBe(true)
  expect(supportsApiVersion(supported, 4)).toBe(true)
  expect(supportsApiVersion(supported, 5)).toBe(false)
  expect(apiVersionsOverlap(supported, { min: 4, max: 5 })).toBe(true)
  expect(apiVersionsOverlap(supported, { min: 1, max: 1 })).toBe(false)
  expect(apiVersionsOverlap(supported, { min: 4, max: 2 })).toBe(false)
})
