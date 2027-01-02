/* eslint-disable @typescript-eslint/no-require-imports */
const path = require('path')
const { describeEntryPointForLog } = require('../../../../util/entrypoint-metrics')
const Analyzer = require('../../common/analyzer')
const CheckerManager = require('../../common/checker-manager')
const BasicRuleHandler = require('../../../../checker/common/rules-basic-handler')
const Parser = require('../../../parser/parser')
const FileUtil = require('../../../../util/file-util')
const logger = require('../../../../util/logger')(__filename)
const { ErrorCode } = require('../../../../util/error-code')
const Statistics = require('../../../../util/statistics')
const Config = require('../../../../config')
const Scope = require('../../common/scope')
const constValue = require('../../../../util/constant')
const EntryPointConfig = require('../../common/entrypoint/current-entrypoint')
const { handleException } = require('../../common/exception-handler')
const EntryPoint = require('../../common/entrypoint/entrypoint')
const { SymbolValue } = require('../../common/value/symbolic')
const {
  RUST_CALLBACK_METHODS,
  RUST_CONTAINER_WRITE_METHODS,
  RUST_FUNCTION_RETURN_TYPES,
  inferRustPathCallResultType,
  inferRustMethodReturnType,
} = require('./rust-builtins')

const RUST_LIB_PUBLIC_ENTRYPOINT_BUDGET = 50

const {
  valueUtil: {
    ValueUtil: { Scoped, UndefinedValue, VoidValue },
  },
} = require('../../common')

interface RustProjectMeta {
  crates: Record<string, any>
  workspace: any
  diagnostics: any[]
  moduleName: string
}

/**
 * 收集 packageInfo 树中的 CompileUnit 文件条目
 * @param packageInfo - uast4rs 输出的 packageInfo
 * @param out - 输出映射（绝对路径 -> { node, packageName }）
 * @returns {void}
 */
function collectPackageFiles(packageInfo: any, out: Record<string, any>): void {
  if (!packageInfo || typeof packageInfo !== 'object') return
  if (packageInfo.files) {
    for (const [filename, entry] of Object.entries(packageInfo.files)) {
      const node = (entry as any)?.node
      if (node && node.type === 'CompileUnit') {
        out[filename] = { node, packageName: (entry as any)?.packageName || '' }
      }
    }
  }
  if (packageInfo.subs) {
    for (const sub of Object.values(packageInfo.subs)) {
      collectPackageFiles(sub, out)
    }
  }
}

/**
 * Rust 语言分析器（最小实现）
 *
 * 复用 Engine 通用 Analyzer 的指令处理与作用域机制，补充：
 * - uast4rs 项目/单文件输出接入（CompileUnit + crate/module 元数据）
 * - 跨文件模块作用域与精简 `use` 解析
 * - `mod foo { ... }` 内联模块作用域
 * - 入口点采集（仅 main）
 */
class RustAnalyzer extends Analyzer {
  private moduleScopes = new Map<string, any>()

  private modulePathIndex = new Map<string, string>()

  private inlineModuleScopes = new Map<string, any>()

  private typeScopes = new Map<string, any>()

  private traitScopes = new Map<string, any>()

  private traitImpls = new Map<string, Map<string, Map<string, any>>>()

  private rustImportPaths = new Map<string, Map<string, string>>()

  private rustGlobImports = new Map<string, any[]>()

  private rustLibPublicEntryCount = 0

  private rustSelfReceivers: any[] = []

  private rustCallResults = new WeakMap<object, any>()

  private rustAstParseManager: Record<string, any> = {}

  private rustProjectMeta: RustProjectMeta = {
    crates: {},
    workspace: null,
    diagnostics: [],
    moduleName: '',
  }

  /**
   * 构造 Rust 分析器
   * @param options - 分析选项
   */
  constructor(options: any) {
    const checkerManager = new CheckerManager(
      options,
      options.checkerIds,
      options.checkerPackIds,
      options.printers,
      BasicRuleHandler
    )
    super(checkerManager, options)
    this.enableNestedSourceLineIsolation = true
    this.mainEntryPoints = []
  }

  /**
   * 预处理阶段：扫描 Rust 模块并解析
   * @param dir - 项目目录
   */
  async preProcess(dir: any) {
    this.rustLibPublicEntryCount = 0
    await this.scanModules(dir)
  }

  /**
   * 单文件预处理：解析并处理单个 Rust 文件
   * @param source - 源代码内容
   * @param fileName - 文件路径
   */
  preProcess4SingleFile(source: any, fileName: any) {
    this.rustLibPublicEntryCount = 0
    this.fileList = [fileName]
    this.sourceCodeCache.set(fileName, source.split(/\n/))
    const parsed = Parser.parseSingleFile(fileName, { ...this.options, sourcefile: fileName }, this.sourceCodeCache)
    const ast = this.extractSingleAst(parsed)
    if (!ast) {
      handleException(
        null,
        `RustAnalyzer.preProcess4SingleFile: ${fileName} 解析失败`,
        `RustAnalyzer.preProcess4SingleFile: ${fileName} parse error`
      )
      return
    }
    this.rustAstParseManager[fileName] = ast
    const modulePath = ast?._meta?.modulePath
    if (modulePath) this.modulePathIndex.set(modulePath, fileName)
    this.processModule(ast, fileName)
    this.collectEntryPointsForModule(fileName, ast, this.moduleScopes.get(fileName))
  }

  /**
   * 从单文件解析结果中提取 CompileUnit
   * @param parsed - Parser.parseSingleFile 返回值
   * @returns {any} CompileUnit 或 null
   */
  private extractSingleAst(parsed: any): any {
    if (!parsed) return null
    if (parsed.type === 'CompileUnit') return parsed
    if (parsed.packageInfo) {
      const files: Record<string, any> = {}
      collectPackageFiles(parsed.packageInfo, files)
      const first = Object.values(files)[0]
      return first?.node || null
    }
    return null
  }

  /**
   * 扫描并解析 Rust 项目
   * @param dir - 项目目录
   */
  async scanModules(dir: any) {
    const patterns: string[] = ['**/*.rs', '!**/target/**', '!**/vendor/**']
    const modules = FileUtil.loadAllFileTextGlobby(patterns, dir)
    if (modules.length === 0) {
      handleException(
        null,
        'find no target compileUnit of the project: no rust file found in source path',
        'find no target compileUnit of the project: no rust file found in source path'
      )
      process.exitCode = ErrorCode.no_valid_source_file
      return
    }
    this.fileList = modules.map((mod: any) => mod.file)
    for (const mod of modules) {
      this.sourceCodeCache.set(mod.file, mod.content.split(/\n/))
    }

    this.performanceTracker.start('preProcess.parseCode')
    let parsed: any
    try {
      parsed = await Parser.parseProject(dir, this.options, this.sourceCodeCache)
    } finally {
      this.performanceTracker.end('preProcess.parseCode')
    }
    if (!parsed || !parsed.packageInfo) {
      handleException(
        null,
        'RustAnalyzer.scanModules: parseProject 返回空结果',
        'RustAnalyzer.scanModules: parseProject returned null'
      )
      return
    }

    this.rustProjectMeta = {
      crates: parsed.crates || {},
      workspace: parsed.workspace || null,
      diagnostics: Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [],
      moduleName: parsed.moduleName || '',
    }

    const entries: Record<string, any> = {}
    collectPackageFiles(parsed.packageInfo, entries)
    for (const [filename, entry] of Object.entries(entries)) {
      const ast = entry.node
      this.rustAstParseManager[filename] = ast
      const meta = ast?._meta || {}
      if (meta.modulePath) this.modulePathIndex.set(meta.modulePath, filename)
    }

    this.performanceTracker.start('preProcess.processModule')
    this.callSummarySessions[0].beginForLanguage('Rust')
    try {
      for (const filename of Object.keys(this.rustAstParseManager)) {
        const ast = this.rustAstParseManager[filename]
        if (ast) this.processModule(ast, filename)
      }
      for (const filename of Object.keys(this.rustAstParseManager)) {
        const ast = this.rustAstParseManager[filename]
        this.collectEntryPointsForModule(filename, ast, this.moduleScopes.get(filename))
      }
    } finally {
      this.callSummarySessions[0].finish()
      this.performanceTracker.end('preProcess.processModule')
    }
  }

