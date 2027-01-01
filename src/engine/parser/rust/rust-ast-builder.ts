/* eslint-disable @typescript-eslint/no-require-imports */
const ChildProcess = require('child_process')
const path = require('path')
const fs = require('fs')
const os = require('os')
const { handleException } = require('../../analyzer/common/exception-handler')
const { resolveUastBinaryPath } = require('../../../util/file-util')

interface RustAstBuilderOptions {
  language?: string
  single?: boolean
  uastSDKPath?: string
  ASTFileOutput?: string
  dumpAST?: boolean
  dumpAllAST?: boolean
  metadataPath?: string
  metadata?: string
  noCargoMetadata?: boolean
  noCargoMeta?: boolean
}

/**
 * 解析 uast4rs 二进制路径
 * @param options - 构建选项
 * @returns {string} 二进制路径
 */
function resolveRustBinary(options: RustAstBuilderOptions): string {
  const devPath = path.join(__dirname, '../../../../deps/uast4rs/uast4rs')
  const binaryPath = resolveUastBinaryPath({
    uastSDKPath: options.uastSDKPath,
    binaryName: 'uast4rs',
    devPath,
  })
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    throw new Error('uast4rs binary not found, please check uastSDKPath configuration')
  }
  return binaryPath
}

/**
 * 构建 Rust UAST
 * @param rootDir - 根目录或单个源文件路径
 * @param options - 构建选项
 * @param uastOutputPath - UAST 输出路径
 * @param single - 是否单文件模式
 */
function buildUastRust(rootDir: string, options: RustAstBuilderOptions, uastOutputPath: string, single: boolean): void {
  options = options || {}
  if (options.language && options.language !== 'rust') {
    throw new Error(`Rust AST Builder received wrong language type: ${options.language}`)
  }

  const binaryPath = resolveRustBinary(options)
  fs.mkdirSync(path.dirname(uastOutputPath), { recursive: true })
  const args = ['--rootDir', rootDir, '--output', uastOutputPath]
  if (single) args.push('--singleFileParse')
  if (options.noCargoMetadata || options.noCargoMeta) args.push('--no-cargo-metadata')
  const metadataPath = options.metadataPath || options.metadata
  if (metadataPath) args.push('--metadata', metadataPath)

  try {
    ChildProcess.execFileSync(binaryPath, args, {
      maxBuffer: 5 * 1024 * 1024 * 1024, // 5GB
    })
  } catch (e) {
    handleException(
      e,
      'Error occurred in rust-ast-builder.buildUastRust',
      'Error occurred in rust-ast-builder.buildUastRust'
    )
    throw e
  }
}

/**
 * 删除 UAST 临时文件
 * @param uastFilePath - 文件路径
 */
function deleteUAST(uastFilePath: string): void {
  try {
    const stats = fs.statSync(uastFilePath)
    if (stats.isFile()) {
      fs.unlinkSync(uastFilePath)
    }
  } catch (e) {
    handleException(
      e,
      '[rust-ast-builder] 删除 uast.json 文件时发生错误',
      '[rust-ast-builder] 删除 uast.json 文件时发生错误'
    )
  }
}

/**
 * 解析 uast4rs 输出文件
 * @param uastFilePath - 输出文件路径
 * @param options - 构建选项
 * @returns {any} 解析结果
 */
function readUastOutput(uastFilePath: string, options: RustAstBuilderOptions): any {
  const data = fs.readFileSync(uastFilePath, 'utf8')
  const obj = JSON.parse(data)
  if (options.dumpAST || options.dumpAllAST) {
    const { deleteParent } = require('../../../util/ast-util')
    deleteParent(obj)
  } else if (fs.existsSync(uastFilePath)) {
    deleteUAST(uastFilePath)
  }
  return obj
}

/**
 * 计算 UAST 输出文件路径
 * @param options - 构建选项
 * @returns {string} 输出路径
 */
function resolveUastFilePath(options: RustAstBuilderOptions): string {
  if (options.ASTFileOutput) {
    return path.isAbsolute(options.ASTFileOutput)
      ? options.ASTFileOutput
      : path.resolve(process.cwd(), options.ASTFileOutput)
  }
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-uast-rust-')), 'uast.json')
}

/**
 * 解析单个 Rust 文件（统一接口）
 * @param filepath - 文件路径
 * @param options - 解析选项
 * @returns {any} CompileUnit AST
 */
function parseSingleFile(filepath: string, options?: RustAstBuilderOptions): any {
  const opts = { ...options, single: true }
  if (!filepath) {
    throw new Error('Rust single file parsing requires sourcefile in options')
  }
  const uastFilePath = resolveUastFilePath(opts)
  if (fs.existsSync(uastFilePath)) deleteUAST(uastFilePath)
  buildUastRust(filepath, opts, uastFilePath, true)
  return readUastOutput(uastFilePath, opts)
}

/**
 * 解析 Rust 项目（统一接口）
 * @param rootDir - 项目根目录
 * @param options - 解析选项
 * @returns {Promise<any>} 包含 packageInfo/moduleName/crates/workspace/diagnostics 的结果
 */
async function parseProject(rootDir: string, options?: RustAstBuilderOptions): Promise<any> {
  const opts = options || {}
  const uastFilePath = resolveUastFilePath(opts)
  if (fs.existsSync(uastFilePath)) deleteUAST(uastFilePath)
  try {
    buildUastRust(rootDir, opts, uastFilePath, false)
    const obj = readUastOutput(uastFilePath, opts)
    if (Array.isArray(obj)) {
      return { packageInfo: obj[0], moduleName: obj[1] }
    }
    return obj
  } catch (e) {
    if (fs.existsSync(uastFilePath)) deleteUAST(uastFilePath)
    handleException(e, '[rust-ast-builder] 解析 Rust AST 时发生错误', '[rust-ast-builder] 解析 Rust AST 时发生错误')
    return null
  }
}

module.exports = {
  parseSingleFile,
  parseProject,
}
