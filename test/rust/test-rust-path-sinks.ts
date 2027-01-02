import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const { execute } = require('../../src/interface/starter')
const Config = require('../../src/config')
const { resetMarkedSourceCount } = require('../../src/checker/taint/common-kit/source-util')
const { resetMatchedSinkCount } = require('../../src/checker/taint/common-kit/sink-util')

const FIXTURE = path.resolve(__dirname, 'fixtures/rules-path-sinks')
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

describe('Rust expanded path traversal sinks', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('detects web file-serving and std/tokio filesystem sinks under opt-in path rules', async function () {
    if (!binary) this.skip()
    const report = '/tmp/yasa-rust-rules-path-sinks'
    if (fs.existsSync(report)) fs.rmSync(report, { recursive: true, force: true })
    resetConfig()
    await execute(null, [
      FIXTURE,
      '--ruleConfigFile',
      PATH_RULES,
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
    const attrs = results.flatMap((r: any) => r.sinkInfo?.sinkAttribute || [])
    assert.ok(attrs.includes('RustPathTraversal'), `missing RustPathTraversal: ${JSON.stringify(attrs)}`)
    const rules = new Set(results.map((r: any) => r.sinkInfo?.sinkRule))
    const expectedRules = [
      'actix_files.NamedFile.open',
      'rocket.fs.NamedFile.open',
      'warp.fs.file',
      'tower_http.services.ServeFile.new',
      'tokio.fs.File.open',
      'tokio.fs.File.create',
      'tokio.fs.create_dir_all',
      'tokio.fs.read_dir',
      'std.fs.read_dir',
      'std.fs.create_dir_all',
      'std.fs.hard_link',
      'std.fs.read_link',
      'std.fs.File.create_new',
      'std.fs.remove_file',
    ]
    for (const rule of expectedRules) {
      assert.ok(rules.has(rule), `missing sink rule ${rule}: ${JSON.stringify(Array.from(rules))}`)
    }
  })
})