  /**
   * 初始化模块作用域
   * @param node - CompileUnit 节点
   * @param file - 文件路径
   * @returns {any} 模块闭包
   */
  initModuleScope(node: any, file: any): any {
    if (!file) return undefined
    const meta = node?._meta || {}
    const modulePath =
      meta.modulePath ||
      (Config.maindirPrefix && file.startsWith(Config.maindirPrefix)
        ? file.substring(Config.maindirPrefix.length).replace(/\.rs$/, '').replace(/\//g, '::')
        : path.basename(file, '.rs'))
    const modClos = new Scoped('<global>', {
      sid: modulePath,
      parent: this.topScope,
      decls: {},
      ast: node,
    })
    modClos.ast.fdef = node
    modClos._this = modClos
    modClos.rustModulePath = modulePath
    modClos.rustCrateName = meta.crateName || ''
    modClos.rustFileMeta = meta
    return modClos
  }

  /**
   * 处理模块 AST
   * @param ast - CompileUnit 节点
   * @param filename - 文件路径
   * @returns {any} 模块闭包
   */
  processModule(ast: any, filename: any) {
    if (!ast) {
      Statistics.fileIssues[filename] = 'Parsing Error'
      handleException(
        null,
        `RustAnalyzer.processModule: ${filename} 解析失败`,
        `Error occurred in RustAnalyzer.processModule: ${filename} parse error`
      )
      return undefined
    }
    if (ast.type !== 'CompileUnit') {
      handleException(
        null,
        `RustAnalyzer.processModule: expected CompileUnit, got ${ast.type}`,
        `RustAnalyzer.processModule: expected CompileUnit, got ${ast.type}`
      )
      return undefined
    }
    if (this.moduleScopes.has(filename)) {
      return this.moduleScopes.get(filename)
    }
    const modClos = this.initModuleScope(ast, filename)
    this.topScope.context.modules.members.set(filename, modClos)
    this.moduleScopes.set(filename, modClos)
    this.fileManager[filename] = { uuid: modClos.uuid, astNode: ast }
    this.processModuleDirect(ast, filename, modClos)
    return modClos
  }

  /**
   * 直接处理模块
   * @param node - CompileUnit 节点
   * @param filename - 文件路径
   * @param modClos - 模块闭包
   * @returns {any} 模块闭包
   */
  processModuleDirect(node: any, filename: any, modClos: any) {
    if (!node || node.type !== 'CompileUnit') {
      handleException(
        null,
        `RustAnalyzer.processModuleDirect: node type should be CompileUnit, but ${node?.type}`,
        `RustAnalyzer.processModuleDirect: node type should be CompileUnit, but ${node?.type}`
      )
      return undefined
    }
    modClos = modClos || this.initModuleScope(node, filename)
    this.entry_fclos = modClos
    this.thisFClos = modClos
    const state = this.initState(modClos)
    this.processInstruction(modClos, node, state)
    if (this.checkerManager && this.checkerManager.checkAtEndOfCompileUnit) {
      this.checkerManager.checkAtEndOfCompileUnit(this, null, null, state, null)
    }
    return modClos
  }

  /**
   * 预处理阶段跳过 synthetic impl，避免创建与目标类型冲突的独立类作用域
   * @param scope - 当前作用域
   * @param cdef - ClassDefinition 节点
   * @param state - 分析状态
   * @returns {any} 类作用域或 UndefinedValue
   */
  preProcessClassDefinition(scope: any, cdef: any, state: any): any {
    if (cdef?._meta?.kind === 'impl') {
      return new UndefinedValue()
    }
    return super.preProcessClassDefinition(scope, cdef, state)
  }

  /**
   * 注册 Rust 类型作用域索引
   * @param scope - 所属模块作用域
   * @param name - 类型名
   * @param cscope - 类型类作用域
   * @param meta - ClassDefinition 元数据
   * @returns {void}
   */
  private registerRustTypeScope(scope: any, name: string, cscope: any, meta: any): void {
    const modulePath = String(scope?.rustModulePath || scope?.sid || '')
    const full = modulePath ? `${modulePath}::${name}` : name
    this.typeScopes.set(full, cscope)
    this.typeScopes.set(name, cscope)
    if (meta?.kind === 'trait') {
      this.traitScopes.set(full, cscope)
      this.traitScopes.set(name, cscope)
    }
  }

  /**
   * 查找或创建 impl 目标类型的作用域
   * @param scope - 当前作用域
   * @param targetType - canonical 类型路径
   * @param simpleName - 类型名末段
   * @returns {any} 目标类型类作用域
   */
  private findRustTypeScope(scope: any, targetType: string, simpleName: string): any {
    const normalized = targetType.replace(/^::/, '')
    const candidates = [normalized, normalized.replace(/^crate::/, ''), normalized.replace(/^self::/, ''), simpleName]
    for (const candidate of candidates) {
      const found = this.typeScopes.get(candidate)
      if (found) return found
    }
    let current = scope
    while (current) {
      const candidate = current.value?.[simpleName]
      if (candidate && candidate.vtype === 'class') {
        this.registerRustTypeScope(scope, simpleName, candidate, { kind: candidate.rustKind })
        return candidate
      }
      if (!current.parent || current.parent === current) break
      current = current.parent
    }
    const placeholder = Scope.createSubScope(simpleName, scope, 'class')
    placeholder.rustKind = 'impl-target'
    placeholder.rustPendingType = true
    placeholder.rustImplDefs = []
    placeholder._this = placeholder
    this.registerRustTypeScope(scope, simpleName, placeholder, { kind: 'impl-target' })
    return placeholder
  }

  /**
   * 给 impl 方法绑定 receiver/type/trait 元数据
   * @param targetScope - 目标类型作用域
   * @param targetType - 目标类型路径
   * @param traitPath - trait 路径
   * @param methodName - 方法名
   * @returns {any} 方法闭包
   */
  private attachRustMethod(targetScope: any, targetType: string, traitPath: string, methodName: string): any {
    const fclos = targetScope.value?.[methodName]
    if (!fclos || typeof fclos !== 'object') return undefined
    fclos._this = targetScope
    fclos.rustReceiverType = targetType
    fclos.rustImplType = targetType
    if (traitPath) fclos.rustTraitPath = traitPath
    return fclos
  }

  /**
   * 记录 trait impl 方法映射
   * @param targetType - 目标类型路径
   * @param traitPath - trait 路径
   * @param methodNames - 方法名列表
   * @param targetScope - 目标类型作用域
   * @returns {void}
   */
  private recordRustTraitImpl(targetType: string, traitPath: string, methodNames: string[], targetScope: any): void {
    let typeMap = this.traitImpls.get(targetType)
    if (!typeMap) {
      typeMap = new Map()
      this.traitImpls.set(targetType, typeMap)
    }
    let traitMap = typeMap.get(traitPath)
    if (!traitMap) {
      traitMap = new Map()
      typeMap.set(traitPath, traitMap)
    }
    for (const name of methodNames) {
      const fclos = targetScope.value?.[name]
      if (fclos) traitMap.set(name, fclos)
    }
  }

  /**
   * 将 trait 默认方法合并到目标类型作用域
   * @param targetScope - 目标类型作用域
   * @param traitPath - trait 路径
   * @param traitMap - trait 方法映射
   * @returns {void}
   */
  private mergeRustTraitDefaults(targetScope: any, traitPath: string, traitMap: Map<string, any>): void {
    const traitScope = this.traitScopes.get(traitPath)
    if (!traitScope || traitScope === targetScope) return
    for (const name of Object.keys(traitScope.value || {})) {
      if (targetScope.value[name]) continue
      const source = traitScope.value[name]
      const fdef = source?.ast?.fdef || source?.ast?.node
      if (source?.vtype === 'fclos' && fdef?._meta?.hasDefaultBody) {
        targetScope.value[name] = source
        source._this = targetScope
        traitMap.set(name, source)
      }
    }
  }

  /**
   * 将 impl 块合并到目标类型作用域，保留结构体字段与 cdef 元数据
   * @param scope - 当前作用域
   * @param cdef - synthetic impl ClassDefinition 节点
   * @param state - 分析状态
   * @returns {any} 目标类型类作用域
   */
  /**
   * 将 impl 块合并到目标类型作用域，保留结构体字段与 cdef 元数据
   * @param scope - 当前作用域
   * @param cdef - synthetic impl ClassDefinition 节点
   * @param state - 分析状态
   * @returns {any} 目标类型类作用域
   */
  private processRustImpl(scope: any, cdef: any, state: any): any {
    const meta = cdef?._meta || {}
    const targetType = String(meta.targetType || cdef?.id?.name || '__unknown_type__')
    const simpleName = targetType.split('::').filter(Boolean).pop() || targetType
    const targetScope = this.findRustTypeScope(scope, targetType, simpleName)
    if (!Array.isArray(targetScope.rustImplDefs)) targetScope.rustImplDefs = []
    targetScope.rustImplDefs.push(cdef)
    const traitPath = meta.traitPath ? String(meta.traitPath) : ''

    const oldThisFClos = this.thisFClos
    this.entry_fclos = targetScope
    this.thisFClos = targetScope
    this.processInstruction(targetScope, cdef.body, state)

    const methodNames: string[] = (cdef.body || [])
      .filter((item: any) => item?.type === 'FunctionDefinition' && item?.id?.name)
      .map((item: any) => item.id.name)
    for (const name of methodNames) {
      this.attachRustMethod(targetScope, targetType, traitPath, name)
    }
    if (traitPath) {
      this.recordRustTraitImpl(targetType, traitPath, methodNames, targetScope)
      const traitMap = this.traitImpls.get(targetType)?.get(traitPath)
      if (traitMap) this.mergeRustTraitDefaults(targetScope, traitPath, traitMap)
    }
    this.bindRustScopeThis(targetScope)
    this.thisFClos = oldThisFClos
    return targetScope
  }

  /**
   * 为目标类型作用域内的成员绑定 _this
   * @param targetScope - 目标类型作用域
   * @returns {void}
   */
  private bindRustScopeThis(targetScope: any): void {
    for (const key of Object.keys(targetScope.value || {})) {
      const value = targetScope.value[key]
      if (value && typeof value === 'object' && !value._this) value._this = targetScope
    }
    targetScope._this = targetScope
  }

  /**
   * 处理 Rust ClassDefinition：普通类型建类作用域，impl 合并到目标类型
   * @param scope - 当前作用域
   * @param cdef - ClassDefinition 节点
   * @param state - 分析状态
   * @returns {any} 类作用域
   */
  processClassDefinition(scope: any, cdef: any, state: any): any {
    const meta = cdef?._meta || {}
    if (meta.kind === 'impl') {
      return this.processRustImpl(scope, cdef, state)
    }
    const name = cdef?.id?.name
    if (!name) return new UndefinedValue()
    const cscope = Scope.createSubScope(name, scope, 'class')
    cscope.rustKind = meta.kind || 'class'
    cscope.rustClassDef = cdef
    if (!Array.isArray(cscope.rustImplDefs)) cscope.rustImplDefs = []
    cscope.ast = cdef
    cscope.ast.fdef = cdef
    cscope.ast.cdef = cdef
    cscope.modifier = cscope.modifier || {}
    cscope.inits = cscope.inits || new Set()
    if (!cscope.fdata) cscope.fdata = {}
    if (typeof (this as any).resolveClassInheritance === 'function') {
      ;(this as any).resolveClassInheritance(cscope, state)
    }
    this.registerRustTypeScope(scope, name, cscope, meta)
    const oldThisFClos = this.thisFClos
    this.entry_fclos = cscope
    this.thisFClos = cscope
    this.processInstruction(cscope, cdef.body, state)
    for (const key of Object.keys(cscope.value || {})) {
      const value = cscope.value[key]
      if (value && typeof value === 'object') value._this = cscope
    }
    cscope._this = cscope
    this.thisFClos = oldThisFClos
    return cscope
  }

  /**
   * 处理内联模块 `mod foo { ... }`，普通块语句走基类实现
   * @param scope - 当前作用域
   * @param node - ScopedStatement 节点
   * @param state - 分析状态
   * @returns {any} VoidValue
   */
  processScopedStatement(scope: any, node: any, state: any): any {
    const meta = node?._meta
    if (!meta?.isModule) {
      return super.processScopedStatement(scope, node, state)
    }
    const name =
      node.id?.name ||
      String(meta.modulePath || '<module>')
        .split('::')
        .pop()
    const modulePath = meta.modulePath || `${scope.rustModulePath || scope.sid}::${name}`
    if (meta.external) {
      const resolved = meta.resolvedFile
      if (resolved && this.rustAstParseManager[resolved]) {
        const target = this.ensureModuleProcessed(resolved)
        if (target) scope.value[name] = target
      }
      return new VoidValue()
    }
    const modScope = Scope.createSubScope(name, scope, 'scope')
    modScope.rustModulePath = modulePath
    this.inlineModuleScopes.set(modulePath, modScope)
    const oldThisFClos = this.thisFClos
    this.thisFClos = modScope
    const body = Array.isArray(node.body) ? node.body : []
    for (const child of body) {
      this.processInstruction(modScope, child, state)
    }
    this.thisFClos = oldThisFClos
    return new VoidValue()
  }

  /**
   * 处理 PackageDeclaration（注册模块元数据）
   * @param scope - 当前作用域
   * @param node - PackageDeclaration 节点
   * @returns {any} UndefinedValue
   */
  processPackageDeclaration(scope: any, node: any): any {
    const packageName = node?.packageName?.name
    if (scope && packageName) {
      scope.rustPackageDeclaration = packageName
      scope.rustPackageMeta = node._meta || {}
    }
    return new VoidValue()
  }

  /**
   * 确保目标文件模块已处理
   * @param filename - 文件路径
   * @returns {any} 模块闭包
   */
  private ensureModuleProcessed(filename: string): any {
    if (this.moduleScopes.has(filename)) return this.moduleScopes.get(filename)
    const ast = this.rustAstParseManager[filename]
    if (ast) return this.processModule(ast, filename)
    return undefined
  }

  /**
   * 把 `crate::` 前缀补全为当前 crate 根模块路径
   * @param modulePath - 原始模块路径
   * @param node - ImportExpression 节点
   * @returns {string} 规范化后的模块路径
   */
  private normalizeModulePath(modulePath: string, node: any): string {
    const targetPath = modulePath.replace(/^::/, '')
    if (!targetPath.startsWith('crate::')) return targetPath
    const sourceFile = node?.loc?.sourcefile
    const currentMeta = sourceFile ? this.rustAstParseManager[sourceFile]?._meta : null
    const crateRoot = String(currentMeta?.modulePath || '').split('::')[0]
    return `${crateRoot}${targetPath.substring('crate'.length)}`
  }

  /**
   * 从父作用域按剩余 path 段向下查找子作用域
   * @param scope - 起始作用域
   * @param segments - 剩余段
   * @returns {any} 目标作用域或 null
   */
  private descendModuleScope(scope: any, segments: string[]): any {
    let current = scope
    for (const seg of segments) {
      current = current?.value?.[seg] || (current?.members?.get ? current.members.get(seg) : undefined)
      if (!current) return null
    }
    return current || null
  }

  /**
   * 按完整模块路径查找模块作用域
   * @param targetPath - 规范模块路径
   * @returns {any} 模块作用域或 null
   */
  private tryResolveRustModuleScopePath(targetPath: string): any {
    if (!targetPath) return null
    if (this.inlineModuleScopes.has(targetPath)) return this.inlineModuleScopes.get(targetPath)
    const file = this.modulePathIndex.get(targetPath)
    if (file) {
      const scope = this.ensureModuleProcessed(file)
      if (scope) return scope
    }
    const parts = targetPath.split('::')
    for (let i = parts.length; i > 0; i--) {
      const prefix = parts.slice(0, i).join('::')
      let scope: any = this.inlineModuleScopes.get(prefix)
      if (!scope) {
        const targetFile = this.modulePathIndex.get(prefix)
        if (targetFile) scope = this.ensureModuleProcessed(targetFile)
      }
      if (scope) {
        const resolved = this.descendModuleScope(scope, parts.slice(i))
        if (resolved) return resolved
      }
    }
    return null
  }

  /**
   * 生成相对/父模块 use 路径的候选规范路径
   * @param targetPath - normalizeModulePath 后的路径
   * @param node - ImportExpression 节点
   * @returns {string[]} 候选模块路径
   */
  private buildRustModulePathCandidates(targetPath: string, node: any): string[] {
    const candidates = [targetPath]
    const current = this.getRustModulePathForNode(node)
    if (!current) return candidates
    const currentParts = current.split('::').filter(Boolean)
    if (targetPath.startsWith('super::')) {
      const rest = targetPath.split('::').filter((part) => part !== 'super')
      const parent = currentParts.slice(0, -1)
      candidates.push([...parent, ...rest].join('::'))
    } else if (targetPath.startsWith('self::')) {
      const rest = targetPath.split('::').filter((part) => part !== 'self')
      candidates.push([...currentParts, ...rest].join('::'))
    } else if (!targetPath.includes('::') || !this.inlineModuleScopes.has(targetPath.split('::')[0])) {
      for (let i = currentParts.length; i > 0; i--) {
        candidates.push([...currentParts.slice(0, i), targetPath].join('::'))
      }
    }
    return Array.from(new Set(candidates))
  }

  /**
   * 解析 Rust `use` / `mod` 导入目标模块作用域
   * @param modulePath - `from` 路径（如 core_lib::config）
   * @param node - ImportExpression 节点
   * @returns {any} 目标作用域或 null
   */
  private resolveRustModuleScope(modulePath: string, node: any): any {
    const targetPath = this.normalizeModulePath(modulePath, node)
    if (!targetPath) return null
    for (const candidate of this.buildRustModulePathCandidates(targetPath, node)) {
      const resolved = this.tryResolveRustModuleScopePath(candidate)
      if (resolved) return resolved
    }
    return null
  }

  /**
   * 精简 Rust `use` / `mod` 导入解析
   * @param scope - 当前作用域
   * @param node - ImportExpression 节点
   * @returns {any} 导入值
   */
  processImportDirect(scope: any, node: any): any {
    const fromValue = node?.from?.value
    const from = typeof fromValue === 'string' ? fromValue : ''
    const importedName = node?.imported?.name || node?.local?.name
    if (!from || !importedName) {
      return new UndefinedValue()
    }
    const localName = node?.local?.name || importedName
    const importPath = `${from}::${importedName}`
    this.recordRustImportPath(node?.loc?.sourcefile, localName, importPath)
    const targetScope = this.resolveRustModuleScope(from, node)
    if (!targetScope) {
      return this.createRustImportPlaceholder(importedName, importPath)
    }
    if (importedName === '*') {
      if (targetScope) this.recordRustGlobImport(node?.loc?.sourcefile, targetScope)
      return targetScope
    }
    const imported =
      targetScope.value?.[importedName] ||
      (targetScope.members?.get ? targetScope.members.get(importedName) : undefined)
    if (imported) return imported
    return this.createRustImportPlaceholder(importedName, importPath)
  }

  /**
   * 记录文件级 import 别名 -> 规范路径
   * @param sourcefile - 源文件路径
   * @param localName - 本地别名
   * @param importPath - 规范导入路径
   * @returns {void}
   */
  private recordRustImportPath(sourcefile: string | undefined, localName: string, importPath: string): void {
    if (!sourcefile || !localName || !importPath) return
    let map = this.rustImportPaths.get(sourcefile)
    if (!map) {
      map = new Map()
      this.rustImportPaths.set(sourcefile, map)
    }
    map.set(localName, importPath)
  }

  /**
   * 记录文件级 glob import 目标模块作用域
   * @param sourcefile - 源文件路径
   * @param targetScope - 被导入模块作用域
   * @returns {void}
   */
  private recordRustGlobImport(sourcefile: string | undefined, targetScope: any): void {
    if (!sourcefile || !targetScope) return
    const list = this.rustGlobImports.get(sourcefile) || []
    if (!list.includes(targetScope)) list.push(targetScope)
    this.rustGlobImports.set(sourcefile, list)
  }

  /**
   * 在文件 glob import 模块中查找符号
   * @param sourcefile - 源文件路径
   * @param name - 符号名
   * @returns {any} 符号值
   */
  private findRustGlobSymbol(sourcefile: string | undefined, name: string): any {
    if (!sourcefile || !name) return undefined
    const scopes = this.rustGlobImports.get(sourcefile) || []
    for (const scope of scopes) {
      const value = scope?.value?.[name] || scope?.members?.get?.(name)
      if (value) return value
    }
    return undefined
  }

  /**
   * 构造未解析外部导入的路径占位值
   * @param localName - 本地标识符名
   * @param importPath - 规范导入路径
   * @returns {any} SymbolValue 占位
   */
  private createRustImportPlaceholder(localName: string, importPath: string): any {
    const value = new SymbolValue('', { sid: localName })
    value.rustPath = importPath
    value.rustImportPath = importPath
    return value
  }

  /**
   * 解析 Rust 导入别名为完整路径
   * @param scope - 当前作用域
   * @param rustPath - 原始点分/双冒号路径
   * @param sourcefile - 源码文件路径（用于文件级 import 映射）
   * @returns {string} 解析后的路径（无法解析时返回原路径）
   */
  private resolveRustImportPath(scope: any, rustPath: string, sourcefile?: string): string {
    if (!rustPath) return rustPath
    const separator = rustPath.includes('::') ? '::' : '.'
    const parts = rustPath.split(separator)
    const first = parts[0]
    const fileImports = sourcefile ? this.rustImportPaths.get(sourcefile) : undefined
    const mapped = fileImports?.get(first)
    if (mapped) {
      const rest = parts.slice(1)
      return rest.length > 0 ? `${mapped}${separator}${rest.join(separator)}` : mapped
    }
    let current = scope
    while (current) {
      const binding = current.value?.[first]
      const importPath = binding?.rustImportPath || binding?.rustPath
      if (typeof importPath === 'string' && importPath) {
        const rest = parts.slice(1)
        return rest.length > 0 ? `${importPath}${separator}${rest.join(separator)}` : importPath
      }
      if (!current.parent || current.parent === current) break
      current = current.parent
    }
    return rustPath
  }

  /**
   * 解析方法调用 receiver 的类型路径
   * @param expression - receiver 表达式
   * @param sourcefile - 源码文件路径
   * @returns {string} receiver 类型路径
   */
  private resolveRustMemberReceiver(expression: any, sourcefile?: string): string {
    const meta = expression._meta || {}
    if (typeof meta.rustPath === 'string' && meta.rustPath) {
      return this.resolveRustImportPath(undefined, meta.rustPath, sourcefile)
    }
    const objectPath = this.resolveRustReceiverPath(expression.object, sourcefile)
    const prop = expression.property?.name
    return objectPath && prop ? `${objectPath}::${prop}` : objectPath
  }

  /**
   * 解析方法调用 receiver 的类型路径
   * @param expression - receiver 表达式
   * @param sourcefile - 源码文件路径
   * @returns {string} receiver 类型路径
   */
  private resolveRustReceiverPath(expression: any, sourcefile?: string): string {
    if (!expression || typeof expression !== 'object') return ''
    if (expression.type === 'Identifier') {
      const fileImports = sourcefile ? this.rustImportPaths.get(sourcefile) : undefined
      return fileImports?.get(expression.name) || ''
    }
    if (expression.type === 'MemberAccess') {
      return this.resolveRustMemberReceiver(expression, sourcefile)
    }
    if (expression.type !== 'CallExpression') return ''
    const meta = expression._meta || {}
    if (typeof meta.rustPath === 'string' && meta.rustPath) {
      const full = this.resolveRustImportPath(undefined, meta.rustPath, sourcefile)
      const parts = full.split('::')
      return parts.length > 1 ? parts.slice(0, -1).join('::') : full
    }
    if (meta.isMethodCall && meta.rustMethod) {
      return this.resolveRustReceiverPath(expression.callee?.object, sourcefile)
    }
    return ''
  }

  /**
   * 解析 Rust 路径根标识符（super/crate/self）到模块作用域
   * @param node - Identifier 节点
   * @returns {string} 当前节点所属模块路径
   */
  private getRustModulePathForNode(node: any): string {
    const sourcefile = node?.loc?.sourcefile
    const ast = sourcefile ? this.rustAstParseManager[sourcefile] : undefined
    return String(ast?._meta?.modulePath || '')
  }

  /**
   * 按模块路径查找已建立的作用域
   * @param modulePath - 规范模块路径
   * @returns {any} 模块作用域或 undefined
   */
  private findRustModuleScope(modulePath: string): any {
    if (!modulePath) return undefined
    if (this.inlineModuleScopes.has(modulePath)) return this.inlineModuleScopes.get(modulePath)
    const file = this.modulePathIndex.get(modulePath)
    if (file) return this.ensureModuleProcessed(file)
    for (const candidate of this.moduleScopes.values()) {
      if (candidate?.rustModulePath === modulePath) return candidate
    }
    for (const candidate of this.inlineModuleScopes.values()) {
      if (candidate?.rustModulePath === modulePath) return candidate
    }
    return undefined
  }

  /**
   * 计算 super/crate/self 对应的模块作用域
   * @param scope - 当前作用域
   * @param node - 路径根 Identifier 节点
   * @param name - super/crate/self
   * @returns {any} 目标模块作用域
   */
  private resolveRustPathRoot(scope: any, node: any, name: string): any {
    const modulePath = this.getRustModulePathForNode(node)
    if (!modulePath) {
      return name === 'self' ? scope : undefined
    }
    if (name === 'self') {
      return this.findRustModuleScope(modulePath) || this.moduleScopes.get(node?.loc?.sourcefile)
    }
    if (name === 'super') {
      const parts = modulePath.split('::')
      if (parts.length <= 1) return undefined
      return this.findRustModuleScope(parts.slice(0, -1).join('::'))
    }
    return this.findRustModuleScope(modulePath.split('::')[0])
  }

  /**
   * 从类型 AST 提取并规范化 canonical 类型路径
   * @param typeNode - 类型节点
   * @param sourcefile - 源码文件路径
   * @returns {string} canonical 类型路径
   */
  private extractRustTypePath(typeNode: any, sourcefile?: string): string {
    if (!typeNode || typeof typeNode !== 'object') return ''
    const nodeType = typeNode.type
    if (nodeType === 'PointerType' || nodeType === 'ReferenceType') {
      return this.extractRustTypePath(typeNode.element, sourcefile)
    }
    if (nodeType === 'DynamicType') {
      const bounds = typeNode._meta?.bounds
      if (typeof bounds === 'string') {
        const firstBound = bounds
          .split('+')
          .map((item) => item.trim().replace(/^\?/, ''))
          .find((item) => item && !item.includes('Sized'))
        if (firstBound) return this.resolveRustImportPath(undefined, firstBound, sourcefile)
      }
      return ''
    }
    const rawPath = String(typeNode._meta?.rustPath || typeNode.id?.name || '')
    if (!rawPath) return ''
    const parts = rawPath.split('::').filter(Boolean)
    const simpleName = parts[parts.length - 1] || ''
    if (
      ['Arc', 'Box', 'Rc', 'RefCell', 'Mutex', 'RwLock', 'Option', 'Result'].includes(simpleName) &&
      Array.isArray(typeNode.typeArguments) &&
      typeNode.typeArguments.length > 0
    ) {
      return this.extractRustTypePath(typeNode.typeArguments[0], sourcefile)
    }
    return this.resolveRustImportPath(undefined, rawPath, sourcefile)
  }

  /**
   * 读取 Rust 标识符变量的当前值
   * @param scope - 当前作用域
   * @param expression - Identifier 表达式
   * @param state - 分析状态
   * @returns {any} 变量值
   */
  private lookupRustExpressionValue(scope: any, expression: any, state: any): any {
    if (!scope || !expression || expression.type !== 'Identifier') return undefined
    try {
      return this.getMemberValueNoCreate(scope, expression, state)
    } catch (e) {
      return undefined
    }
  }

  /**
   * 从模块/类型作用域查找函数闭包
   * @param sourcefile - 源码文件路径
   * @param functionName - 函数名
   * @returns {any} 函数闭包
   */
  private findRustFunctionFclos(sourcefile: string | undefined, functionName: string): any {
    if (!functionName) return undefined
    if (sourcefile) {
      const modScope = this.moduleScopes.get(sourcefile)
      const direct = modScope?.value?.[functionName] || modScope?.members?.get?.(functionName)
      if (direct?.vtype === 'fclos') return direct
    }
    for (const modScope of this.moduleScopes.values()) {
      const direct = modScope?.value?.[functionName] || modScope?.members?.get?.(functionName)
      if (direct?.vtype === 'fclos') return direct
    }
    return undefined
  }

  /**
   * 判断是否为智能指针包装类型构造调用
   * @param ownerName - 类型名
   * @param methodName - 方法名
   * @returns {boolean} 是否为智能指针构造
   */
  private isRustSmartPointerConstructor(ownerName: string, methodName: string): boolean {
    return (
      ['Box', 'Arc', 'Rc', 'Mutex', 'RwLock', 'RefCell'].includes(ownerName) &&
      ['new', 'from', 'default'].includes(methodName)
    )
  }

  /**
   * 推断路径调用返回类型（含智能指针内部类型解包）
   * @param scope - 当前作用域
   * @param expression - CallExpression 节点
   * @param sourcefile - 源码文件路径
   * @param state - 分析状态
   * @param resolvedPath - 已解析 import 别名的调用路径
   * @returns {string} 返回类型路径
   */
  private inferRustPathCallType(
    scope: any,
    expression: any,
    sourcefile: string | undefined,
    state: any,
    resolvedPath: string
  ): string {
    const knownReturnType = RUST_FUNCTION_RETURN_TYPES[resolvedPath]
    if (knownReturnType) return knownReturnType
    const pathType = inferRustPathCallResultType(resolvedPath)
    const separator = resolvedPath.includes('::') ? '::' : '.'
    const parts = resolvedPath.split(separator).filter(Boolean)
    if (pathType) {
      const ownerName = parts[parts.length - 2] || ''
      const methodName = parts[parts.length - 1] || ''
      if (this.isRustSmartPointerConstructor(ownerName, methodName)) {
        const firstArg = expression.arguments?.[0]
        const innerType = firstArg ? this.inferRustExpressionType(scope, firstArg, sourcefile, state) : ''
        if (innerType) return innerType
      }
      return pathType
    }
    if (parts.length === 1) {
      const typeScope = this.resolveRustTypeScopeByName(parts[0], sourcefile)
      if (typeScope?.rustClassDef?._meta?.isTupleStruct) return typeScope.sid || parts[0]
      const fclos = this.findRustFunctionFclos(sourcefile, parts[0])
      if (fclos?.rustReturnType) return fclos.rustReturnType
    }
    return ''
  }

  /**
   * 推断 Rust 工具/构造函数的返回类型路径
   * @param scope - 当前作用域
   * @param expression - CallExpression 节点
   * @param sourcefile - 源码文件路径
   * @param state - 分析状态
   * @returns {string} 类型路径
   */
  private inferRustCallResultType(scope: any, expression: any, sourcefile: string | undefined, state: any): string {
    const meta = expression?._meta || {}
    if (meta.isMethodCall && meta.rustMethod) {
      const receiverType = this.inferRustExpressionType(scope, expression.callee?.object, sourcefile, state)
      if (receiverType) {
        const methodType = inferRustMethodReturnType(receiverType, meta.rustMethod)
        if (methodType) return methodType
      }
    }
    if (typeof meta.rustPath === 'string' && meta.rustPath) {
      const resolvedPath = this.resolveRustImportPath(undefined, meta.rustPath, sourcefile)
      return this.inferRustPathCallType(scope, expression, sourcefile, state, resolvedPath)
    }
    return ''
  }

  /**
   * 沿作用域链查找局部变量记录的类型路径
   * @param scope - 当前作用域
   * @param name - 变量名
   * @returns {string} 类型路径
   */
  private lookupRustLocalType(scope: any, name: string): string {
    let current = scope
    while (current) {
      const types = current.rustLocalTypes
      if (types && typeof types.get === 'function') {
        const found = types.get(name)
        if (typeof found === 'string' && found) return found
      }
      if (!current.parent || current.parent === current) break
      current = current.parent
    }
    return ''
  }

  /**
   * 在 AST 子树中查找可推断类型的调用/类型声明
   * @param node - AST 节点
   * @param sourcefile - 源码文件路径
   * @param depth - 递归深度
   * @returns {string} 类型路径
   */
  private inferRustTypeFromAst(node: any, sourcefile?: string, depth = 0): string {
    if (!node || typeof node !== 'object' || depth > 8) return ''
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = this.inferRustTypeFromAst(item, sourcefile, depth + 1)
        if (found) return found
      }
      return ''
    }
    if (node.type === 'CallExpression') {
      const direct = this.inferRustCallResultType(undefined, node, sourcefile, undefined)
      if (direct) return direct
      // `?` / try desugaring wraps the real call in an internal helper call.
      // Descend only into that wrapped call; never guess a variable's type from
      // arbitrary nested call arguments (e.g. `ureq::builder().timeout(Duration::from_secs(2))`
      // must not infer the receiver as `std::time::Duration`).
      if (node.callee?.type === 'Identifier' && node.callee.name === '__rust_try') {
        const inner = node.arguments?.[0]
        return inner ? this.inferRustTypeFromAst(inner, sourcefile, depth + 1) : ''
      }
      return ''
    }
    if (node.varType) {
      const declared = this.extractRustTypePath(node.varType, sourcefile)
      if (declared) return declared
    }
    const keys = ['init', 'expression', 'expressions', 'body', 'consequent', 'alternative', 'cases']
    for (const key of keys) {
      const child = node[key]
      if (!child) continue
      const found = this.inferRustTypeFromAst(child, sourcefile, depth + 1)
      if (found) return found
    }
    return ''
  }

  /**
   * 在变量声明时记录局部变量类型，并补充返回值类型元信息
   * @param scope - 当前作用域
   * @param node - VariableDeclaration 节点
   * @param state - 分析状态
   * @returns {any} 初始化值
   */
  processVariableDeclaration(scope: any, node: any, state: any): any {
    const result = super.processVariableDeclaration(scope, node, state)
    const name = node?.id?.name
    if (!name || scope?.rustModulePath || node?._meta?.isUse) return result
    const sourcefile = node?.loc?.sourcefile
    const typePath =
      (typeof result?.rustTypePath === 'string' && result.rustTypePath) ||
      this.inferRustExpressionType(scope, node?.init, sourcefile, state) ||
      this.extractRustTypePath(node?.varType, sourcefile) ||
      this.inferRustTypeFromAst(node?.init, sourcefile)
    if (!typePath) return result
    if (!scope.rustLocalTypes) scope.rustLocalTypes = new Map()
    scope.rustLocalTypes.set(name, typePath)
    if (result && typeof result === 'object' && !result.rustTypePath) result.rustTypePath = typePath
    return result
  }

  /**
   * 推断标识符表达式的类型路径
   * @param scope - 当前作用域
   * @param expression - Identifier 节点
   * @param sourcefile - 源码文件路径
   * @param state - 分析状态
   * @returns {string} 类型路径
   */
  private inferRustIdentifierType(scope: any, expression: any, sourcefile?: string, state?: any): string {
    const value = this.lookupRustExpressionValue(scope, expression, state)
    if (typeof value?.rustTypePath === 'string' && value.rustTypePath) return value.rustTypePath
    const localType = this.lookupRustLocalType(scope, expression.name)
    if (localType) return localType
    const fileImports = sourcefile ? this.rustImportPaths.get(sourcefile) : undefined
    return fileImports?.get(expression.name) || ''
  }

  /**
   * 推断 Rust 表达式结果类型路径
   * @param scope - 当前作用域
   * @param expression - 表达式节点
   * @param sourcefile - 源码文件路径
   * @param state - 分析状态
   * @returns {string} 类型路径
   */
  private inferRustCompositeExpressionType(scope: any, expression: any, sourcefile?: string, state?: any): string {
    if (expression.type === 'ObjectExpression') {
      const meta = expression._meta || {}
      const typeName = String(meta.typeName || expression.id?.name || '')
      return typeName ? this.resolveRustImportPath(undefined, typeName, sourcefile) : ''
    }
    if (expression.type === 'DereferenceExpression' || expression.type === 'ReferenceExpression') {
      return this.inferRustExpressionType(scope, expression.argument || expression.expression, sourcefile, state)
    }
    if (expression.type === 'Sequence' && Array.isArray(expression.expressions) && expression.expressions.length > 0) {
      return this.inferRustExpressionType(
        scope,
        expression.expressions[expression.expressions.length - 1],
        sourcefile,
        state
      )
    }
    return ''
  }

  /**
   * 推断 Rust 表达式结果类型路径
   * @param scope - 当前作用域
   * @param expression - 表达式节点
   * @param sourcefile - 源码文件路径
   * @param state - 分析状态
   * @returns {string} 类型路径
   */
  private inferRustExpressionType(scope: any, expression: any, sourcefile?: string, state?: any): string {
    if (!expression || typeof expression !== 'object') return ''
    if (expression.type === 'Identifier') {
      return this.inferRustIdentifierType(scope, expression, sourcefile, state)
    }
    if (expression.type === 'CallExpression') {
      return this.inferRustCallResultType(scope, expression, sourcefile, state)
    }
    return this.inferRustCompositeExpressionType(scope, expression, sourcefile, state)
  }

  /**
   * 为 Rust 调用返回值附加类型路径，供后续方法链规则匹配
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @param result - 调用返回值
   * @returns {void}
   */
  private annotateRustCallResult(scope: any, node: any, state: any, result: any): void {
    if (!result || typeof result !== 'object') return
    const sourcefile = node?.loc?.sourcefile
    const typePath = this.inferRustCallResultType(scope, node, sourcefile, state)
    if (typePath) result.rustTypePath = typePath
  }

  /**
   * 提取函数泛型参数的 trait 约束映射
   * @param node - FunctionDefinition 节点
   * @param sourcefile - 源码文件路径
   * @returns {Map<string, string>} 类型参数名到约束 trait 路径映射
   */
  private extractRustGenericBounds(node: any, sourcefile?: string): Map<string, string> {
    const result = new Map<string, string>()
    const meta = node?._meta || {}
    const typeParams = meta.generics?.typeParams || meta.typeParams
    if (!Array.isArray(typeParams)) return result
    for (const param of typeParams) {
      const name = String(param?.name || '')
      const bounds = param?.bounds
      if (!name || !Array.isArray(bounds)) continue
      const firstBound = bounds
        .map((bound: any) => (typeof bound === 'string' ? bound.trim() : ''))
        .find((bound: string) => bound && !bound.includes('Sized'))
      if (firstBound) result.set(name, this.resolveRustImportPath(undefined, firstBound, sourcefile))
    }
    return result
  }

  /**
   * 为 Rust 函数闭包记录返回类型与泛型约束元信息
   * @param fclos - 函数闭包
   * @param node - FunctionDefinition 节点
   * @param scope - 声明作用域
   * @param state - 分析状态
   * @returns {void}
   */
  postProcessFunctionDefinition(fclos: any, node: any, scope: any, state: any): void {
    super.postProcessFunctionDefinition(fclos, node, scope, state)
    const sourcefile = node?.loc?.sourcefile
    const returnType = this.extractRustTypePath(node?.returnType, sourcefile)
    const genericBounds = this.extractRustGenericBounds(node, sourcefile)
    const functionName = node?.id?.name
    const stored = functionName ? scope?.value?.[functionName] : undefined
    if (returnType) {
      if (fclos && fclos.vtype === 'fclos') fclos.rustReturnType = returnType
      if (stored && stored.vtype === 'fclos') stored.rustReturnType = returnType
    }
    if (genericBounds.size > 0) {
      if (fclos && fclos.vtype === 'fclos') fclos.rustTypeParamBounds = genericBounds
      if (stored && stored.vtype === 'fclos') stored.rustTypeParamBounds = genericBounds
    }
  }

  /**
   * 根据当前调用栈函数泛型约束解析类型参数对应的 trait 路径
   * @param receiverType - receiver 类型路径
   * @param state - 分析状态
   * @returns {string} 约束类型路径
   */
  private resolveRustGenericBoundType(receiverType: string, state: any): string {
    const simple =
      String(receiverType || '')
        .split('::')
        .pop() || receiverType
    const stack = state?.callstack
    if (!Array.isArray(stack)) return ''
    for (let i = stack.length - 1; i >= 0; i--) {
      const bounds = stack[i]?.rustTypeParamBounds
      if (!bounds) continue
      const found = typeof bounds.get === 'function' ? bounds.get(simple) : bounds[simple]
      if (typeof found === 'string' && found) return found
    }
    return ''
  }

  /**
   * 按简单类型名解析对应的类型作用域
   * @param name - 类型名
   * @param sourcefile - 源码文件路径
   * @returns {any} 类型类作用域
   */
  private resolveRustTypeScopeByName(name: string, sourcefile?: string): any {
    if (!name) return undefined
    const direct = this.typeScopes.get(name)
    if (direct) return direct
    const moduleScope = sourcefile ? this.moduleScopes.get(sourcefile) : undefined
    const moduleType = moduleScope?.value?.[name]
    if (moduleType?.vtype === 'class') return moduleType
    const imported = sourcefile ? this.rustImportPaths.get(sourcefile)?.get(name) : undefined
    if (imported) return this.typeScopes.get(imported) || this.typeScopes.get(imported.split('::').pop() || '')
    const globValue = this.findRustGlobSymbol(sourcefile, name)
    if (globValue?.vtype === 'class') return globValue
    return undefined
  }

  /**
   * 按 receiver 类型查找类型作用域
   * @param receiverType - receiver 类型路径
   * @returns {any} 类型类作用域
   */
  private resolveRustTypeScopeForReceiver(receiverType: string): any {
    if (!receiverType) return undefined
    const cleaned = String(receiverType).replace(/^&(?:mut )?/, '')
    const simple = cleaned.split('::').pop() || cleaned
    return this.typeScopes.get(cleaned) || this.typeScopes.get(simple) || this.resolveRustTypeScopeByName(simple)
  }

  /**
   * 在 traitImpls 中查找唯一实现方法，支持按 receiver trait 过滤同名方法
   * @param methodName - 方法名
   * @param receiverType - receiver 类型路径
   * @returns {any} 方法闭包
   */
  private findRustTraitImplMethod(methodName: string, receiverType: string): any {
    const simple =
      String(receiverType || '')
        .split('::')
        .pop() || receiverType
    const traitReceiver = this.traitScopes.has(receiverType) || this.traitScopes.has(simple)
    let matched: any
    for (const traitMap of this.traitImpls.values()) {
      for (const [traitPath, methods] of traitMap.entries()) {
        const traitSimple = traitPath.split('::').pop() || traitPath
        if (traitReceiver && traitPath !== receiverType && traitSimple !== simple) continue
        const method = methods.get(methodName)
        if (!method || method.vtype !== 'fclos') continue
        if (matched && matched !== method) return undefined
        matched = method
      }
    }
    return matched
  }

  /**
   * 在类型作用域及 trait impl 映射中查找方法闭包
   * @param typeScope - 类型类作用域
   * @param methodName - 方法名
   * @param receiverType - receiver 类型路径
   * @returns {any} 方法闭包
   */
  private findRustMethodFclos(typeScope: any, methodName: string, receiverType: string): any {
    const direct = typeScope?.value?.[methodName]
    const directFdef = direct?.ast?.fdef || direct?.ast?.node
    if (direct?.vtype === 'fclos' && directFdef?._meta?.isTraitDecl !== true) return direct
    return this.findRustTraitImplMethod(methodName, receiverType)
  }

  /**
   * 从 receiver 实例值中读取字段值
   * @param receiverValue - receiver 值
   * @param fieldName - 字段名
   * @param state - 分析状态
   * @returns {any} 字段值
   */
  private lookupRustReceiverField(receiverValue: any, fieldName: string, state: any): any {
    if (!receiverValue || typeof receiverValue !== 'object') return undefined
    const valueMap = receiverValue.value
    if (valueMap && typeof valueMap === 'object' && Object.prototype.hasOwnProperty.call(valueMap, fieldName)) {
      return valueMap[fieldName]
    }
    const fields = receiverValue._field || receiverValue.fields
    if (fields && typeof fields === 'object' && Object.prototype.hasOwnProperty.call(fields, fieldName)) {
      return fields[fieldName]
    }
    try {
      return this.getMemberValueNoCreate(receiverValue, { type: 'Identifier', name: fieldName }, state)
    } catch (e) {
      return undefined
    }
  }

  /**
   * 解析 `self.0` 形式的元组字段访问
   * @param node - MemberAccess 节点
   * @param state - 分析状态
   * @returns {any} 字段值
   */
  private resolveRustComputedSelfTupleField(node: any, state: any): any {
    if (!node?.computed || !node?._meta?.tupleIndex || node.object?.type !== 'ThisExpression') {
      return undefined
    }
    const { property } = node
    const fieldName = String(property?.value ?? property?.name ?? '')
    const selfReceiver = this.rustSelfReceivers[this.rustSelfReceivers.length - 1]
    if (!selfReceiver || fieldName === '') return undefined
    return this.lookupRustReceiverField(selfReceiver, fieldName, state)
  }

  /**
   * 解析 Rust 成员访问：类型关联函数、impl/trait 方法与 default 方法
   * @param scope - 当前作用域
   * @param node - MemberAccess 节点
   * @param state - 分析状态
   * @returns {any} 成员值
   */
  processMemberAccess(scope: any, node: any, state: any): any {
    const property = node?.property
    const tupleField = this.resolveRustComputedSelfTupleField(node, state)
    if (tupleField !== undefined) return tupleField
    if (node && !node.computed && property?.type === 'Identifier' && property.name) {
      const sourcefile = node?.loc?.sourcefile
      const methodName = property.name
      if (node.object?.type === 'Identifier') {
        const typeScope = this.resolveRustTypeScopeByName(node.object.name, sourcefile)
        const associated = typeScope?.value?.[methodName]
        if (associated?.vtype === 'fclos') return associated
      }
      if (node.object?.type === 'ThisExpression') {
        if (this.thisFClos?.value?.[methodName]?.vtype === 'fclos') {
          return this.thisFClos.value[methodName]
        }
        const selfReceiver = this.rustSelfReceivers[this.rustSelfReceivers.length - 1]
        if (selfReceiver) {
          const fieldValue = this.lookupRustReceiverField(selfReceiver, methodName, state)
          if (fieldValue !== undefined) return fieldValue
        }
      }
      const receiverType = this.inferRustExpressionType(scope, node.object, sourcefile, state)
      if (receiverType) {
        const boundType = this.resolveRustGenericBoundType(receiverType, state)
        const resolvedType = boundType || receiverType
        const typeScope = this.resolveRustTypeScopeForReceiver(resolvedType)
        const method = this.findRustMethodFclos(typeScope, methodName, resolvedType)
        if (method) return method
      }
    }
    return super.processMemberAccess(scope, node, state)
  }

  /**
   * 判断标识符是否在局部作用域中已有绑定
   * @param scope - 当前作用域
   * @param name - 标识符名
   * @returns {boolean} 是否存在局部绑定
   */
  private hasRustLocalBinding(scope: any, name: string): boolean {
    let current = scope
    while (current) {
      if (current.value && Object.prototype.hasOwnProperty.call(current.value, name)) return true
      if (current.members?.has?.(name)) return true
      if (current.ast?.hasDecl?.(name)) return true
      if (!current.parent || current.parent === current) break
      current = current.parent
    }
    return false
  }

  /**
   * 识别并解析 Rust 路径根标识符与 glob import 符号，普通标识符走基类实现
   * @param scope - 当前作用域
   * @param node - Identifier 节点
   * @param state - 分析状态
   * @returns {any} 标识符值
   */
  processIdentifier(scope: any, node: any, state: any): any {
    const name = node?.name
    if (name === 'super' || name === 'crate' || name === 'self') {
      const rootScope = this.resolveRustPathRoot(scope, node, name)
      if (rootScope) return rootScope
    }
    if (name && !this.hasRustLocalBinding(scope, name)) {
      const globValue = this.findRustGlobSymbol(node?.loc?.sourcefile, name)
      if (globValue) {
        if (globValue.vtype === 'fclos') globValue._this = this.topScope
        const info = { res: globValue }
        this.checkerManager?.checkAtIdentifier?.(this, scope, node, state, info)
        return info.res
      }
    }
    return super.processIdentifier(scope, node, state)
  }

  /**
   * 规范化调用节点元数据：解析 import 别名与 receiver 类型路径
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @returns {void}
   */
  private normalizeRustCallMeta(scope: any, node: any, state: any): void {
    const meta = node?._meta || {}
    const sourcefile = node?.loc?.sourcefile
    if (typeof meta.rustPath === 'string' && meta.rustPath) {
      const moduleScope = sourcefile ? this.moduleScopes.get(sourcefile) : undefined
      const lookupScope = moduleScope || scope
      const resolved = this.resolveRustImportPath(lookupScope, meta.rustPath, sourcefile)
      if (resolved !== meta.rustPath) {
        meta.originalRustPath = meta.rustPath
        meta.rustPath = resolved
      }
    } else if (meta.isMethodCall && meta.rustMethod) {
      const inferredType = this.inferRustExpressionType(scope, node?.callee?.object, sourcefile, state)
      const receiverType = inferredType || this.resolveRustReceiverPath(node?.callee?.object, sourcefile)
      if (receiverType) {
        meta.originalRustPath = `${receiverType}::${meta.rustMethod}`
        meta.rustPath = `${receiverType}::${meta.rustMethod}`
      }
    }
  }

  /**
   * 获取方法调用 receiver 的当前值（支持变量与链式调用缓存）
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @returns {any} receiver 值
   */
  private getRustReceiverValue(scope: any, node: any, state: any): any {
    const object = node?.callee?.object
    if (!object || typeof object !== 'object') return undefined
    if (object.type === 'Identifier') return this.lookupRustExpressionValue(scope, object, state)
    if (object.type === 'CallExpression') return this.rustCallResults.get(object)
    if (object.type === 'ThisExpression') return this.rustSelfReceivers[this.rustSelfReceivers.length - 1]
    return undefined
  }

  /**
   * 为方法调用压入 receiver 实例值，供方法体内 self 字段读取
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @returns {boolean} 是否压入
   */
  private pushRustCallReceiver(scope: any, node: any, state: any): boolean {
    const meta = node?._meta || {}
    if (!meta.isMethodCall || !node?.callee?.object || node.callee.object.type === 'ThisExpression') {
      return false
    }
    const receiverValue = this.getRustReceiverValue(scope, node, state)
    if (!receiverValue || typeof receiverValue !== 'object' || receiverValue.vtype === 'undefine') {
      return false
    }
    this.rustSelfReceivers.push(receiverValue)
    return true
  }

  /**
   * 处理函数调用前规范化导入路径，供 checker 匹配 canonical sink/source 路径
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @returns {any} 调用结果
   */
  /**
   * 读取普通参数值（避免对 Identifier 重新触发求值）
   * @param scope - 当前作用域
   * @param arg - 参数节点
   * @param state - 分析状态
   * @returns {any} 参数值
   */
  private getRustArgumentValue(scope: any, arg: any, state: any): any {
    if (!arg) return undefined
    if (arg.type === 'Identifier') return this.lookupRustExpressionValue(scope, arg, state)
    try {
      return this.processInstruction(scope, arg, state)
    } catch (e) {
      return undefined
    }
  }

  /**
   * 向目标值复制污点标记与原有 tag trace
   * @param source - 源值
   * @param target - 目标值
   * @returns {void}
   */
  private copyRustTaintWithTraces(source: any, target: any): void {
    if (!source?.taint || !target?.taint) return
    target.taint.propagateFrom(source)
    const traces = source.taint.getTagTracesMap?.()
    if (!traces) return
    for (const [tag, trace] of traces.entries()) {
      if (Array.isArray(trace) && trace.length > 0) target.taint.materializeTagTrace?.(tag, trace)
    }
  }

  /**
   * 将容器写方法参数污点传播到 receiver 容器（push/insert/append 等）
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @returns {void}
   */
  private propagateRustContainerWrite(scope: any, node: any, state: any): void {
    const meta = node?._meta || {}
    if (!meta.isMethodCall || !RUST_CONTAINER_WRITE_METHODS.has(meta.rustMethod)) return
    if (!node?.callee?.object || node.callee.object.type !== 'Identifier') return
    const receiverValue = this.getRustReceiverValue(scope, node, state)
    if (!receiverValue?.taint) return
    for (const arg of node.arguments || []) {
      const argValue = this.getRustArgumentValue(scope, arg, state)
      if (argValue?.taint?.isTaintedRec) {
        this.copyRustTaintWithTraces(argValue, receiverValue)
        if (!receiverValue.value || typeof receiverValue.value !== 'object') receiverValue.value = {}
        receiverValue.value.__rustContainerSource = argValue
        receiverValue.__rustContainerTainted = true
      }
    }
  }

  /**
   * 收集高阶方法 receiver 与普通参数的值作为闭包实参候选
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @returns {any[]} 候选实参值
   */
  private collectRustCallbackSampleValues(scope: any, node: any, state: any): any[] {
    const values: any[] = []
    try {
      const receiver = this.lookupRustExpressionValue(scope, node?.callee?.object, state)
      const receiverValue = receiver || this.processInstruction(scope, node?.callee?.object, state)
      if (receiverValue && receiverValue.vtype !== 'undefine') values.push(receiverValue)
    } catch (e) {
      // ignore receiver evaluation failure
    }
    for (const arg of node?.arguments || []) {
      if (!arg || arg.type === 'FunctionDefinition') continue
      try {
        const argValue = this.processInstruction(scope, arg, state)
        if (argValue && argValue.vtype !== 'undefine') values.push(argValue)
      } catch (e) {
        // ignore argument evaluation failure
      }
    }
    return values
  }

  /**
   * 执行高阶方法中的闭包参数（map/for_each/filter 等）
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @param result - 外层调用返回值
   * @returns {void}
   */
  private executeRustCallbackArguments(scope: any, node: any, state: any, result: any): void {
    const meta = node?._meta || {}
    if (!meta.isMethodCall || !RUST_CALLBACK_METHODS.has(meta.rustMethod)) return
    const callbackNodes = (node?.arguments || []).filter((arg: any) => arg?.type === 'FunctionDefinition')
    if (callbackNodes.length === 0) return
    const sampleValues = this.collectRustCallbackSampleValues(scope, node, state)
    for (const fnNode of callbackNodes) {
      let fclos: any
      try {
        fclos = this.processInstruction(scope, fnNode, state)
      } catch (e) {
        continue
      }
      if (!fclos || fclos.vtype !== 'fclos') continue
      const paramCount = Array.isArray(fnNode.parameters) ? fnNode.parameters.length : 0
      const argValues: any[] = []
      for (let i = 0; i < paramCount; i++) {
        argValues.push(sampleValues[Math.min(i, sampleValues.length - 1)])
      }
      try {
        const callbackReturn = this.processAndCallFuncDef(scope, fnNode, fclos, state, argValues)
        if (callbackReturn?.taint?.isTaintedRec && result?.taint?.propagateFrom) {
          result.taint.propagateFrom(callbackReturn)
        }
      } catch (e) {
        // ignore callback execution failure
      }
    }
  }

  /**
   * 解析元组结构体直接构造调用对应的类型作用域
   * @param node - CallExpression 节点
   * @returns {any} 元组结构体类型作用域
   */
  private resolveRustTupleStructScope(node: any): any {
    const meta = node?._meta || {}
    if (meta.isMethodCall || typeof meta.rustPath !== 'string' || !meta.rustPath) return undefined
    if (node?.callee?.type !== 'Identifier') return undefined
    const separator = meta.rustPath.includes('::') ? '::' : '.'
    const parts = meta.rustPath.split(separator).filter(Boolean)
    const typeName = parts[parts.length - 1] || ''
    if (!typeName) return undefined
    const sourcefile = node?.loc?.sourcefile
    const typeScope =
      this.resolveRustTypeScopeByName(parts.join('::'), sourcefile) ||
      this.resolveRustTypeScopeByName(typeName, sourcefile)
    return typeScope?.rustClassDef?._meta?.isTupleStruct ? typeScope : undefined
  }

  /**
   * 为元组结构体对象值绑定位置字段与污点
   * @param result - 构造结果值
   * @param fields - 结构体字段声明列表
   * @param node - CallExpression 节点
   * @param scope - 当前作用域
   * @param state - 分析状态
   * @returns {void}
   */
  private bindRustTupleStructFields(result: any, fields: any[], node: any, scope: any, state: any): void {
    for (let index = 0; index < fields.length; index++) {
      const argValue = this.getRustArgumentValue(scope, node.arguments?.[index], state)
      if (!argValue) continue
      result.value[String(index)] = argValue
      if (argValue.taint?.isTaintedRec) this.copyRustTaintWithTraces(argValue, result)
    }
  }

  /**
   * 构造 Rust 元组结构体直接构造调用（Wrapper(arg)）的对象值并绑定字段
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @returns {any} 构造结果值，非元组结构体构造返回 undefined
   */
  private constructRustTupleStruct(scope: any, node: any, state: any): any {
    const typeScope = this.resolveRustTupleStructScope(node)
    if (!typeScope) return undefined
    const typeName = String(typeScope.sid || '')
    const loc = node?.loc?.start || {}
    const result = new Scoped(scope.qid, {
      sid: `<tupleStruct_${typeName}_${loc.line || 0}_${loc.column || 0}>`,
      parent: scope,
      ast: node,
      _skipRegister: true,
    })
    const classDef = typeScope.rustClassDef
    const fields = Array.isArray(classDef?.body) ? classDef.body : []
    this.bindRustTupleStructFields(result, fields, node, scope, state)
    result.rustTypePath = typeName
    return result
  }

  /**
   * 解包 Box::new/Arc::new 等智能指针包装的内联闭包或闭包变量值
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @returns {any} 内部闭包值
   */
  private extractRustInlineClosureValue(scope: any, node: any, state: any): any {
    const meta = node?._meta || {}
    if (!meta.isPathCall || typeof meta.rustPath !== 'string' || !meta.rustPath) return undefined
    const separator = meta.rustPath.includes('::') ? '::' : '.'
    const parts = meta.rustPath.split(separator).filter(Boolean)
    const owner = parts[parts.length - 2] || ''
    const method = parts[parts.length - 1] || ''
    if (!['Box', 'Arc', 'Rc', 'Mutex', 'RwLock', 'RefCell'].includes(owner) || method !== 'new') {
      return undefined
    }
    const firstArg = node?.arguments?.[0]
    if (!firstArg) return undefined
    if (firstArg.type === 'Identifier') return this.lookupRustExpressionValue(scope, firstArg, state)
    if (firstArg.type !== 'FunctionDefinition') return undefined
    try {
      return this.processInstruction(scope, firstArg, state)
    } catch (e) {
      return undefined
    }
  }

  /**
   * 处理函数调用：规范化路径、传递 receiver 实例字段并附加返回类型
   * @param scope - 当前作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @returns {any} 调用结果
   */
  processCallExpression(scope: any, node: any, state: any): any {
    this.normalizeRustCallMeta(scope, node, state)
    const tupleStructValue = this.constructRustTupleStruct(scope, node, state)
    if (tupleStructValue) {
      this.rustCallResults.set(node, tupleStructValue)
      return tupleStructValue
    }
    const pushedReceiver = this.pushRustCallReceiver(scope, node, state)
    let result: any
    try {
      result = super.processCallExpression(scope, node, state)
    } finally {
      if (pushedReceiver) this.rustSelfReceivers.pop()
    }
    const inlineClosureValue = this.extractRustInlineClosureValue(scope, node, state)
    if (inlineClosureValue) return inlineClosureValue
    if (result && typeof result === 'object') {
      this.rustCallResults.set(node, result)
      const meta = node?._meta || {}
      const receiverValue = this.getRustReceiverValue(scope, node, state)
      if (meta.isMethodCall && receiverValue?.__rustContainerTainted && result.taint) {
        const sourceRef = receiverValue.value?.__rustContainerSource || receiverValue
        this.copyRustTaintWithTraces(sourceRef, result)
        if (!result.value || typeof result.value !== 'object') result.value = {}
        result.value.__rustContainerSource = sourceRef
        result.__rustContainerTainted = true
      }
    }
    this.annotateRustCallResult(scope, node, state, result)
    this.propagateRustContainerWrite(scope, node, state)
    this.executeRustCallbackArguments(scope, node, state, result)
    return result
  }

  /**
   * 规范化规则中的文件路径用于后缀匹配
   * @param filePath - 规则文件路径
   * @returns {string} 规范化路径
   */
  private normalizeRulePath(filePath: string): string {
    return String(filePath || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
  }

  /**
   * 判断源码文件是否匹配规则中的文件路径
   * @param filename - 源码绝对路径
   * @param ruleFile - 规则文件路径
   * @returns {boolean} 是否匹配
   */
  private fileMatchesRulePath(filename: string, ruleFile?: string): boolean {
    if (!ruleFile || ruleFile === 'all') return true
    const normalizedFile = String(filename || '').replace(/\\/g, '/')
    const target = this.normalizeRulePath(ruleFile)
    if (!target) return true
    const rel =
      Config.maindirPrefix && normalizedFile.startsWith(Config.maindirPrefix)
        ? normalizedFile.substring(Config.maindirPrefix.length).replace(/^\/+/, '')
        : normalizedFile
    return rel === target || rel.endsWith(`/${target}`) || normalizedFile.endsWith(`/${target}`)
  }

  /**
   * 在模块或类型作用域中按 receiver 查找方法闭包
   * @param modClos - 模块作用域
   * @param receiverName - receiver 类型名
   * @param methodName - 方法名
   * @returns {any} 匹配结果
   */
  private findReceiverFclos(modClos: any, receiverName: string, methodName: string): any {
    if (!receiverName) return undefined
    const simpleReceiver = receiverName.split('::').pop() || ''
    const candidateScope =
      modClos?.value?.[simpleReceiver] || this.typeScopes.get(receiverName) || this.typeScopes.get(simpleReceiver)
    const fclos = candidateScope?.value?.[methodName]
    return fclos?.vtype === 'fclos' ? { fclos, receiverType: simpleReceiver } : undefined
  }

  /**
   * 在已注册类型作用域中查找匹配文件的方法闭包
   * @param methodName - 方法名
   * @param rule - entrypoint 规则
   * @param filename - 当前文件路径
   * @returns {any} 匹配结果
   */
  private findFclosInTypeScopes(methodName: string, rule: any, filename: string): any {
    const seen = new Set<any>()
    for (const candidateScope of this.typeScopes.values()) {
      if (!candidateScope || seen.has(candidateScope)) continue
      seen.add(candidateScope)
      const fclos = candidateScope?.value?.[methodName]
      if (!fclos || fclos.vtype !== 'fclos') continue
      const fdef = fclos.ast?.fdef || fclos.ast?.node
      if (this.fileMatchesRulePath(fdef?.loc?.sourcefile || filename, rule.filePath)) {
        return { fclos, receiverType: candidateScope.sid }
      }
    }
    return undefined
  }

  /**
   * 按规则条目查找对应的 Rust 函数/方法闭包
   * @param modClos - 模块作用域
   * @param rule - 规则 entrypoint 配置
   * @param filename - 当前文件路径
   * @returns {any} 匹配结果
   */
  private findRuleEntryPointFclos(modClos: any, rule: any, filename: string): any {
    const rawName = String(rule?.functionName || '')
    if (!rawName) return undefined
    const parts = rawName.split('::').filter(Boolean)
    const methodName = parts[parts.length - 1] || ''
    const receiverName = String(rule?.funcReceiverType || (parts.length > 1 ? parts[0] : ''))
    if (receiverName) {
      const byReceiver = this.findReceiverFclos(modClos, receiverName, methodName)
      if (byReceiver) return byReceiver
    }
    const direct = modClos?.value?.[methodName] || modClos?.members?.get?.(methodName)
    if (direct?.vtype === 'fclos') return { fclos: direct, receiverType: receiverName }
    return this.findFclosInTypeScopes(methodName, rule, filename)
  }

  /**
   * 使用规则 entrypoint 构造 EntryPoint 对象
   * @param filename - 文件路径
   * @param modClos - 模块作用域
   * @param matched - 查找结果
   * @param rule - entrypoint 规则
   * @returns {any} EntryPoint 对象
   */
  private buildRuleEntryPoint(filename: string, modClos: any, matched: any, rule: any): any {
    const fclos = matched?.fclos
    const node = fclos?.ast?.fdef || fclos?.ast?.node || fclos?.ast
    if (!fclos || !node) return null
    const ep = new EntryPoint(constValue.ENGIN_START_FUNCALL)
    ep.scopeVal = fclos._this || modClos
    ep.entryPointSymVal = fclos
    ep.filePath =
      Config.maindirPrefix && filename.startsWith(Config.maindirPrefix)
        ? filename.substring(Config.maindirPrefix.length)
        : filename
    const rawName = String(rule?.functionName || node.id?.name || '')
    ep.functionName = rawName.split('::').filter(Boolean).pop() || rawName
    ep.funcReceiverType = rule?.funcReceiverType || matched?.receiverType || ''
    ep.attribute = rule?.attribute || 'HTTP'
    ep.funcLocStart = node.loc?.start?.line
    ep.funcLocEnd = node.loc?.end?.line
    return ep
  }

  /**
   * 从 ruleConfig entrypoints 采集入口点
   * @returns {void}
   */
  private collectRuleConfigEntryPoints(): void {
    if (Config.entryPointMode === 'SELF_COLLECT') return
    let rules: any[] = []
    try {
      rules = BasicRuleHandler.getRules() || []
    } catch (e) {
      return
    }
    if (!Array.isArray(rules)) return
    for (const rule of rules) {
      const entries = rule?.entrypoints
      if (!Array.isArray(entries)) continue
      for (const entryRule of entries) {
        if (!entryRule?.functionName) continue
        for (const [filename, modClos] of this.moduleScopes.entries()) {
          if (!this.fileMatchesRulePath(filename, entryRule.filePath)) continue
          const matched = this.findRuleEntryPointFclos(modClos, entryRule, filename)
          if (!matched) continue
          const ep = this.buildRuleEntryPoint(filename, modClos, matched, entryRule)
          if (!ep) continue
          const duplicate = this.entryPoints.some(
            (item: any) =>
              item.functionName === ep.functionName &&
              item.filePath === ep.filePath &&
              (item.funcReceiverType || '') === (ep.funcReceiverType || '')
          )
          if (!duplicate) this.entryPoints.push(ep)
        }
      }
    }
  }

  /**
   * 判断是否满足 Rust lib 公开函数 opt-in 采集条件
   * @param node - FunctionDefinition 节点
   * @returns {boolean} 是否作为 lib 公开入口点
   */
  private isRustLibPublicEntryPoint(node: any): boolean {
    if (Config.rustIncludeLibPublicEntrypoints !== true) return false
    const visibility = String(node?._meta?.visibility || '')
    return visibility.startsWith('pub')
  }

  /**
   * 判断函数节点是否为默认入口点候选（main/async-main/FFI/opt-in lib public）
   * @param node - FunctionDefinition 节点
   * @returns {{ name: string; attribute: string } | null} 入口点信息
   */
  private getEntryPointInfo(node: any): { name: string; attribute: string } | null {
    const meta = node?._meta || {}
    if (node?.type !== 'FunctionDefinition' || meta.isTest) return null
    const name = node.id?.name
    if (!name) return null
    if (name === 'main') return { name, attribute: meta.isAsyncMain ? 'RustAsyncMain' : 'RustMain' }
    if (meta.isAsyncMain) return { name, attribute: 'RustAsyncMain' }
    if (meta.noMangle || meta.exportName) return { name, attribute: 'RustFFI' }
    if (this.isRustLibPublicEntryPoint(node)) return { name, attribute: 'RustLibPublic' }
    return null
  }

  /**
   * 构造单个 Rust 入口点对象
   * @param filename - 文件路径
   * @param node - FunctionDefinition 节点
   * @param modClos - 模块闭包
   * @param entryName - 入口函数名
   * @param attribute - 入口点类型标记
   * @returns {any} EntryPoint 对象
   */
  private buildEntryPoint(filename: string, node: any, modClos: any, entryName: string, attribute = 'RustMain'): any {
    const fclos = modClos.value?.[entryName] || modClos.members?.get?.(entryName)
    if (!fclos || fclos.vtype !== 'fclos') return null
    const ep = new EntryPoint(constValue.ENGIN_START_FUNCALL)
    ep.scopeVal = modClos
    ep.entryPointSymVal = fclos
    ep.filePath =
      Config.maindirPrefix && filename.startsWith(Config.maindirPrefix)
        ? filename.substring(Config.maindirPrefix.length)
        : filename
    ep.functionName = entryName
    ep.attribute = attribute
    ep.funcLocStart = node.loc?.start?.line
    ep.funcLocEnd = node.loc?.end?.line
    return ep
  }

  /**
   * 采集入口点（仅 main）
   * @param filename - 文件路径
   * @param ast - CompileUnit 节点
   * @param modClos - 模块闭包
   * @returns {void}
   */
  private collectEntryPointsForModule(filename: string, ast: any, modClos: any): void {
    if (!ast || !modClos || Config.entryPointMode === 'ONLY_CUSTOM') return
    const body = Array.isArray(ast.body) ? ast.body : []
    for (const node of body) {
      const info = this.getEntryPointInfo(node)
      if (!info) continue
      if (info.attribute === 'RustLibPublic' && this.rustLibPublicEntryCount >= RUST_LIB_PUBLIC_ENTRYPOINT_BUDGET) {
        continue
      }
      const ep = this.buildEntryPoint(filename, node, modClos, info.name, info.attribute)
      if (!ep) continue
      if (info.attribute === 'RustLibPublic') this.rustLibPublicEntryCount++
      this.entryPoints.push(ep)
    }
  }

  /**
   * 分析开始：触发 checker 回调并合并 mainEntryPoints
   */
  startAnalyze(): void {
    if (this.checkerManager && this.checkerManager.checkAtStartOfAnalyze) {
      this.checkerManager.checkAtStartOfAnalyze(this, null, null, null, null)
    }
    this.collectRuleConfigEntryPoints()
    if (this.mainEntryPoints && Array.isArray(this.mainEntryPoints) && this.mainEntryPoints.length > 0) {
      this.entryPoints = [...this.mainEntryPoints, ...this.entryPoints]
    }
  }

  /**
   * 执行单个入口点
   * @param entryPoint - 入口点对象
   * @param state - 初始状态
   * @param hasAnalyzed - 已分析入口点集合
   * @returns {void}
   */
  private executeEntryPoint(entryPoint: any, state: any, hasAnalyzed: Set<string>): void {
    if (entryPoint.type !== constValue.ENGIN_START_FUNCALL) return
    const epLabel = describeEntryPointForLog(entryPoint).replace(/^\[|\]$/g, '')
    try {
      this.symbolTable.clear()
      const mark = this.markEntryPointForAnalysis(entryPoint, hasAnalyzed)
      if (mark.skipped) return
      EntryPointConfig.setCurrentEntryPoint(entryPoint)
      this.checkerManager.checkAtSymbolInterpretOfEntryPointBefore?.(this, null, null, null, null)
      const fclos = entryPoint.entryPointSymVal
      const node = fclos?.ast?.fdef || fclos?.ast?.node || fclos?.ast
      if (!fclos || !node) return
      const argValues: any[] = []
      for (const param of node.parameters || []) {
        argValues.push(this.processInstruction(fclos, param, state))
      }
      this.executeCall(node, fclos, state, entryPoint.scopeVal, {
        callArgs: this.buildCallArgs(node, argValues, fclos),
      })
      this.checkerManager.checkAtSymbolInterpretOfEntryPointAfter?.(this, null, null, null, null)
    } catch (e) {
      logger.warn(`[rust-analyzer] entrypoint ${epLabel || ''} failed: ${(e as Error).message}`)
      handleException(
        e,
        `RustAnalyzer.symbolInterpret: ${entryPoint.functionName || entryPoint?.entryPointSymVal?.ast?.fdef?.loc?.sourcefile || ''} 执行失败`,
        `RustAnalyzer.symbolInterpret: entrypoint execution failed`
      )
    }
  }

  /**
   * 符号解释阶段（当前仅执行入口函数）
   * @returns {Promise<boolean>} 是否完成
   */
  async symbolInterpret(): Promise<boolean> {
    const { entryPoints } = this
    const state = this.initState(this.topScope)
    if (!entryPoints || entryPoints.length === 0) {
      logger.info('[symbolInterpret]：EntryPoints are not found')
      return true
    }
    const hasAnalyzed = new Set<string>()
    for (const entryPoint of entryPoints) {
      this.executeEntryPoint(entryPoint, state, hasAnalyzed)
    }
    return true
  }
}

