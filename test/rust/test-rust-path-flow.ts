import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const { execute } = require('../../src/interface/starter')
const Config = require('../../src/config')
const { resetMarkedSourceCount } = require('../../src/checker/taint/common-kit/source-util')
const { resetMatchedSinkCount } = require('../../src/checker/taint/common-kit/sink-util')

const FIXTURE = path.resolve(__dirname, 'fixtures/path-entrypoint')
const RULE_CONFIG = path.join(FIXTURE, 'rule_config.json')
const PATH_CONFIG = path.resolve(__dirname, '../../resource/example-rule-config/rule_config_rust_path.json')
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

describe('Rust ruleConfig entrypoint path flow', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('propagates entrypoint path parameter through self/super calls to OpenOptions.open sink', async function () {
    if (!binary) this.skip()
    const report = '/tmp/yasa-rust-path-entrypoint'
    if (fs.existsSync(report)) fs.rmSync(report, { recursive: true, force: true })
    resetConfig()
    await execute(null, [
      FIXTURE,
      '--ruleConfigFile',
      RULE_CONFIG,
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
    assert.strictEqual(results.length, 1, `expected one finding, got ${results.length}`)
    const attrs = results.flatMap((r: any) => r.sinkInfo?.sinkAttribute || [])
    assert.ok(attrs.includes('RustPathTraversal'), `missing RustPathTraversal: ${JSON.stringify(attrs)}`)
    assert.strictEqual(results[0].sinkInfo?.sinkRule, 'tokio.fs.OpenOptions.open')
    const uri = results[0].locations?.[0]?.physicalLocation?.artifactLocation?.uri || ''
    assert.ok(uri.endsWith('src/disk/fs.rs'), `unexpected sink file: ${uri}`)
    const config = JSON.parse(fs.readFileSync(PATH_CONFIG, 'utf8'))
    const sinks = (config[0].sinks?.FuncCallTaintSink || []).map((x: any) => x.fsig)
    assert.ok(sinks.includes('std.fs.OpenOptions.open'))
    assert.ok(sinks.includes('tokio.fs.OpenOptions.open'))
  })

  it('does not match scoped sink rules when current function differs', async function () {
    if (!binary) this.skip()
    const wrongRuleConfig = '/tmp/yasa-rust-path-wrong-scope.json'
    const config = JSON.parse(fs.readFileSync(RULE_CONFIG, 'utf8'))
    config[0].sinks.FuncCallTaintSink[0].scopeFunc = 'different_function'
    fs.writeFileSync(wrongRuleConfig, JSON.stringify(config, null, 2))
    const report = '/tmp/yasa-rust-path-wrong-scope'
    if (fs.existsSync(report)) fs.rmSync(report, { recursive: true, force: true })
    resetConfig()
    await execute(null, [
      FIXTURE,
      '--ruleConfigFile',
      wrongRuleConfig,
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
    const results = fs.existsSync(sarifPath)
      ? JSON.parse(fs.readFileSync(sarifPath, 'utf8')).runs?.flatMap((run: any) => run.results || []) || []
      : []
    assert.strictEqual(results.length, 0, 'scoped sink rule should not match different function')
  })
})
