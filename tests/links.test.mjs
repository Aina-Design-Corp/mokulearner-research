import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanLink, linkAccess, linkProblem } from '../scripts/lib/links.mjs'
import { fromRow } from '../scripts/add-links.mjs'

const ID = '1AbCdEfGhIjKlMnOpQr_-9'
test('Google links lose the extras that name the sharer, and keep what opens the file', () => {
  assert.equal(cleanLink(`https://docs.google.com/spreadsheets/d/${ID}/edit?usp=drivesdk&ouid=1159#gid=0`), `https://docs.google.com/spreadsheets/d/${ID}`)
  assert.equal(cleanLink(`https://drive.google.com/open?id=${ID}`), `https://drive.google.com/file/d/${ID}`)
  assert.equal(cleanLink(`https://drive.google.com/drive/u/0/folders/${ID}?resourcekey=0-x&usp=sharing`), `https://drive.google.com/drive/folders/${ID}?resourcekey=0-x`)
  assert.equal(cleanLink('https://doi.org/10.1000/abc?x=1'), 'https://doi.org/10.1000/abc?x=1')
})
test('links that are unclean, private or not web addresses are refused', () => {
  assert.equal(linkProblem(`https://drive.google.com/file/d/${ID}`), null)
  assert.match(linkProblem(`https://drive.google.com/file/d/${ID}/view?ouid=1`), /short form/)
  assert.match(linkProblem('https://drive.google.com/drive/my-drive'), /file or folder/)
  for (const bad of ['http://a.org/x', 'https://me:pw@a.org/x', 'lab drive']) assert.ok(linkProblem(bad), bad)
})
test('a link that asks for sign-in is on request, a missing one is broken', async () => {
  const at = (url, status) => async () => ({ url, status, ok: status === 200 })
  assert.equal(await linkAccess('x', at('https://accounts.google.com/signin', 200)), 'on_request')
  assert.equal(await linkAccess('x', at('https://a.org/', 200)), 'open')
  assert.equal(await linkAccess('x', at('https://a.org/', 404)), 'broken')
})
const row = { Title: 'Heʻeia stream survey', Link: `https://drive.google.com/file/d/${ID}/view?usp=sharing`, 'Contributor ID': 'lab', Kind: 'observation', Topics: 'water; biodiversity', 'Moku IDs': 'oahu-koolaupoko', Quality: 'preliminary', License: '', 'Owner agreed on': '2027-02-02', 'Nothing sensitive': 'yes' }
const known = { topics: ['water', 'biodiversity'], types: ['observation'], quality: ['preliminary'], licenses: ['CC0'], moku: ['oahu-koolaupoko'], contributors: ['lab'] }
test('a complete row becomes an entry with no data and no license claimed', () => {
  const e = fromRow(row, known)
  assert.deepEqual(e.problems, [])
  assert.equal(e.folder, 'lab/heeia-stream-survey')
  assert.equal('license' in e.metadata.datasets[0] || 'file' in e.metadata.datasets[0], false)
})
test('no agreement, no sensitivity check or no moku means no listing', () => {
  for (const gap of ['Owner agreed on', 'Nothing sensitive', 'Moku IDs', 'Contributor ID']) {
    assert.ok(fromRow({ ...row, [gap]: '' }, known).problems.length, gap)
  }
})