/**
 * 供调试/测试读取分析器内部索引
 * @param analyzer - RustAnalyzer 实例
 * @returns {object} 分析器内部状态
 */
function getRustAnalyzerInternals(analyzer: any): {
  moduleScopes: Map<string, any>
  modulePathIndex: Map<string, string>
  inlineModuleScopes: Map<string, any>
  typeScopes: Map<string, any>
  traitScopes: Map<string, any>
  traitImpls: Map<string, Map<string, Map<string, any>>>
  rustImportPaths: Map<string, Map<string, string>>
  rustProjectMeta: RustProjectMeta
  rustAstParseManager: Record<string, any>
} {
  return {
    moduleScopes: analyzer.moduleScopes,
    modulePathIndex: analyzer.modulePathIndex,
    inlineModuleScopes: analyzer.inlineModuleScopes,
    typeScopes: analyzer.typeScopes,
    traitScopes: analyzer.traitScopes,
    traitImpls: analyzer.traitImpls,
    rustImportPaths: analyzer.rustImportPaths,
    rustProjectMeta: analyzer.rustProjectMeta,
    rustAstParseManager: analyzer.rustAstParseManager,
  }
}

module.exports = RustAnalyzer
module.exports.getRustAnalyzerInternals = getRustAnalyzerInternals
