#!/usr/bin/env node
/**
 * Build the public site: site/ + this repository's own files → dist/.
 *
 * Counts and the list of datasets come from schemas/, registry/ and contributions/, so the
 * site cannot fall behind them. The build fails if a page and the repository disagree.
 *
 *   npm run build
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const REPO = 'https://github.com/Aina-Design-Corp/mokulearner-research'
const read = (...p) => readFileSync(join(ROOT, ...p), 'utf8')
const json = (...p) => JSON.parse(read(...p))
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const fail = (msg) => { console.error(`build-site: ${msg}`); process.exit(1) }

const topics = json('schemas', 'metadata.schema.json').definitions.DatasetEntry.properties.topics.items.enum
const mokuIds = json('schemas', 'valid-moku-ids.json').moku_ids
const contributors = new Map(json('registry', 'contributors.json').contributors.map((c) => [c.slug, c]))

// Moku names, and proof that the reference page lists the same ids the validator checks
const moku = new Map()
let island = ''
for (const line of read('docs', 'moku-districts.md').split('\n')) {
  island = line.match(/^## (.+?) \(\d+ moku\)/)?.[1] ?? island
  const row = line.match(/^\| `([a-z-]+)` \| (.+?) \|$/)
  if (row) moku.set(row[1], `${row[2]}, ${island}`)
}
if ([...moku.keys()].sort().join() !== [...mokuIds].sort().join()) fail('docs/moku-districts.md and schemas/valid-moku-ids.json list different moku')
for (const t of topics) {
  if (!read('site', 'how.html').includes(`<strong>${t}</strong>`)) fail(`site/how.html does not describe the topic ${t}`)
}

const label = (t) => t.replaceAll('_', ' ')
const rows = readdirSync(join(ROOT, 'contributions'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && !/^[._]/.test(d.name))
  .flatMap((d) => readdirSync(join(ROOT, 'contributions', d.name)).map((folder) => [d.name, folder]))
  .filter((p) => existsSync(join(ROOT, 'contributions', ...p, 'metadata.json')))
  .flatMap((p) => json('contributions', ...p, 'metadata.json').datasets
    .filter((d) => d.access_level !== 'restricted')
    .map((d) => `<tr><td><a href="${d.link ? esc(d.link.url) : `${REPO}/tree/main/contributions/${p.join('/')}`}">${esc(d.title)}</a>${
      d.link ? `<br><small>Kept by its owner; ${d.link.access === 'open' ? 'open to read' : 'ask them for access'}</small>` : ''}</td>
<td>${esc(contributors.get(p[0])?.name ?? p[0])}</td>
<td>${(d.moku_ids ?? []).map((id) => esc(moku.get(id) ?? fail(`${p.join('/')}: unknown moku ${id}`))).join('; ') || esc(d.coverage ?? 'From coordinates')}</td>
<td>${d.topics.map(label).join(', ')}</td><td>${esc(label(d.quality))}</td></tr>`))

const PAGES = [['index', 'Home'], ['what-why', 'Why moku'], ['how', 'How to contribute']]
const nav = (current) => `<nav class="site-nav" aria-label="Site">
${PAGES.map(([id, name]) => `      <a href="${id}.html"${id === current ? ' aria-current="page"' : ''}>${name}</a>`).join('\n')}
      <a href="${REPO}">Repository</a>
    </nav>`

const parts = {
  topicCount: topics.length,
  mokuCount: mokuIds.length,
  // Change this when node's first load is applied (mokulearner-node coordination.json, research.contributions)
  stage: `<p class="stage"><strong>Being tested.</strong> Listings are reviewed and published here. None is on the
<a href="https://hawaii.mokunet.us">Mokunet shared map</a> yet.</p>`,
  datasets: rows.length ? `<div class="table-scroll"><table>
<thead><tr><th scope="col">Dataset</th><th scope="col">Contributor</th><th scope="col">Moku</th><th scope="col">Topics</th><th scope="col">Quality level</th></tr></thead>
<tbody>
${rows.join('\n')}
</tbody></table></div>` : '<p>No datasets yet. Yours could be the first.</p>',
  footer: `<footer class="site">
  <div class="wrap">
    <p><strong>Mokunet Research Commons</strong> — Hawaiʻi research data, by moku. Kept by Āina Design Corp.</p>
    <p><a href="https://kuleana.ainadesign.org">Kuleana · commons reports</a>: who is caring for each moku, and what came of it ·
    <a href="https://huikoeaina.ainadesign.org">Hui Koʻe ʻĀina</a>: research and training ·
    <a href="https://hawaii.mokunet.us">Mokunet</a>: the shared map</p>
    <p>This site is licensed <a href="${REPO}/blob/main/LICENSE">CC-BY-4.0</a>. Each dataset names its own open license.</p>
  </div>
</footer>`,
}

const dist = join(ROOT, 'dist')
rmSync(dist, { recursive: true, force: true })
mkdirSync(dist)
cpSync(join(ROOT, 'site', 'styles.css'), join(dist, 'styles.css'))
for (const [id] of PAGES) {
  const html = read('site', `${id}.html`).replace(/\{\{(\w+)(?::([\w-]+))?\}\}/g, (_, name, arg) =>
    name === 'nav' ? nav(arg) : parts[name] ?? fail(`site/${id}.html: nothing fills {{${name}}}`))
  writeFileSync(join(dist, `${id}.html`), html)
}

// Links between pages must land on something
const built = new Map(PAGES.map(([id]) => [`${id}.html`, readFileSync(join(dist, `${id}.html`), 'utf8')]))
for (const [page, html] of built) {
  for (const [, file, hash] of html.matchAll(/href="([\w-]+\.html)?(?:#([\w-]+))?"/g)) {
    const target = built.get(file || page)
    if (!target || (hash && !target.includes(`id="${hash}"`))) fail(`${page} links to ${file ?? ''}#${hash ?? ''}, which does not exist`)
  }
}
console.log(`dist/: ${PAGES.length} pages, ${rows.length} datasets, ${topics.length} topics, ${mokuIds.length} moku`)
