#!/usr/bin/env node
/**
 * Validate research contributions in a pull request.
 *
 * Checks:
 * 1. metadata.json exists and validates against the JSON Schema
 * 2. Referenced data files exist
 * 3. Contributor slug is approved in registry/contributors.json
 * 4. CSV required fields are present and non-null
 * 5. Value types match declared schema
 * 6. Coordinates within Hawaii bounds (lat 18-23, lng -161 to -154)
 * 7. Every CSV row is named by a unique site_id or record_id
 * 8. moku_ids validated when provided
 * 9. A link-only dataset has a clean link and at least one moku; no data file is expected
 * 10. Coverage required when data lacks coordinates and moku_ids
 *
 * Usage:
 *   CHANGED_DIRS="uh-ctahr/soil-koolaupoko-2025" node scripts/validate-pr.mjs
 *
 * Writes validation-report.json for the GitHub Actions summary comment.
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import Ajv from 'ajv'
import addFormats from 'ajv-formats'
import { parse } from 'csv-parse/sync'
import { linkProblem } from './lib/links.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

// ---------------------------------------------------------------------------
// Load reference data
// ---------------------------------------------------------------------------

const metadataSchema = JSON.parse(readFileSync(join(ROOT, 'schemas/metadata.schema.json'), 'utf8'))
const validMokuIds = JSON.parse(readFileSync(join(ROOT, 'schemas/valid-moku-ids.json'), 'utf8')).moku_ids
const registry = JSON.parse(readFileSync(join(ROOT, 'registry/contributors.json'), 'utf8'))
const approvedSlugs = new Set(
  registry.contributors.filter(c => c.status === 'approved').map(c => c.slug)
)

// ---------------------------------------------------------------------------
// JSON Schema validator
// ---------------------------------------------------------------------------

const ajv = new Ajv({ allErrors: true, strict: false })
addFormats(ajv)
const validateMetadata = ajv.compile(metadataSchema)

// ---------------------------------------------------------------------------
// Determine which contribution directories to validate
// ---------------------------------------------------------------------------

function getContributionDirs() {
  const changedDirs = process.env.CHANGED_DIRS?.trim()

  if (changedDirs) {
    // From GitHub Actions: list of relative paths like "uh-ctahr/soil-koolaupoko-2025"
    return changedDirs
      .split('\n')
      .filter(Boolean)
      .map(d => join(ROOT, 'contributions', d))
  }

  // Fallback: validate all non-underscore contribution directories
  const contribRoot = join(ROOT, 'contributions')
  const dirs = []
  for (const contributor of readdirSync(contribRoot)) {
    if (contributor.startsWith('_') || contributor.startsWith('.')) continue
    const contributorPath = join(contribRoot, contributor)
    if (!statSync(contributorPath).isDirectory()) continue
    for (const dataset of readdirSync(contributorPath)) {
      const datasetPath = join(contributorPath, dataset)
      if (statSync(datasetPath).isDirectory()) {
        dirs.push(datasetPath)
      }
    }
  }
  return dirs
}

// ---------------------------------------------------------------------------
// Validate a single contribution directory
// ---------------------------------------------------------------------------

function validateContribution(dirPath) {
  const relPath = dirPath.replace(ROOT + '/', '')
  const result = {
    directory: relPath,
    valid: true,
    errors: [],
    warnings: [],
    stats: null,
  }

  // 1. Check metadata.json exists
  const metadataPath = join(dirPath, 'metadata.json')
  if (!existsSync(metadataPath)) {
    result.errors.push('metadata.json not found')
    result.valid = false
    return result
  }

  // 2. Parse and validate metadata
  let metadata
  try {
    metadata = JSON.parse(readFileSync(metadataPath, 'utf8'))
  } catch (e) {
    result.errors.push(`metadata.json parse error: ${e.message}`)
    result.valid = false
    return result
  }

  const schemaValid = validateMetadata(metadata)
  if (!schemaValid) {
    for (const err of validateMetadata.errors) {
      result.errors.push(`Schema: ${err.instancePath || '/'} ${err.message}`)
    }
    result.valid = false
    return result
  }

  // 3. Check contributor is approved
  if (!approvedSlugs.has(metadata.contributor)) {
    result.errors.push(
      `Contributor "${metadata.contributor}" is not approved in registry/contributors.json`
    )
    result.valid = false
  }

  // 4. Validate each dataset
  let totalRecords = 0
  let totalRejected = 0
  let totalFlagged = 0

  for (const dataset of metadata.datasets) {
    if (dataset.link) {
      const problem = linkProblem(dataset.link.url)
      const unknown = dataset.moku_ids.filter((id) => !validMokuIds.includes(id))
      if (problem) result.errors.push(`Dataset "${dataset.title}": ${problem}`)
      if (!dataset.moku_ids.length) result.errors.push(`Dataset "${dataset.title}": a link needs at least one moku`)
      for (const id of unknown) result.errors.push(`Unknown moku_id: "${id}" in dataset "${dataset.title}" — see docs/moku-districts.md`)
      if (problem || unknown.length || !dataset.moku_ids.length) result.valid = false
      continue
    }

    // Check data file exists
    const dataPath = join(dirPath, dataset.file)
    if (!existsSync(dataPath)) {
      result.errors.push(`Data file not found: ${dataset.file}`)
      result.valid = false
      continue
    }

    // Validate moku_ids when provided (optional)
    if (Array.isArray(dataset.moku_ids) && dataset.moku_ids.length > 0) {
      for (const mokuId of dataset.moku_ids) {
        if (!validMokuIds.includes(mokuId)) {
          result.errors.push(`Unknown moku_id: "${mokuId}" in dataset "${dataset.title}" — see docs/moku-districts.md`)
          result.valid = false
        }
      }
    }

    // Validate contribution_type-specific rules
    const contribType = dataset.contribution_type
    if (contribType === 'observation' && !dataset.sample_context) {
      result.errors.push(
        `Dataset "${dataset.title}": contribution_type "observation" requires a sample_context block with at least a matrix field`
      )
      result.valid = false
    }
    if (contribType === 'indicator' && dataset.sample_context) {
      result.warnings.push(
        `Dataset "${dataset.title}": contribution_type "indicator" should not include sample_context — indicator data represents statistical measures, not physical samples`
      )
    }
    if (contribType === 'indicator' && !dataset.baseline_context) {
      result.warnings.push(
        `Dataset "${dataset.title}": contribution_type "indicator" should include a baseline_context block declaring which Data Commons variables this dataset supplements`
      )
    }
    if (contribType !== 'indicator' && dataset.baseline_context) {
      result.warnings.push(
        `Dataset "${dataset.title}": baseline_context is only meaningful for contribution_type "indicator"`
      )
    }

    // Check geographic coverage: datasets need coordinates, moku_ids, or a coverage description
    const schemaFields = Object.keys(dataset.schema || {})
    const hasCoordinates = schemaFields.includes('latitude') && schemaFields.includes('longitude')
    const hasMokuIds = Array.isArray(dataset.moku_ids) && dataset.moku_ids.length > 0
    const hasCoverage = typeof dataset.coverage === 'string' && dataset.coverage.length >= 10

    if (!hasCoordinates && !hasMokuIds && !hasCoverage) {
      result.errors.push(
        `Dataset "${dataset.title}" has no coordinate columns, no moku_ids, and no coverage description. ` +
        `Provide at least one: latitude/longitude columns in schema, moku_ids, or a coverage text field.`
      )
      result.valid = false
    }

    // Indicator contributions that refine baselines need spatial precision — coverage text is insufficient
    if (contribType === 'indicator' && !hasCoordinates && !hasMokuIds) {
      result.errors.push(
        `Dataset "${dataset.title}": contribution_type "indicator" requires either coordinate columns or explicit moku_ids ` +
        `to enable moku-level baseline refinement. A coverage text description alone cannot be spatially resolved.`
      )
      result.valid = false
    }

    // Cross-validate required_fields against declared schema keys
    for (const field of dataset.required_fields) {
      if (!Object.prototype.hasOwnProperty.call(dataset.schema || {}, field)) {
        result.errors.push(
          `required_field "${field}" is not declared in schema — add it to the schema column map`
        )
        result.valid = false
      }
    }

    // If CSV, validate records
    if (dataset.file.endsWith('.csv')) {
      const csvContent = readFileSync(dataPath, 'utf8')
      let records
      try {
        records = parse(csvContent, { columns: true, skip_empty_lines: true })
      } catch (e) {
        result.errors.push(`CSV parse error in ${dataset.file}: ${e.message}`)
        result.valid = false
        continue
      }

      totalRecords += records.length

      // Check required fields
      if (records.length > 0) {
        const headers = Object.keys(records[0])

        // If the coverage gate passed because latitude/longitude were declared in schema,
        // verify those columns are actually present in the file
        if (hasCoordinates && (!headers.includes('latitude') || !headers.includes('longitude'))) {
          result.errors.push(
            `Dataset "${dataset.title}" declares latitude/longitude in schema but these columns are missing from ${dataset.file}`
          )
          result.valid = false
        }

        for (const field of dataset.required_fields) {
          if (!headers.includes(field)) {
            result.errors.push(
              `Required field "${field}" not found in CSV headers. Available: ${headers.join(', ')}`
            )
            result.valid = false
          }
        }

        // Check declared schema fields exist
        for (const field of Object.keys(dataset.schema)) {
          if (!headers.includes(field)) {
            result.warnings.push(
              `Schema field "${field}" not found in CSV headers`
            )
          }
        }
      }

      // The shared map names each record by one of these, so one must be filled in and unique
      const names = (column) => new Set(records.map((r) => r[column]).filter(Boolean)).size === records.length
      if (records.length > 0 && !names('site_id') && !names('record_id')) {
        result.errors.push(`${dataset.file}: needs a site_id or record_id column that is filled in and unique on every row`)
        result.valid = false
      }

      // Validate individual records
      const siteIds = new Set()
      for (let i = 0; i < records.length; i++) {
        const record = records[i]
        const row = i + 2 // 1-indexed + header row

        // Required fields non-null
        for (const field of dataset.required_fields) {
          if (record[field] === undefined || record[field] === null || record[field] === '') {
            result.errors.push(`Row ${row}: required field "${field}" is empty`)
            totalRejected++
            result.valid = false
          }
        }

        // Type checking for number fields
        for (const [field, type] of Object.entries(dataset.schema)) {
          if (type === 'number' && record[field] !== undefined && record[field] !== '') {
            if (isNaN(Number(record[field]))) {
              result.errors.push(`Row ${row}: field "${field}" expected number, got "${record[field]}"`)
              totalRejected++
              result.valid = false
            }
          }
        }

        // Coordinate bounds check
        const lat = Number(record.latitude)
        const lng = Number(record.longitude)
        if (record.latitude && record.longitude) {
          if (!isNaN(lat) && !isNaN(lng)) {
            if (lat < 18 || lat > 23 || lng < -161 || lng > -154) {
              result.errors.push(
                `Row ${row}: coordinates (${lat}, ${lng}) outside Hawaiʻi bounds`
              )
              totalFlagged++
              result.valid = false
            }
          }
        }

        // Duplicate site_id check
        if (record.site_id) {
          if (siteIds.has(record.site_id)) {
            result.errors.push(`Row ${row}: duplicate site_id "${record.site_id}"`)
            totalRejected++
            result.valid = false
          }
          siteIds.add(record.site_id)
        }
      }
    }

    // GeoJSON validation
    if (dataset.file.endsWith('.geojson')) {
      try {
        const geojson = JSON.parse(readFileSync(dataPath, 'utf8'))
        if (geojson.type !== 'FeatureCollection') {
          result.errors.push(`${dataset.file}: expected FeatureCollection, got ${geojson.type}`)
          result.valid = false
        } else {
          const features = geojson.features || []
          totalRecords += features.length

          if (features.length > 0) {
            const propKeys = Object.keys(features[0].properties || {})

            // Check required_fields exist in feature properties
            for (const field of dataset.required_fields) {
              if (!propKeys.includes(field)) {
                result.errors.push(
                  `Required field "${field}" not found in GeoJSON feature properties. Available: ${propKeys.join(', ')}`
                )
                result.valid = false
              }
            }

            // Check declared schema fields exist in feature properties
            for (const field of Object.keys(dataset.schema)) {
              if (!propKeys.includes(field)) {
                result.warnings.push(
                  `Schema field "${field}" not found in GeoJSON feature properties`
                )
              }
            }
          }

          const siteIds = new Set()
          for (let i = 0; i < features.length; i++) {
            const feature = features[i]
            const props = feature.properties || {}
            const row = i + 1

            // Required fields non-null
            for (const field of dataset.required_fields) {
              if (props[field] === undefined || props[field] === null || props[field] === '') {
                result.errors.push(`Feature ${row}: required field "${field}" is empty`)
                totalRejected++
                result.valid = false
              }
            }

            // Type checking for number fields
            for (const [field, type] of Object.entries(dataset.schema)) {
              if (type === 'number' && props[field] !== undefined && props[field] !== null && props[field] !== '') {
                if (isNaN(Number(props[field]))) {
                  result.errors.push(`Feature ${row}: field "${field}" expected number, got "${props[field]}"`)
                  totalRejected++
                  result.valid = false
                }
              }
            }

            // Coordinate bounds check from geometry
            if (feature.geometry?.coordinates) {
              let lat, lng
              const geomType = feature.geometry.type
              if (geomType === 'Point') {
                ;[lng, lat] = feature.geometry.coordinates
              } else if (geomType === 'MultiPoint') {
                ;[lng, lat] = feature.geometry.coordinates[0]
              } else if (geomType === 'Polygon' || geomType === 'MultiLineString') {
                ;[lng, lat] = feature.geometry.coordinates[0][0]
              } else if (geomType === 'MultiPolygon') {
                ;[lng, lat] = feature.geometry.coordinates[0][0][0]
              }
              if (lat !== undefined && lng !== undefined && !isNaN(lat) && !isNaN(lng)) {
                if (lat < 18 || lat > 23 || lng < -161 || lng > -154) {
                  result.warnings.push(
                    `Feature ${row}: coordinates (${lat}, ${lng}) outside Hawaiʻi bounds`
                  )
                  totalFlagged++
                }
              }
            }

            // Duplicate site_id check
            if (props.site_id) {
              if (siteIds.has(props.site_id)) {
                result.errors.push(`Feature ${row}: duplicate site_id "${props.site_id}"`)
                totalRejected++
                result.valid = false
              }
              siteIds.add(props.site_id)
            }
          }
        }
      } catch (e) {
        result.errors.push(`GeoJSON parse error in ${dataset.file}: ${e.message}`)
        result.valid = false
      }
    }
  }

  result.stats = {
    total: totalRecords,
    rejected: totalRejected,
    flagged: totalFlagged,
  }

  return result
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const dirs = getContributionDirs()

if (dirs.length === 0) {
  console.log('No contribution directories to validate.')
  process.exit(0)
}

console.log(`Validating ${dirs.length} contribution(s)...\n`)

const report = { results: [] }
let hasErrors = false

for (const dir of dirs) {
  const result = validateContribution(dir)
  report.results.push(result)

  const icon = result.valid ? '\u2705' : '\u274c'
  console.log(`${icon} ${result.directory}`)

  if (result.errors.length > 0) {
    for (const err of result.errors) {
      console.log(`   \u274c ${err}`)
    }
    hasErrors = true
  }

  if (result.warnings.length > 0) {
    for (const warn of result.warnings) {
      console.log(`   \u26a0\ufe0f  ${warn}`)
    }
  }

  if (result.stats) {
    console.log(`   Records: ${result.stats.total} total, ${result.stats.rejected} rejected, ${result.stats.flagged} flagged`)
  }
  console.log()
}

// Write report for GitHub Actions
writeFileSync(join(ROOT, 'validation-report.json'), JSON.stringify(report, null, 2))

if (hasErrors) {
  console.log('Validation failed. Fix the errors above and push again.')
  process.exit(1)
} else {
  console.log('All contributions validated successfully.')
  process.exit(0)
}
