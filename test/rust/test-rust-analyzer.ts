import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, before } from 'mocha'

const RustAnalyzer = require('../../src/engine/analyzer/rust/common/rust-analyzer')
const Config = require('../../src/config')

const FIXTURE = path.resolve(__dirname, 'fixtures/analyzer')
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
  Config.checkerIds = []
  Config.checkerPackIds = []
  Config.ruleConfigFile = ''
  Config.entryPointMode = 'BOTH'
}

describe('RustAnalyzer type declarations and impl merging', function () {
  this.timeout(0)
  let binary: string | null = null

  before(function () {
    binary = resolveRustBinary()
    if (!binary) this.skip()
  })

  it('merges synthetic impls into struct scopes and records trait impl methods', async function () {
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
    const mainScope = internals.moduleScopes.get(mainPath)
    assert.ok(mainScope, 'missing module scope')

    const fooScope = mainScope.value.Foo
    assert.ok(fooScope, 'Foo type scope missing')
    assert.strictEqual(fooScope.vtype, 'class')
    assert.strictEqual(fooScope.rustKind, 'struct')
    assert.ok(fooScope.value.x, 'Foo.x field missing')
    assert.ok(fooScope.value.name, 'Foo.name field missing')
    assert.ok(fooScope.value.new && fooScope.value.new.vtype === 'fclos', 'Foo::new missing')
    assert.ok(fooScope.value.inherent && fooScope.value.inherent.vtype === 'fclos', 'inherent missing')
    assert.ok(fooScope.value.handle && fooScope.value.handle.vtype === 'fclos', 'trait handle missing')
    assert.strictEqual(fooScope.rustImplDefs.length, 2)
    assert.strictEqual(fooScope.ast.cdef._meta.kind, 'struct')
    assert.strictEqual(fooScope.value.inherent.rustReceiverType, 'Foo')
    assert.strictEqual(fooScope.value.handle.rustTraitPath, 'Handler')
    assert.ok(!Object.keys(mainScope.value).some((key) => key.startsWith('__impl_')))

    const barScope = mainScope.value.Bar
    assert.ok(barScope, 'Bar type scope missing')
    assert.strictEqual(barScope.rustKind, 'struct')
    assert.ok(barScope.value.y, 'Bar.y field missing')
    assert.ok(barScope.value.early && barScope.value.early.vtype === 'fclos', 'early impl before struct missing')
    assert.strictEqual(barScope.rustImplDefs.length, 1)

    const handlerScope = mainScope.value.Handler
    assert.ok(handlerScope, 'Handler trait scope missing')
    assert.strictEqual(handlerScope.rustKind, 'trait')
    assert.ok(handlerScope.value.handle, 'trait handle decl missing')
    assert.ok(handlerScope.value.default_method, 'trait default method missing')

    const traitMethods = internals.traitImpls.get('Foo')?.get('Handler')
    assert.ok(traitMethods, 'traitImpls Foo/Handler mapping missing')
    assert.strictEqual(traitMethods.get('handle'), fooScope.value.handle)

    const eventScope = mainScope.value.Event
    assert.ok(eventScope, 'Event enum scope missing')
    assert.strictEqual(eventScope.rustKind, 'enum')
    assert.ok(eventScope.value.Ping && eventScope.value.Message && eventScope.value.Move)
    assert.strictEqual(eventScope.ast.cdef._meta.variants.length, 3)

    assert.ok(mainScope.value.LIMIT, 'const missing')
    assert.ok(mainScope.value.Alias, 'type alias missing')

    const result = await analyzer.symbolInterpret()
    assert.strictEqual(result, true)
  })
})
