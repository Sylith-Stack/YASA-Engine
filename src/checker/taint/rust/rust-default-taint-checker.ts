const BasicRuleHandler = require('../../common/rules-basic-handler')
const SanitizerChecker = require('../../sanitizer/sanitizer-checker')
const IntroduceTaint = require('../common-kit/source-util')
const { addMatchedSinkCount } = require('../common-kit/sink-util')
const TaintChecker = require('../taint-checker')
const TaintOutputStrategy = require('../../common/output/taint-output-strategy')
const { mergeAToB } = require('../../../util/common-util')
const FileUtil = require('../../../util/file-util')
const { handleException } = require('../../../engine/analyzer/common/exception-handler')
const logger = require('../../../util/logger')(__filename)
const entryPointConfig = require('../../../engine/analyzer/common/entrypoint/current-entrypoint')

const TAINT_TAG_NAME = 'RUST_INPUT'

const RUST_SANITIZER_SCENARIO = {
  FILTER: 'SANITIZER.FILTER_BY_FUNCTIONCALL',
  VALIDATE: 'SANITIZER.VALIDATE_BY_FUNCTIONCALL',
  CALLSTACK: 'SANITIZER.CALLSTACK_HAS_FUNCTIONCALL',
  DEFAULT: 'SANITIZER.DEFAULT',
}

/**
 * 将 Rust CallExpression 的 _meta 路径归一化为点分形式
 * @param expression - AST 表达式
 * @returns {string} 点分路径（无法识别时返回空串）
 */
/**
 * 从路径中移除构造器末段，得到接收者类型路径
 * @param rustPath - :: 分隔路径
 * @returns {string} 点分接收者类型路径
 */
function trimConstructorSegment(rustPath: string): string {
  const segments = rustPath.split('::')
  return segments.length > 1 ? segments.slice(0, -1).join('.') : rustPath
}

/**
 * 拼接 MemberAccess 的路径
 * @param objectPath - 对象路径
 * @param expression - MemberAccess 节点
 * @returns {string} 点分路径
 */
function joinMemberPath(objectPath: string, expression: any): string {
  const property = expression.property?.name || expression.property?.value || ''
  return objectPath && property ? `${objectPath}.${property}` : objectPath || property
}

/**
 * 将 Rust CallExpression 的 _meta 路径归一化为点分形式
 * @param expression - AST 表达式
 * @returns {string} 点分路径（无法识别时返回空串）
 */
function getReceiverTypePath(expression: any): string {
  if (!expression || typeof expression !== 'object') return ''
  const meta = expression._meta || {}
  if (typeof meta.rustPath === 'string' && meta.rustPath) {
    return expression.type === 'CallExpression'
      ? trimConstructorSegment(meta.rustPath)
      : meta.rustPath.replace(/::/g, '.')
  }
  if (expression.type === 'Identifier') return expression.name || ''
  if (expression.type === 'CallExpression') {
    return getReceiverTypePath(meta.isMethodCall ? expression.callee?.object : expression.callee)
  }
  if (expression.type !== 'MemberAccess') return ''
  return joinMemberPath(getReceiverTypePath(expression.object), expression)
}

/**
 * 计算 Rust 调用的点分名，如 std.process.Command.new / std.process.Command.arg
 * @param node - CallExpression 节点
 * @returns {string} 点分调用名
 */
function getRustCallName(node: any): string {
  const meta = node?._meta || {}
  if (typeof meta.rustPath === 'string' && meta.rustPath) return meta.rustPath.replace(/::/g, '.')
  if (meta.isMethodCall && meta.rustMethod) {
    const receiver = getReceiverTypePath(node.callee?.object)
    return receiver ? `${receiver}.${meta.rustMethod}` : meta.rustMethod
  }
  if (node?.callee?.type === 'Identifier') return node.callee.name || ''
  return ''
}

/**
 * 判断 rule.calleeType 是否匹配 Rust 调用名
 * @param rule - 规则项
 * @param callName - 点分调用名
 * @returns {boolean} 是否匹配
 */
function matchRustCalleeType(rule: any, callName: string): boolean {
  if (!rule.calleeType || rule.calleeType === '*') return true
  const calleeType = String(rule.calleeType).replace(/::/g, '.')
  return callName.startsWith(`${calleeType}.`) || callName.endsWith(`.${calleeType}`)
}

/**
 * 判断规则的 scopeFile 是否匹配调用节点文件
 * @param rule - 规则项
 * @param node - AST 节点
 * @returns {boolean} 是否匹配
 */
