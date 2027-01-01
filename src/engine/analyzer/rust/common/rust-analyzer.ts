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
    await this.scanModules(dir)
  }

  /**
   * 单文件预处理：解析并处理单个 Rust 文件
   * @param source - 源代码内容
   * @param fileName - 文件路径
   */
  preProcess4SingleFile(source: any, fileName: any) {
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
   * 解析 Rust `use` 目标模块作用域
   * @param modulePath - `from` 路径（如 core_lib::config）
   * @param node - ImportExpression 节点
   * @returns {any} 目标作用域或 null
   */
  private resolveRustModuleScope(modulePath: string, node: any): any {
    const targetPath = this.normalizeModulePath(modulePath, node)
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
    const targetScope = this.resolveRustModuleScope(from, node)
    if (!targetScope) {
      return new UndefinedValue()
    }
    if (importedName === '*') {
      return targetScope
    }
    const imported =
      targetScope.value?.[importedName] ||
      (targetScope.members?.get ? targetScope.members.get(importedName) : undefined)
    return imported || new UndefinedValue()
  }

  /**
   * 判断函数节点是否为入口点（仅 main）
   * @param node - FunctionDefinition 节点
   * @returns {{ name: string, isMain: boolean } | null} 入口点信息
   */
  private getEntryPointInfo(node: any): { name: string; isMain: boolean } | null {
    const meta = node?._meta || {}
    if (node?.type !== 'FunctionDefinition' || meta.isTest) return null
    const name = node.id?.name
    if (!name) return null
    return name === 'main' ? { name, isMain: true } : null
  }

  /**
   * 构造单个 Rust 入口点对象
   * @param filename - 文件路径
   * @param node - FunctionDefinition 节点
   * @param modClos - 模块闭包
   * @param entryName - 入口函数名
   * @returns {any} EntryPoint 对象
   */
  private buildEntryPoint(filename: string, node: any, modClos: any, entryName: string): any {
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
    ep.attribute = 'RustMain'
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
    if (!ast || !modClos) return
    const body = Array.isArray(ast.body) ? ast.body : []
    for (const node of body) {
      const info = this.getEntryPointInfo(node)
      if (!info) continue
      const ep = this.buildEntryPoint(filename, node, modClos, info.name)
      if (ep) this.entryPoints.push(ep)
    }
  }

  /**
   * 分析开始：触发 checker 回调并合并 mainEntryPoints
   */
  startAnalyze(): void {
    if (this.checkerManager && this.checkerManager.checkAtStartOfAnalyze) {
      this.checkerManager.checkAtStartOfAnalyze(this, null, null, null, null)
    }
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
  rustProjectMeta: RustProjectMeta
  rustAstParseManager: Record<string, any>
} {
  return {
    moduleScopes: analyzer.moduleScopes,
    modulePathIndex: analyzer.modulePathIndex,
    inlineModuleScopes: analyzer.inlineModuleScopes,
    rustProjectMeta: analyzer.rustProjectMeta,
    rustAstParseManager: analyzer.rustAstParseManager,
  }
}

module.exports = RustAnalyzer
module.exports.getRustAnalyzerInternals = getRustAnalyzerInternals
