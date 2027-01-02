import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const { execute } = require('../../src/interface/starter')
const Config = require('../../src/config')
const { resetMarkedSourceCount } = require('../../src/checker/taint/common-kit/source-util')
const { resetMatchedSinkCount } = require('../../src/checker/taint/common-kit/sink-util')

const FIXTURE = path.resolve(__dirname, 'fixtures/rules')
const MACRO_FIXTURE = path.resolve(__dirname, 'fixtures/rules-macro')
const DEFAULT_RULES = path.resolve(__dirname, '../../resource/example-rule-config/rule_config_rust.json')
const PATH_RULES = path.resolve(__dirname, '../../resource/example-rule-config/rule_config_rust_path.json')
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

async function scan(fixture: string, reportDir: string, ruleConfig: string, binary: string): Promise<any[]> {
  if (fs.existsSync(reportDir)) fs.rmSync(reportDir, { recursive: true, force: true })
  resetConfig()
  await execute(null, [
    fixture,
    '--ruleConfigFile',
    ruleConfig,
    '--checkerPackIds',
    'taint-flow-rust-default',
    '--language',
    'rust',
    '--uastSDKPath',
    binary,
    '--report',
    reportDir,
  ])
  const sarifPath = path.join(reportDir, 'report.sarif')
  if (!fs.existsSync(sarifPath)) return []
  const sarif = JSON.parse(fs.readFileSync(sarifPath, 'utf8'))
  return sarif.runs?.flatMap((run: any) => run.results || []) || []
}

function attributes(results: any[]): string[] {
  return results.flatMap((r) => r.sinkInfo?.sinkAttribute || [])
}

describe('Rust default and path taint rules', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('detects command, dynamic SQL, SSRF and unsafe deserialization by default', async function () {
    if (!binary) this.skip()
    const results = await scan(FIXTURE, '/tmp/yasa-rust-rules-default', DEFAULT_RULES, binary)
    const attrs = attributes(results)
    for (const attr of ['RustCommandInjection', 'RustSqlInjection', 'RustSSRF', 'RustDeserialization']) {
      assert.ok(attrs.includes(attr), `missing ${attr}: ${JSON.stringify(attrs)}`)
    }
    assert.ok(!attrs.includes('RustPathTraversal'), `path sink should be off by default: ${JSON.stringify(attrs)}`)
    assert.strictEqual(
      attrs.filter((a) => a === 'RustSqlInjection').length,
      1,
      `SQL macro should be excluded from default results: ${JSON.stringify(attrs)}`
    )
  })

  it('enables filesystem path traversal rules with the opt-in config', async function () {
    if (!binary) this.skip()
    const results = await scan(FIXTURE, '/tmp/yasa-rust-rules-path', PATH_RULES, binary)
    const attrs = attributes(results)
    assert.ok(attrs.includes('RustPathTraversal'), `missing path finding: ${JSON.stringify(attrs)}`)
    assert.ok(attrs.includes('RustCommandInjection'), `default rules should remain active: ${JSON.stringify(attrs)}`)
  })

  it('excludes SQLx macros by default', async function () {
    if (!binary) this.skip()
    const results = await scan(MACRO_FIXTURE, '/tmp/yasa-rust-rules-macro', DEFAULT_RULES, binary)
    assert.strictEqual(results.length, 0, `macro-only fixture should be clean: ${JSON.stringify(attributes(results))}`)
  })
})
