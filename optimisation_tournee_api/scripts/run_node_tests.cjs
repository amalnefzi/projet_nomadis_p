'use strict'

// Cross-platform test runner that can exclude the files known to need a live
// MySQL database (unavailable on CI runners) when run with --ci.
//
// Usage: node scripts/run_node_tests.cjs [--ci]

const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const TESTS_DIR = path.join(__dirname, '..', 'tests')

// Each of these needs a live MySQL reachable at DB_HOST (queries the real
// `users`/coverage tables, not a fake injected query executor) -- confirmed by
// reproducing a CI-like environment locally (DB_HOST pointed at an
// unreachable address): both time out instead of failing fast.
const REQUIRES_LIVE_DB = new Set([
  'auth_integration.test.cjs',
  'coverage_recovery_coverage_integration.test.cjs'
])

const ciMode = process.argv.includes('--ci')

const files = fs.readdirSync(TESTS_DIR)
  .filter(name => name.endsWith('.test.cjs'))
  .filter(name => !ciMode || !REQUIRES_LIVE_DB.has(name))
  .sort()
  .map(name => path.join('tests', name))

if (!files.length) {
  console.error('No test files matched.')
  process.exit(1)
}

if (ciMode) {
  console.log(`Skipping ${REQUIRES_LIVE_DB.size} file(s) that need a live DB: ${[...REQUIRES_LIVE_DB].join(', ')}`)
}

const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' })
process.exit(result.status ?? 1)