function matchRustScopeFile(rule: any, node: any): boolean {
  if (!rule.scopeFile || rule.scopeFile === 'all') return true
  const file = String(node?.loc?.sourcefile || '').replace(/\\/g, '/')
  const scopeFile = String(rule.scopeFile).replace(/\\/g, '/').replace(/^\/+/, '')
  if (!file || !scopeFile) return false
  return file === scopeFile || file.endsWith(`/${scopeFile}`) || file.endsWith(scopeFile)
}

/**
 * 判断规则的 scopeFunc 是否匹配当前调用所在函数
 * @param rule - 规则项
 * @param state - 分析状态
 * @returns {boolean} 是否匹配
 */
function matchRustScopeFunc(rule: any, state: any): boolean {
  if (!rule.scopeFunc || rule.scopeFunc === 'all') return true
  const stack = state?.callstack
  if (!Array.isArray(stack) || stack.length === 0) return false
  const frame = stack[stack.length - 1]
  const node = frame?.ast?.fdef || frame?.ast?.node || frame?.ast
  const functionName = node?.id?.name
  return functionName === rule.scopeFunc
}

/**
 * 判断规则是否匹配 Rust 调用
 * @param rule - 规则项
 * @param callName - 点分调用名
 * @param node - CallExpression 节点
 * @param state - 分析状态
 * @returns {boolean} 是否匹配
 */
function matchRustRule(rule: any, callName: string, node?: any, state?: any): boolean {
  if (!rule || !callName) return false
  if (typeof rule.fsig !== 'string' || !rule.fsig) return false
  if (!matchRustScopeFile(rule, node) || !matchRustScopeFunc(rule, state)) return false
  if (rule.fsig === '*' && (!rule.calleeType || rule.calleeType === '*')) return true
  const expected = rule.fsig.replace(/::/g, '.')
  const callLast = callName.split('.').pop()
  const nameMatches =
    expected === callName || expected === callLast || (expected.includes('.') && callName.endsWith(`.${expected}`))
  return nameMatches && matchRustCalleeType(rule, callName)
}

/**
 * 推断 Rust sanitizer 场景
 * @param item - sanitizer 配置项
 * @returns {string} sanitizer 场景
 */
function inferRustSanitizerScenario(item: any): string {
  const scenario = String(item?.sanitizerScenario || '')
  if (scenario.includes('FILTER_BY_FUNCTIONCALL')) return RUST_SANITIZER_SCENARIO.FILTER
  if (scenario.includes('VALIDATE_BY_FUNCTIONCALL')) return RUST_SANITIZER_SCENARIO.VALIDATE
  if (scenario.includes('CALLSTACK_HAS_FUNCTIONCALL')) return RUST_SANITIZER_SCENARIO.CALLSTACK
  let to: string[] = []
  if (Array.isArray(item?.to)) to = item.to
  else if (item?.to) to = [item.to]
  if (to.includes('R')) return RUST_SANITIZER_SCENARIO.FILTER
  if (to.some((value: string) => /^P\d*$/.test(value))) return RUST_SANITIZER_SCENARIO.VALIDATE
  return RUST_SANITIZER_SCENARIO.DEFAULT
}

/**
 * 读取 Rust 默认规则配置
 * @returns {any[]} 规则配置数组
 */
function loadRustDefaultRule(): any[] {
  try {
    const rulePath = FileUtil.getAbsolutePath('./resource/example-rule-config/rule_config_rust.json')
    return FileUtil.loadJSONfile(rulePath) || []
  } catch (e) {
    handleException(e, 'Error occurred in loadRustDefaultRule', 'Error occurred in loadRustDefaultRule')
    return []
  }
}

/**
 * Rust 默认污点分析 checker
 *
 * 最小链路：std::env::args/var 等 source → format!/方法链传播 → std::process::Command 构造/arg sink
 */
class RustDefaultTaintChecker extends TaintChecker {
  private rustSanitizers: any[] = []

  /**
   * 构造 Rust 默认污点 checker 并加载默认规则
   * @param resultManager - 结果管理器
   */
  constructor(resultManager: any) {
    super(resultManager, 'taint_flow_rust_input')
    this.loadDefaultRuleIfNeeded()
  }

  /**
   * 未通过 --ruleConfigFile 提供规则时，自动合并 Rust 默认规则
   */
  loadDefaultRuleIfNeeded(): void {
    if (this.checkerRuleConfigContent?.sources || this.checkerRuleConfigContent?.sinks) return
    const rules = loadRustDefaultRule()
    for (const ruleConfig of rules) {
      const checkerIds = ruleConfig?.checkerIds
      if (Array.isArray(checkerIds) ? checkerIds.includes(this.getCheckerId()) : checkerIds === this.getCheckerId()) {
        mergeAToB(ruleConfig, this.checkerRuleConfigContent)
      }
    }
  }

