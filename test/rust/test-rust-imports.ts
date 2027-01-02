import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const RustAnalyzer = require('../../src/engine/analyzer/rust/common/rust-analyzer')
const Config = require('../../src/config')

const FIXTURE = path.resolve(__dirname, 'fixtures/imports')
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
  Config.entryPointMode = 'BOTH'
}

function walk(node: any, out: any[]): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out)
    return
  }
  out.push(node)
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'parent' && key !== 'loc' && key !== '_meta') walk(value, out)
  }
}

describe('RustAnalyzer use import path resolution', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('canonicalizes imported path calls for checker matching', async function () {
    if (!binary) this.skip()
    resetConfig()
    Config.language = 'rust'
    Config.maindir = `${FIXTURE}/`
    Config.maindirPrefix = FIXTURE
    const analyzer = new RustAnalyzer({
      language: 'rust',
      uastSDKPath: binary,
      maindir: FIXTURE,
      noCargoMetadata: true,
      checkerIds: [],
      checkerPackIds: [],
    })
    await analyzer.preProcess(FIXTURE)
    const internals = RustAnalyzer.getRustAnalyzerInternals(analyzer)
    const mainPath = fs.realpathSync(path.join(FIXTURE, 'src/main.rs'))
    const envBinding = internals.moduleScopes.get(mainPath)?.value?.env
    assert.ok(envBinding?.rustImportPath === 'std::env', 'env import placeholder missing')
    const result = await analyzer.symbolInterpret()
    assert.strictEqual(result, true)
    const ast = internals.rustAstParseManager[mainPath]
    const nodes: any[] = []
    walk(ast, nodes)
    const paths = nodes.filter((n) => n.type === 'CallExpression' && n._meta?.rustPath).map((n) => n._meta.rustPath)
    assert.ok(paths.includes('std::env::args'), `env::args not resolved: ${JSON.stringify(paths)}`)
    assert.ok(paths.includes('std::process::Command::new'), `Command::new not resolved: ${JSON.stringify(paths)}`)
    assert.ok(paths.includes('std::process::Command::arg'), `Command::arg not resolved: ${JSON.stringify(paths)}`)
  })
})
