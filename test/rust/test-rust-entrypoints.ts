import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const RustAnalyzer = require('../../src/engine/analyzer/rust/common/rust-analyzer')
const BasicRuleHandler = require('../../src/checker/common/rules-basic-handler')
const Config = require('../../src/config')

const FIXTURE = path.resolve(__dirname, 'fixtures/path-entrypoint')
const RULE_CONFIG = path.join(FIXTURE, 'rule_config.json')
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
  Config.dumpAST = false
  Config.dumpAllAST = false
  Config.checkerIds = []
  Config.checkerPackIds = []
  Config.ruleConfigFile = ''
}

describe('RustAnalyzer ruleConfig entrypoints and module path roots', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('collects method entrypoints from ruleConfig and resolves super module calls', async function () {
    if (!binary) this.skip()
    resetConfig()
    Config.language = 'rust'
    Config.maindir = `${FIXTURE}/`
    Config.maindirPrefix = `${FIXTURE}/`
    Config.ruleConfigFile = RULE_CONFIG
    BasicRuleHandler.initRules()
    const analyzer = new RustAnalyzer({
      language: 'rust',
      uastSDKPath: binary,
      maindir: FIXTURE,
      noCargoMetadata: true,
      checkerIds: [],
      checkerPackIds: [],
    })
    await analyzer.preProcess(FIXTURE)
    analyzer.startAnalyze()
    const entry = analyzer.entryPoints.find(
      (ep: any) => ep.functionName === 'read_file_stream' && ep.funcReceiverType === 'LocalDisk'
    )
    assert.ok(
      entry,
      `ruleConfig entrypoint not collected: ${JSON.stringify(analyzer.entryPoints.map((e: any) => e.functionName))}`
    )
    assert.ok(entry.filePath.endsWith('src/disk/local.rs'))
    assert.ok(entry.entryPointSymVal?.vtype === 'fclos')
    const result = await analyzer.symbolInterpret()
    assert.strictEqual(result, true)
  })
})
