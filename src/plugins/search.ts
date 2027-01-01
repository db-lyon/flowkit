import { z } from 'zod'
import { packageName, packageVersion } from './install-npm.js'

const result = z.object({
  package: z.object({
    name: z.string().refine(packageName),
    version: z.string().max(256).regex(packageVersion),
    keywords: z.array(z.string()),
  }),
})

/** Public npm metadata is a discovery hint only. Verify the bundle before trusting it. */
export async function searchPluginPackages(keyword: string, query: string) {
  if (!/^[a-z0-9-]{1,64}$/.test(keyword) || query.length > 120 || /[\p{Cc}\p{Cf}:]/u.test(query)) {
    throw new Error('Invalid plugin search.')
  }
  const url = new URL('https://registry.npmjs.org/-/v1/search')
  url.searchParams.set('text', ('keywords:' + keyword + ' ' + query).trim())
  url.searchParams.set('size', '20')
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) })
  if (!response.ok || !response.body) throw new Error('Plugin search failed.')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > 1024 * 1024) throw new Error('Plugin search response too large.')
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
  }
  const data = z.object({ objects: z.array(z.unknown()).max(20) }).parse(JSON.parse(Buffer.concat(chunks).toString()))
  return data.objects.flatMap(item => {
    const parsed = result.safeParse(item)
    if (!parsed.success || !parsed.data.package.keywords.includes(keyword)) return []
    const { name, version } = parsed.data.package
    return [{ name, version }]
  })
}
