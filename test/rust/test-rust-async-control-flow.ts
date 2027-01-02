import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const { execute } = require('../../src/interface/starter')
const Config = require('../../src/config')
const { resetMarkedSourceCount } = require('../../src/checker/taint/common-kit/source-util')
const { resetMatchedSinkCount } = require('../../src/checker/taint/common-kit/sink-util')

const FIXTURE = path.resolve(__dirname, 'fixtures/async-control-flow')
const DEFAULT_RULES = path.resolve(__dirname, '../../resource/example-rule-config/rule_config_rust.json')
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
  Config.rustIncludeLibPublicEntrypoints = false
  resetMarkedSourceCount()
  resetMatchedSinkCount()
}

function commandLines(): number[] {
  return fs
    .readFileSync(path.join(FIXTURE, 'src/main.rs'), 'utf8')
    .split('\n')
    .map((line, index) => (line.includes('Command::new("sh")') ? index + 1 : -1))
    .filter((line) => line > 0)
    .sort((a, b) => a - b)
}

describe('Rust enum match, async/await, try operator and Box/Arc propagation', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('propagates taint through enum variants, match, await, ? and wrapper deref', async function () {
    if (!binary) this.skip()
    const report = '/tmp/yasa-rust-async-control-flow'
    if (fs.existsSync(report)) fs.rmSync(report, { recursive: true, force: true })
    resetConfig()
    await execute(null, [
      FIXTURE,
      '--ruleConfigFile',
      DEFAULT_RULES,
      '--checkerPackIds',
      'taint-flow-rust-default',
      '--language',
      'rust',
      '--uastSDKPath',
      binary,
      '--report',
      report,
    ])
    const sarifPath = path.join(report, 'report.sarif')
    assert.ok(fs.existsSync(sarifPath), 'report.sarif missing')
    const sarif = JSON.parse(fs.readFileSync(sarifPath, 'utf8'))
    const results = sarif.runs?.flatMap((run: any) => run.results || []) || []
    const lines = Array.from(
      new Set(
        results
          .map((r: any) => r.locations?.[0]?.physicalLocation?.region?.startLine)
          .filter((line: any) => typeof line === 'number')
      )
    ).sort((a: any, b: any) => a - b)
    assert.deepStrictEqual(lines, commandLines())
    assert.ok(
      results.every((r: any) => r.sinkInfo?.sinkAttribute?.includes('RustCommandInjection')),
      'all findings should be RustCommandInjection'
    )
  })
})