  /**
   * 读取 ruleConfig 中的 Rust sanitizer 配置并归一化
   * @returns {void}
   */
  private loadRustSanitizers(): void {
    const raw = this.checkerRuleConfigContent?.sanitizers
    const items: any[] = []
    if (Array.isArray(raw)) {
      items.push(...raw)
    } else if (raw && typeof raw === 'object') {
      for (const [type, list] of Object.entries(raw)) {
        if (!Array.isArray(list)) continue
        for (const item of list as any[]) {
          items.push({ ...item, sanitizerType: item.sanitizerType || type })
        }
      }
    }
    this.rustSanitizers = items
      .filter((item: any) => item && item.fsig)
      .map((item: any) => ({
        ...item,
        id: item.id || item.fsig,
        sanitizerScenario: inferRustSanitizerScenario(item),
      }))
  }

  /**
   * 分析开始：注册 source tag
   */
  triggerAtStartOfAnalyze(): void {
    this.addSourceTagForSourceScope(TAINT_TAG_NAME, this.sourceScope.value)
    this.addSourceTagForcheckerRuleConfigContent(TAINT_TAG_NAME, this.checkerRuleConfigContent)
    this.loadRustSanitizers()
  }

  /**
   * 函数调用后：匹配 source 返回值规则
   * @param analyzer - 分析器
   * @param scope - 作用域
   * @param node - CallExpression 节点
   * @param state - 状态
   * @param info - 附加信息
   */
  triggerAtFunctionCallAfter(analyzer: any, scope: any, node: any, state: any, info: any): void {
    const ret = info?.ret
    if (!ret) return
    const callName = getRustCallName(node)
    const rules = this.checkerRuleConfigContent?.sources?.FuncCallReturnValueTaintSource
    if (!Array.isArray(rules)) return
    const isMacro = node?._meta?.isMacro === true
    for (const rule of rules) {
      if (isMacro && rule.includeMacro !== true) continue
      if (matchRustRule(rule, callName, node, state)) {
        IntroduceTaint.markTaintSource(ret, { path: node, kind: TAINT_TAG_NAME, replaceInheritedSource: true })
        break
      }
    }
    this.applyRustSanitizers(analyzer, scope, node, state, info, callName)
  }

  /**
   * 将 FuncCallArgTaintSource 规则匹配到的参数标记为 source
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @param info - 附加信息
   * @param callName - 点分调用名
   * @returns {void}
   */
  private applyRustArgSources(node: any, state: any, info: any, callName: string): void {
    const rules = this.checkerRuleConfigContent?.sources?.FuncCallArgTaintSource
    if (!Array.isArray(rules) || rules.length === 0 || !callName) return
    const isMacro = node?._meta?.isMacro === true
    const fclos = info?.fclos
    const callInfo = info?.callInfo
    for (const rule of rules) {
      if (isMacro && rule.includeMacro !== true) continue
      if (!matchRustRule(rule, callName, node, state)) continue
      const args = BasicRuleHandler.prepareArgs(callInfo, fclos, rule)
      const kind = rule.kind || TAINT_TAG_NAME
      for (const arg of args || []) {
        if (!arg) continue
        IntroduceTaint.markTaintSource(arg, { path: node, kind })
      }
    }
  }

  /**
   * 对已匹配的 Rust sanitizer 规则附加 sanitizer tag
   * @param analyzer - 分析器
   * @param scope - 作用域
   * @param node - CallExpression 节点
   * @param state - 分析状态
   * @param info - 附加信息
   * @param callName - 点分调用名
   * @returns {void}
   */
  private applyRustSanitizers(analyzer: any, scope: any, node: any, state: any, info: any, callName: string): void {
    if (this.rustSanitizers.length === 0 || !callName) return
    const ret = info?.ret
    const fclos = info?.fclos
    const callInfo = info?.callInfo
    const callstack = state?.callstack
    for (const sanitizer of this.rustSanitizers) {
      if (!matchRustRule(sanitizer, callName, node, state)) continue
      if (sanitizer.sanitizerScenario === RUST_SANITIZER_SCENARIO.FILTER) {
        if (ret) SanitizerChecker.addSanitizerInSymbolValue(sanitizer, node, ret, callstack)
      } else if (sanitizer.sanitizerScenario === RUST_SANITIZER_SCENARIO.VALIDATE) {
        const args = BasicRuleHandler.prepareArgs(callInfo, fclos, sanitizer)
        for (const arg of args || []) {
          if (arg) SanitizerChecker.addSanitizerInSymbolValue(sanitizer, node, arg, callstack)
        }
      } else if (sanitizer.sanitizerScenario === RUST_SANITIZER_SCENARIO.CALLSTACK) {
        SanitizerChecker.addSanitizerInCallStack(sanitizer, node, callstack)
      }
    }
  }

