/**
 * Rust 基础内置类型/方法返回类型模型
 * 仅提供轻量类型传递，不执行完整泛型实例化或标准库语义模拟。
 */

const RUST_SELF_RETURNING_METHODS = new Set([
  'read',
  'write',
  'append',
  'truncate',
  'create',
  'create_new',
  'clone',
  'as_ref',
  'as_mut',
  'header',
  'query',
  'body',
  'timeout',
  'basic_auth',
  'bearer_auth',
  'arg',
  'args',
  'env',
  'envs',
  'current_dir',
  'unwrap',
  'expect',
  'unwrap_or',
  'unwrap_or_else',
  'unwrap_or_default',
  'unwrap_unchecked',
])

const PATH_BUILDER_METHODS = new Set(['join', 'with_file_name', 'with_extension', 'to_path_buf'])

const REQWEST_CLIENT_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'request'])

const RUST_CONTAINER_WRITE_METHODS = new Set(['push', 'insert', 'append', 'extend', 'put', 'add', 'set'])

const RUST_FUNCTION_RETURN_TYPES: Record<string, string> = {
  'std::io::stdin': 'std::io::Stdin',
  'tokio::io::stdin': 'tokio::io::Stdin',
  'ureq::builder': 'ureq::AgentBuilder',
  'ureq::agent': 'ureq::Agent',
  'reqwest::Client::builder': 'reqwest::ClientBuilder',
  'reqwest::blocking::Client::builder': 'reqwest::blocking::ClientBuilder',
  'awc::Client::builder': 'awc::ClientBuilder',
}

const RUST_BUILDER_BUILD_RETURN_TYPES: Record<string, string> = {
  'ureq.AgentBuilder': 'ureq::Agent',
  'reqwest.ClientBuilder': 'reqwest::Client',
  'reqwest.blocking.ClientBuilder': 'reqwest::blocking::Client',
  'awc.ClientBuilder': 'awc::Client',
}

const RUST_CALLBACK_METHODS = new Set([
  'map',
  'and_then',
  'or_else',
  'unwrap_or_else',
  'for_each',
  'filter',
  'filter_map',
  'flat_map',
  'inspect',
  'any',
  'all',
  'find',
  'find_map',
  'retain',
  'try_for_each',
  'sort_by',
  'sort_by_key',
  'take_while',
  'skip_while',
  'fold',
])

/**
 * 从大写开头的 owner 路径推断关联函数返回类型
 * @param rustPath - 规范化调用路径（`::` 或 `.` 分隔）
 * @returns {string} 返回类型路径（无法推断时返回空串）
 */
function inferRustPathCallResultType(rustPath: string): string {
  if (!rustPath) return ''
  const separator = rustPath.includes('::') ? '::' : '.'
  const parts = rustPath.split(separator).filter(Boolean)
  if (parts.length < 2) return ''
  const owner = parts[parts.length - 2] || ''
  if (!/^[A-Z]/.test(owner)) return ''
  return parts.slice(0, -1).join('::')
}

/**
 * 推断标准 Path/PathBuf 方法返回类型
 * @param dotted - 点分 receiver 类型
 * @param methodName - 方法名
 * @returns {string} 返回类型路径
 */
function inferRustPathMethodReturnType(dotted: string, methodName: string): string {
  if ((dotted === 'std.path.Path' || dotted === 'std.path.PathBuf') && PATH_BUILDER_METHODS.has(methodName)) {
    return 'std::path::PathBuf'
  }
  if (dotted === 'std.path.Path' && (methodName === 'parent' || methodName === 'as_path')) {
    return 'std::path::Path'
  }
  if (dotted === 'std.path.PathBuf' && methodName === 'as_path') return 'std::path::Path'
  return ''
}

/**
 * 推断 reqwest 客户端相关方法返回类型
 * @param dotted - 点分 receiver 类型
 * @param methodName - 方法名
 * @returns {string} 返回类型路径
 */
function inferRustHttpMethodReturnType(dotted: string, methodName: string): string {
  if (!REQWEST_CLIENT_METHODS.has(methodName)) return ''
  if (dotted === 'reqwest.Client') return 'reqwest::RequestBuilder'
  if (dotted === 'reqwest.blocking.Client') return 'reqwest::blocking::RequestBuilder'
  return ''
}

/**
 * 推断 String 方法返回类型
 * @param dotted - 点分 receiver 类型
 * @param cleaned - 去引用后的类型路径
 * @param methodName - 方法名
 * @returns {string} 返回类型路径
 */
function inferRustStringMethodReturnType(dotted: string, cleaned: string, methodName: string): string {
  if (!dotted.endsWith('.String')) return ''
  if (!['trim', 'replace', 'to_owned', 'to_string', 'to_lowercase', 'to_uppercase'].includes(methodName)) {
    return ''
  }
  return cleaned
}

/**
 * 推断 Rust 方法调用的返回类型路径
 * @param receiverType - receiver 类型路径
 * @param methodName - 方法名
 * @returns {string} 返回类型路径（无法推断时返回空串）
 */
function inferRustMethodReturnType(receiverType: string, methodName: string): string {
  if (!receiverType || !methodName) return ''
  const cleaned = String(receiverType).replace(/^&(?:mut )?/, '')
  const dotted = cleaned.replace(/::/g, '.')
  if (!dotted) return ''
  if (methodName === 'build') {
    const builtType = RUST_BUILDER_BUILD_RETURN_TYPES[dotted]
    if (builtType) return builtType
  }
  if (RUST_SELF_RETURNING_METHODS.has(methodName)) return cleaned
  const segments = dotted.split('.')
  if (dotted.endsWith('.OpenOptions') && methodName === 'open') {
    segments[segments.length - 1] = 'File'
    return segments.join('::')
  }
  return (
    inferRustPathMethodReturnType(dotted, methodName) ||
    inferRustHttpMethodReturnType(dotted, methodName) ||
    inferRustStringMethodReturnType(dotted, cleaned, methodName)
  )
}

module.exports = {
  RUST_SELF_RETURNING_METHODS,
  RUST_CONTAINER_WRITE_METHODS,
  RUST_CALLBACK_METHODS,
  RUST_FUNCTION_RETURN_TYPES,
  inferRustPathCallResultType,
  inferRustMethodReturnType,
}
