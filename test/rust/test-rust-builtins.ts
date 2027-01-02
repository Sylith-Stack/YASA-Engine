import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const { execute } = require('../../src/interface/starter')
const Config = require('../../src/config')
const { resetMarkedSourceCount } = require('../../src/checker/taint/common-kit/source-util')
const { resetMatchedSinkCount } = require('../../src/checker/taint/common-kit/sink-util')

const FIXTURE = path.resolve(__dirname, 'fixtures/builtins')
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
  Config.rustIncludeLibPublicEntrypoints = false
  resetMarkedSourceCount()
  resetMatchedSinkCount()
}

async function scan(reportDir: string, ruleConfig: string, binary: string): Promise<any[]> {
  if (fs.existsSync(reportDir)) fs.rmSync(reportDir, { recursive: true, force: true })
  resetConfig()
  await execute(null, [
    FIXTURE,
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

function attrs(results: any[]): string[] {
  return results.flatMap((r: any) => r.sinkInfo?.sinkAttribute || [])
}

describe('Rust builtin type propagation for database/HTTP/path APIs', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('resolves sqlite and HTTP method rules by inferred receiver types', async function () {
    if (!binary) this.skip()
    const results = await scan('/tmp/yasa-rust-builtins-default', DEFAULT_RULES, binary)
    const attributes = attrs(results)
    assert.ok(attributes.includes('RustSqlInjection'), `missing RustSqlInjection: ${JSON.stringify(attributes)}`)
    assert.ok(attributes.includes('RustSSRF'), `missing RustSSRF: ${JSON.stringify(attributes)}`)
    assert.ok(!attributes.includes('RustPathTraversal'))
    const sqlSink = results.find((r: any) => r.sinkInfo?.sinkAttribute?.includes('RustSqlInjection'))
    assert.strictEqual(sqlSink?.sinkInfo?.sinkRule, 'execute')
    const ssrfSink = results.find((r: any) => r.sinkInfo?.sinkAttribute?.includes('RustSSRF'))
    assert.strictEqual(ssrfSink?.sinkInfo?.sinkRule, 'get')
  })

  it('propagates Path::join result as PathBuf to File.open under opt-in path rules', async function () {
    if (!binary) this.skip()
    const results = await scan('/tmp/yasa-rust-builtins-path', PATH_RULES, binary)
    const attributes = attrs(results)
    assert.ok(attributes.includes('RustPathTraversal'), `missing RustPathTraversal: ${JSON.stringify(attributes)}`)
    assert.ok(attributes.includes('RustSqlInjection'))
    const pathSink = results.find((r: any) => r.sinkInfo?.sinkAttribute?.includes('RustPathTraversal'))
    assert.strictEqual(pathSink?.sinkInfo?.sinkRule, 'std.fs.File.open')
  })
})
