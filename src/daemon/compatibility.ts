export interface ApiVersionRange {
  min: number
  max: number
}

/** Both endpoints are inclusive. A peer supporting a single version sets min and max to it. */
export function apiVersionsOverlap(a: ApiVersionRange, b: ApiVersionRange): boolean {
  return a.min <= a.max && b.min <= b.max && a.min <= b.max && b.min <= a.max
}

export function supportsApiVersion(range: ApiVersionRange, version: number): boolean {
  return range.min <= version && version <= range.max
}
