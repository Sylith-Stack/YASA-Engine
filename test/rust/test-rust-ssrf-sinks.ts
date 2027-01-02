import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const { execute } = require('../../src/interface/starter')
const Config = require('../../src/config')
const { resetMarkedSourceCount } = require('../../src/checker/taint/common-kit/source-util')
const { resetMatchedSinkCount } = require('../../src/checker/taint/common-kit/sink-util')

const FIXTURE = path.resolve(__dirname, 'fixtures/rules-ssrf-sinks')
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

function expectedLines(): number[] {
  const markers = [
    'client.request(',
    'ureq_agent.get(',
    'blocking.get(',
    'blocking.request(',
    'awc_client.get(',
    'surf_client.get(',
    'isahc_client.get(',
    'attohttpc::get(',
    'minreq::get(',
  ]
  return markers.map((marker) => {
    const index = fs
      .readFileSync(path.join(FIXTURE, 'src/main.rs'), 'utf8')
      .split('\n')
      .findIndex((line) => line.includes(marker))
    assert.ok(index >= 0, `marker missing in fixture: ${marker}`)
    return index + 1
  })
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

async function assertClientSinks(ruleConfig: string, reportDir: string, binary: string): Promise<void> {
  const results = await scan(reportDir, ruleConfig, binary)
  const attrs = results.flatMap((r: any) => r.sinkInfo?.sinkAttribute || [])
  assert.ok(attrs.includes('RustSSRF'), `missing RustSSRF: ${JSON.stringify(attrs)}`)
  const lines = new Set(
    results
      .map((r: any) => r.locations?.[0]?.physicalLocation?.region?.startLine)
      .filter((line: any) => typeof line === 'number')
  )
  const expected = expectedLines()
  for (const line of expected) {
    assert.ok(lines.has(line), `missing SSRF finding at line ${line}; got ${JSON.stringify(Array.from(lines).sort())}`)
  }
  const sinkRules = new Set(results.map((r: any) => r.sinkInfo?.sinkRule))
  assert.ok(sinkRules.has('request'), `missing request sink rule: ${JSON.stringify(Array.from(sinkRules))}`)
}

describe('Rust expanded SSRF client sinks', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('detects ureq Agent, reqwest blocking/request, awc, surf, isahc and free-function clients with default rules', async function () {
    if (!binary) this.skip()
    await assertClientSinks(DEFAULT_RULES, '/tmp/yasa-rust-rules-ssrf-default', binary)
  })

  it('keeps the expanded client sinks in the opt-in path config', async function () {
    if (!binary) this.skip()
    await assertClientSinks(PATH_RULES, '/tmp/yasa-rust-rules-ssrf-path', binary)
  })
})