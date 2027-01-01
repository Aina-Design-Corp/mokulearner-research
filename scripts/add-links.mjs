#!/usr/bin/env node
/**
 * Turn ready rows of the dataset link register into link-only contributions.
 *
 * The register is a Google Sheet in HKA's shared drive: Research Day 2027 > Linked datasets.
 * In the sheet choose File > Download > CSV, then:
 *
 *   npm run links -- ~/Downloads/register.csv            lists what would be added
 *   npm run links -- ~/Downloads/register.csv --write    writes contributions/{contributor}/{dataset}/metadata.json
 *
 * Only rows with "Ready to list" = yes are read. No data file is opened or copied.
 * Each link is tried as a stranger would, to record whether it is open or on request.
 * Existing entries are left alone. Open a pull request with the result, as for any contribution.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'csv-parse/sync'
import { cleanLink, linkAccess, linkProblem } from './lib/links.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const json = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'))
const yes = (v) => /^(yes|y|true)$/i.test(v ?? '')
const list = (v) => (v ?? '').split(/[,;]/).map((s) => s.trim()).filter(Boolean)
const slug = (s) => s.normalize('NFD').replace(/[\u0300-\u036fʻʼ'’]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60).replace(/-$/, '')

const refs = {
  topics: json('schemas/metadata.schema.json').definitions.DatasetEntry.properties.topics.items.enum,
  types: json('schemas/metadata.schema.json').definitions.DatasetEntry.properties.contribution_type.enum,
  quality: json('schemas/metadata.schema.json').definitions.DatasetEntry.properties.quality.enum,
  licenses: json('schemas/metadata.schema.json').definitions.DatasetEntry.properties.license.enum,
  moku: json('schemas/valid-moku-ids.json').moku_ids,
  contributors: json('registry/contributors.json').contributors.filter((c) => c.status === 'approved').map((c) => c.slug),
}

/** One register row → { folder, metadata, problems } */
export function fromRow(row, known = refs) {
  const problems = []
  const need = (ok, msg) => { if (!ok) problems.push(msg) }
  const contributor = (row['Contributor ID'] ?? '').trim()
  const title = (row.Title ?? '').trim()
  const topics = list(row.Topics)
  const moku = list(row['Moku IDs'])
  const license = (row.License ?? '').trim()
  const agreed = (row['Owner agreed on'] ?? '').trim()

  need(title.length >= 5, 'Title is missing or too short')
  need(known.contributors.includes(contributor), `Contributor ID "${contributor}" is not approved in registry/contributors.json`)
  need(known.types.includes(row.Kind), `Kind must be one of ${known.types.join(', ')}`)
  need(known.quality.includes(row.Quality), `Quality must be one of ${known.quality.join(', ')}`)
  need(topics.length, 'Topics is empty')
  for (const t of topics) need(known.topics.includes(t), `unknown topic "${t}"`)
  need(moku.length, 'Moku IDs is empty')
  for (const m of moku) need(known.moku.includes(m), `unknown moku "${m}"`)
  need(!license || known.licenses.includes(license), `License must be empty or one of ${known.licenses.join(', ')}`)
  need(/^\d{4}-\d{2}-\d{2}$/.test(agreed) && !isNaN(Date.parse(agreed)), 'Owner agreed on must be a date, such as 2027-02-02')
  need(yes(row['Nothing sensitive']), 'Nothing sensitive is not marked yes')

  let url = (row.Link ?? '').trim()
  try { url = cleanLink(url) } catch { /* linkProblem says so */ }
  const bad = linkProblem(url)
  if (bad) problems.push(bad)

  const optional = Object.entries({ description: row.Description, citation: row.Citation, license })
    .filter(([, v]) => v?.trim()).map(([k, v]) => [k, v.trim()])
  return {
    folder: `${contributor}/${slug(title)}`,
    problems,
    metadata: {
      contributor,
      datasets: [{
        title, ...Object.fromEntries(optional),
        link: { url, access: 'on_request', owner_agreed: agreed },
        contribution_type: row.Kind, topics, moku_ids: moku, quality: row.Quality,
      }],
    },
  }
}

async function main() {
  const file = process.argv.slice(2).find((a) => !a.startsWith('--'))
  if (!file) throw new Error('usage: npm run links -- register.csv [--write]')
  const WRITE = process.argv.includes('--write')
  const rows = parse(readFileSync(file, 'utf8'), { columns: true, skip_empty_lines: true, bom: true, trim: true })
  const ready = rows.filter((r) => yes(r['Ready to list']))
  console.log(`${rows.length} rows, ${ready.length} ready to list`)

  const entries = ready.map((r) => fromRow(r))
  const access = await Promise.all(entries.map((e) => (e.problems.length ? null : linkAccess(e.metadata.datasets[0].link.url))))
  let failed = 0
  const seen = new Set()
  entries.forEach((e, i) => {
    const [dataset] = e.metadata.datasets
    const path = join(ROOT, 'contributions', e.folder, 'metadata.json')
    if (access[i] === 'broken') e.problems.push('the link does not open')
    if (seen.has(e.folder)) e.problems.push('another row has the same contributor and title')
    seen.add(e.folder)
    if (e.problems.length) {
      failed++
      console.log(`✗ ${dataset.title || '(no title)'}\n    ${e.problems.join('\n    ')}`)
      return
    }
    if (existsSync(path)) return console.log(`= ${e.folder}: already listed, left alone`)
    dataset.link.access = access[i]
    console.log(`+ ${e.folder}: ${access[i] === 'open' ? 'open to anyone' : 'on request'}, ${dataset.link.url}`)
    if (WRITE) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(e.metadata, null, 2) + '\n')
    }
  })
  if (!WRITE) console.log('Nothing written. Add --write to create the files.')
  if (failed) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1) })