  /**
   * 判断标识符 source 规则的上下文范围是否匹配
   * @param rule - TaintSource 规则
   * @param node - Identifier 节点
   * @param entrypoint - 当前入口点
   * @returns {boolean} 是否匹配
   */
  private matchRustSourceContext(rule: any, node: any, entrypoint: any): boolean {
    if (!matchRustScopeFile(rule, node)) return false
    if (!rule.scopeFunc || rule.scopeFunc === 'all') return true
    const entryName = String(entrypoint?.functionName || '')
    if (entryName !== rule.scopeFunc && !entryName.endsWith(`::${rule.scopeFunc}`)) return false
    const epFclos = entrypoint?.entryPointSymVal
    const epNode = epFclos?.ast?.fdef || epFclos?.ast?.node
    const startLine = epNode?.loc?.start?.line
    const endLine = epNode?.loc?.end?.line
    const line = node?.loc?.start?.line
    if (typeof startLine === 'number' && typeof endLine === 'number' && typeof line === 'number') {
      return line >= startLine && line <= endLine
    }
    return true
  }

  /**
   * 标识符阶段：按 TaintSource 规则将参数/变量标记为 source
   * @param analyzer - 分析器
   * @param scope - 作用域
   * @param node - Identifier 节点
   * @param state - 状态
   * @param info - 附加信息
   */
  triggerAtIdentifier(analyzer: any, scope: any, node: any, state: any, info: any): void {
    const res = info?.res
    const rules = this.checkerRuleConfigContent?.sources?.TaintSource
    if (!res || !node?.name || !Array.isArray(rules)) return
    const entrypoint = entryPointConfig.getCurrentEntryPoint?.()
    for (const rule of rules) {
      if (rule?.path !== node.name) continue
      if (!this.matchRustSourceContext(rule, node, entrypoint)) continue
      IntroduceTaint.markTaintSource(res, { path: node, kind: rule.kind || TAINT_TAG_NAME })
    }
  }

  /**
   * 函数调用前：匹配 sink 规则并生成 finding
   * @param analyzer - 分析器
   * @param scope - 作用域
   * @param node - CallExpression 节点
   * @param state - 状态
   * @param info - 附加信息
   */
  triggerAtFunctionCallBefore(analyzer: any, scope: any, node: any, state: any, info: any): void {
    const rules = this.checkerRuleConfigContent?.sinks?.FuncCallTaintSink
    if (!Array.isArray(rules) || rules.length === 0) return
    const callName = getRustCallName(node)
    if (!callName) return
    this.applyRustArgSources(node, state, info, callName)
    const fclos = info?.fclos
    const callInfo = info?.callInfo
    const isMacro = node?._meta?.isMacro === true
    const rule = rules.find(
      (item: any) => matchRustRule(item, callName, node, state) && !(isMacro && item.includeMacro !== true)
    )
    if (!rule) return
    addMatchedSinkCount(1)

    const args = BasicRuleHandler.prepareArgs(callInfo, fclos, rule)
    const sanitizers = SanitizerChecker.findSanitizerByIds(rule.sanitizerIds)
    const matches = SanitizerChecker.findTagAndMatchedSanitizer(
      node,
      fclos,
      args,
      scope,
      TAINT_TAG_NAME,
      true,
      sanitizers
    )
    if (!matches) return
    const ruleSanitizerIds = new Set(Array.isArray(rule.sanitizerIds) ? rule.sanitizerIds : [])
    const directSanitized =
      ruleSanitizerIds.size > 0 &&
      (args || []).some((arg: any) => {
        const tags = arg?.taint?.getSanitizerTags?.() || []
        return tags.some((tag: any) => tag?.id && ruleSanitizerIds.has(tag.id))
      })
    if (directSanitized) return
    for (const matched of matches) {
      const { nd, matchedSanitizerTags } = matched
      let ruleName = rule.fsig
      if (typeof rule.attribute !== 'undefined') {
        const attrStr = Array.isArray(rule.attribute) ? rule.attribute.join(',') : rule.attribute
        ruleName += `\nSINK Attribute: ${attrStr}`
      }
      const finding = this.buildTaintFinding(
        this.getCheckerId(),
        this.desc,
        node,
        nd,
        fclos,
        TAINT_TAG_NAME,
        ruleName,
        matchedSanitizerTags,
        state?.callstack,
        state?.callsites
      )
      if (!TaintOutputStrategy.isNewFinding(this.resultManager, finding)) continue
      this.resultManager.newFinding(finding, TaintOutputStrategy.outputStrategyId)
      break
    }
    logger.trace(`[rust-checker] matched sink ${callName} args=${args.length}`)
  }
}

module.exports = RustDefaultTaintChecker
module.exports.TAINT_TAG_NAME = TAINT_TAG_NAME
module.exports.getRustCallName = getRustCallName
