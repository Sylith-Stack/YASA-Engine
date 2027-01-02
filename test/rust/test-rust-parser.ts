import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const Parser = require('../../src/engine/parser/parser')
const RustAnalyzer = require('../../src/engine/analyzer/rust/common/rust-analyzer')
const Config = require('../../src/config')
const { execute } = require('../../src/interface/starter')

const FIXTURE = path.resolve(__dirname, 'fixtures/sample')
const NON_ASCII_FIXTURE = path.resolve(__dirname, 'fixtures/non_ascii.rs')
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
}

describe('Rust Parser + minimal RustAnalyzer', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('parses a Rust project through Engine parser layer', async function () {
    if (!binary) this.skip()
    resetConfig()
    const result = await Parser.parseProject(FIXTURE, {
      language: 'rust',
      uastSDKPath: binary,
      noCargoMetadata: true,
    })
    assert.ok(result, 'parseProject returned null')
    assert.strictEqual(result.language, 'rust')
    assert.strictEqual(result.moduleName, 'sample')
    assert.ok(
      ['dir-scan', 'manifest-fallback'].includes(result.workspace.metadataSource),
      `unexpected metadataSource: ${result.workspace.metadataSource}`
    )
    assert.deepStrictEqual(result.diagnostics, [])
    assert.ok(result.crates.sample, 'missing sample crate')

    const mainPath = fs.realpathSync(path.join(FIXTURE, 'src/main.rs'))
    const entry = result.packageInfo.files[mainPath]
    assert.ok(entry, `missing packageInfo entry for ${mainPath}`)
    assert.strictEqual(entry.packageName, 'sample')
    const cu = entry.node
    assert.strictEqual(cu.type, 'CompileUnit')
    assert.strictEqual(cu.language, 'rust')
    assert.strictEqual(cu.languageVersion, '2021')
    assert.strictEqual(cu._meta.columnUnit, 'unicode_codepoint')
    assert.strictEqual(cu._meta.crateName, 'sample')
    assert.strictEqual(cu.body[0].type, 'PackageDeclaration')
    assert.strictEqual(cu.body[0].packageName.name, 'sample')
    assert.strictEqual(cu.body[0].name, undefined)
  })

  it('parses a single Rust file with codepoint loc columns', function () {
    if (!binary) this.skip()
    resetConfig()
    const file = fs.realpathSync(NON_ASCII_FIXTURE)
    const ast = Parser.parseSingleFile(file, { language: 'rust', uastSDKPath: binary, sourcefile: file })
    assert.strictEqual(ast.type, 'CompileUnit')
    assert.strictEqual(ast.language, 'rust')
    assert.strictEqual(ast.loc.sourcefile, file)
    assert.strictEqual(ast._meta.columnUnit, 'unicode_codepoint')
    assert.strictEqual(ast.body[0].packageName.name, 'crate')

    const nodes: any[] = []
    const walk = (node: any): void => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        node.forEach(walk)
        return
      }
      nodes.push(node)
      for (const [k, v] of Object.entries(node)) {
        if (k !== 'parent' && k !== 'loc' && k !== '_meta') walk(v)
      }
    }
    walk(ast)
    const lit = nodes.find((n) => n.type === 'Literal' && n.value === '中文😀')
    assert.ok(lit, 'missing non-ASCII literal')
    assert.strictEqual(lit.loc.start.column, 13)
    assert.strictEqual(lit.loc.end.column, 18)
    const tIdent = nodes.find((n) => n.type === 'Identifier' && n.name === 't')
    assert.ok(tIdent, 'missing identifier t')
    assert.strictEqual(tIdent.loc.start.column, 24)
  })

  it('preprocesses a Rust project and executes main entrypoint', async function () {
    if (!binary) this.skip()
    resetConfig()
    Config.language = 'rust'
    Config.maindir = `${FIXTURE}/`
    Config.maindirPrefix = FIXTURE
    const options = {
      language: 'rust',
      uastSDKPath: binary,
      maindir: FIXTURE,
      noCargoMetadata: true,
      checkerIds: [],
      checkerPackIds: [],
    }
    const analyzer = new RustAnalyzer(options)
    await analyzer.preProcess(FIXTURE)
    const internals = RustAnalyzer.getRustAnalyzerInternals(analyzer)
    assert.strictEqual(internals.moduleScopes.size, 1)
    const mainPath = fs.realpathSync(path.join(FIXTURE, 'src/main.rs'))
    assert.ok(internals.moduleScopes.get(mainPath), 'missing module scope')
    assert.ok(Array.isArray(analyzer.entryPoints))
    assert.strictEqual(analyzer.entryPoints.length, 1)
    const ep = analyzer.entryPoints[0]
    assert.strictEqual(ep.functionName, 'main')
    assert.strictEqual(ep.attribute, 'RustMain')
    assert.strictEqual(ep.entryPointSymVal?.vtype, 'fclos')
    const mainScope = internals.moduleScopes.get(mainPath)
    assert.ok(mainScope.value.main, 'main function not registered in module scope')
    assert.ok(mainScope.value.build_message, 'build_message not registered in module scope')
    const result = await analyzer.symbolInterpret()
    assert.strictEqual(result, true)
  })

  it('supports --language rust --dumpAST', async function () {
    if (!binary) this.skip()
    resetConfig()
    const dumpPath = path.join(require('os').tmpdir(), `yasa-rust-dump-${process.pid}-${Date.now()}.json`)
    if (fs.existsSync(dumpPath)) fs.unlinkSync(dumpPath)
    await execute(null, [
      path.join(FIXTURE, 'src/main.rs'),
      '--language',
      'rust',
      '--uastSDKPath',
      binary,
      '--dumpAST',
      '--report',
      dumpPath,
    ])
    assert.ok(fs.existsSync(dumpPath), 'dumpAST output missing')
    const text = fs.readFileSync(dumpPath, 'utf8')
    const ast = JSON.parse(text)
    assert.strictEqual(ast.type, 'CompileUnit')
    assert.strictEqual(ast.language, 'rust')
    assert.strictEqual(ast.body[0].type, 'PackageDeclaration')
    assert.strictEqual(ast.body[0].packageName.name, 'crate')
    assert.strictEqual(ast._meta.columnUnit, 'unicode_codepoint')
    fs.unlinkSync(dumpPath)
  })
})
