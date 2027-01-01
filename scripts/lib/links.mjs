/** Links to datasets that stay where their owner keeps them. */

const GOOGLE = new Set(['drive.google.com', 'docs.google.com'])

/**
 * The shortest address that still opens the same thing. Google's share links carry
 * extras, and one of them (ouid) identifies the person who copied the link.
 * resourcekey is kept: some older files do not open without it.
 */
export function cleanLink(raw) {
  const url = new URL(raw.trim())
  url.hash = ''
  if (!GOOGLE.has(url.hostname)) return url.href
  const id = url.pathname.match(/\/(?:d|folders)\/([\w-]{10,})/)?.[1] ?? url.searchParams.get('id')
  if (!id) return url.href
  const key = url.searchParams.get('resourcekey')
  const doc = url.pathname.match(/^\/(document|spreadsheets|presentation)\//)?.[1]
  const kept = doc
    ? `https://docs.google.com/${doc}/d/${id}`
    : `https://drive.google.com/${url.pathname.includes('/folders/') ? 'drive/folders' : 'file/d'}/${id}`
  return key ? `${kept}?resourcekey=${key}` : kept
}

/** What is wrong with a link, in words, or null. */
export function linkProblem(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    return `"${raw}" is not a web address`
  }
  if (url.protocol !== 'https:') return 'the link must start with https://'
  if (url.username || url.password) return 'the link holds a user name or password'
  const clean = cleanLink(raw)
  if (GOOGLE.has(url.hostname)) {
    if (!/\/(d|folders)\/[\w-]{10,}/.test(clean)) return 'the Google link does not point to a file or folder'
    if (clean !== raw) return `use the short form of the Google link: ${clean}`
  }
  return null
}

/**
 * Whether someone who is not signed in can open it. Google sends them to sign in when
 * they cannot, which is a fair answer: they can ask the owner there.
 */
export async function linkAccess(url, get = fetch) {
  try {
    const res = await get(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) })
    await res.body?.cancel()
    if (new URL(res.url).hostname === 'accounts.google.com' || [401, 403].includes(res.status)) return 'on_request'
    return res.ok ? 'open' : 'broken'
  } catch {
    return 'broken'
  }
}
