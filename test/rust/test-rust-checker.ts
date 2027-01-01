import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const { execute } = require('../../src/interface/starter')
const Config = require('../../src/config')
const { resetMarkedSourceCount, getMarkedSourceCount } = require('../../src/checker/taint/common-kit/source-util')
const { resetMatchedSinkCount, getMatchedSinkCount } = require('../../src/checker/taint/common-kit/sink-util')

const FIXTURE = path.resolve(__dirname, 'fixtures/sample')
const CLEAN_FIXTURE = path.resolve(__dirname, 'fixtures/sample-clean')
const RULE_CONFIG = path.resolve(__dirname, '../../resource/example-rule-config/rule_config_rust.json')
const WORKSPACE_ROOT = path.resolve(__dirname, '../..')
const DEPS_BIN = path.resolve(WORKSPACE_ROOT, 'deps/uast4rs/uast4rs')
const TMP_BIN = '/tmp/rust-parser-target/debug/uast4rs'

function resolveRustBinary(): string | null {
  const candidates = [process.env.UAST4RS_BIN, DEPS_BIN, TMP_BIN].filter(Boolean) as string[]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function resetConfig(): void {
  Config.language = undefined
  Config.maindir = undefined
  Config.maindirPrefix = undefined
  Config.single = false
  Config.dumpAST = false
  Config.dumpAllAST = false
  Config.dumpCG = false
  Config.dumpAllCG = false
  Config.ASTFileOutput = null
  Config.reportDir = ''
  Config.uastSDKPath = undefined
  Config.checkerIds = []
  Config.checkerPackIds = []
  Config.ruleConfigFile = ''
  Config.entryPointMode = 'BOTH'
  resetMarkedSourceCount()
  resetMatchedSinkCount()
}

function readSummary(reportDir: string): any {
  const summaryPath = path.join(reportDir, 'scan_summary.json')
  assert.ok(fs.existsSync(summaryPath), `scan_summary.json missing: ${summaryPath}`)
  return JSON.parse(fs.readFileSync(summaryPath, 'utf8'))
}

async function scan(projectDir: string, reportDir: string, binary: string, withRuleConfig = true): Promise<void> {
  if (fs.existsSync(reportDir)) fs.rmSync(reportDir, { recursive: true, force: true })
  resetConfig()
  const args = [
    projectDir,
    '--checkerPackIds',
    'taint-flow-rust-default',
    '--language',
    'rust',
    '--uastSDKPath',
    binary,
    '--report',
    reportDir,
  ]
  if (withRuleConfig) args.push('--ruleConfigFile', RULE_CONFIG)
  await execute(null, args)
}

describe('Rust taint checker', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('detects args -> format! -> Command.arg sink and emits SARIF + scan_summary', async function () {
    if (!binary) this.skip()
    const reportDir = path.resolve('/tmp', 'yasa-rust-checker-e2e')
    await scan(FIXTURE, reportDir, binary)
    const summary = readSummary(reportDir)
    assert.strictEqual(summary.language, 'rust')
    assert.strictEqual(summary.fileCount, 1)
    assert.strictEqual(summary.entryPointCount, 1)
    assert.ok(summary.markedSourceCount >= 1, `markedSourceCount=${summary.markedSourceCount}`)
    assert.ok(summary.matchedSinkCount >= 1, `matchedSinkCount=${summary.matchedSinkCount}`)
    assert.ok(summary.findingCount >= 1, `findingCount=${summary.findingCount}`)
    assert.ok(summary.ruleConfig, 'scan_summary should include ruleConfig')

    const sarifPath = path.join(reportDir, 'report.sarif')
    assert.ok(fs.existsSync(sarifPath), 'report.sarif missing')
    const sarif = JSON.parse(fs.readFileSync(sarifPath, 'utf8'))
    const results = sarif.runs?.flatMap((run: any) => run.results || []) || []
    assert.ok(results.length >= 1, 'SARIF results empty')
    const result = results[0]
    assert.deepStrictEqual(result.sinkInfo?.sinkAttribute || [], ['RustCommandInjection'])
    assert.match(result.sinkInfo?.sinkRule || '', /std\.process\.Command\.arg/)
    assert.ok(Array.isArray(result.codeFlows) && result.codeFlows.length > 0, 'SARIF codeFlows missing')
    const locations = results.flatMap((r: any) => r.locations || [])
    assert.ok(
      locations.some((loc: any) => String(loc.physicalLocation?.artifactLocation?.uri || '').endsWith('src/main.rs'))
    )
  })

  it('reports zero findings for a clean Rust project (F=0)', async function () {
    if (!binary) this.skip()
    const reportDir = path.resolve('/tmp', 'yasa-rust-checker-clean')
    await scan(CLEAN_FIXTURE, reportDir, binary)
    const summary = readSummary(reportDir)
    assert.strictEqual(summary.language, 'rust')
    assert.ok(summary.fileCount >= 1, `fileCount=${summary.fileCount}`)
    assert.strictEqual(summary.entryPointCount, 1)
    assert.strictEqual(summary.findingCount, 0)
    assert.strictEqual(summary.markedSourceCount, 0)
    assert.strictEqual(summary.matchedSinkCount, 0)
    assert.strictEqual(fs.existsSync(path.join(reportDir, 'report.sarif')), false, 'clean scan should not emit SARIF')
  })

  it('loads default Rust rule config automatically when --ruleConfigFile is omitted', async function () {
    if (!binary) this.skip()
    const reportDir = path.resolve('/tmp', 'yasa-rust-checker-default-rule')
    await scan(FIXTURE, reportDir, binary, false)
    const summary = readSummary(reportDir)
    assert.ok(summary.markedSourceCount >= 1, `markedSourceCount=${summary.markedSourceCount}`)
    assert.ok(summary.findingCount >= 1, `findingCount=${summary.findingCount}`)
    assert.ok(fs.existsSync(path.join(reportDir, 'report.sarif')), 'report.sarif missing')
  })
})
