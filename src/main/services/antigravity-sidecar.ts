import { constants as fsConstants, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AntigravitySidecarStatus } from '../../shared/capsule'
import { resolveAntigravityQuotaFilePath } from './antigravity-quota.ts'
import { logDiag } from './diag-log.ts'

export const ANTIGRAVITY_SIDECAR_PLUGIN_DIR_NAME = 'codex-status-quota-bridge'
const SIDECAR_RESOURCE_MISSING = '未找到内置的 Antigravity Sidecar 插件资源目录'

const REQUIRED_RELATIVE_FILES = [
  'plugin.json',
  path.join('sidecars', 'quota-bridge', 'sidecar.json'),
  path.join('sidecars', 'quota-bridge', 'bridge.mjs')
] as const

interface SidecarInstallOptions {
  resourcesPath?: string
  sourceDir?: string
  installDir?: string
  quotaFilePath?: string
}

export function resolveAntigravityPluginInstallDir(homeDir = os.homedir()): string {
  return path.join(homeDir, '.gemini', 'config', 'plugins', ANTIGRAVITY_SIDECAR_PLUGIN_DIR_NAME)
}

export async function resolveBundledSidecarSourceDir(
  resourcesPath?: string
): Promise<string | undefined> {
  if (resourcesPath !== undefined) {
    const sourceDir = path.join(resourcesPath, 'antigravity-sidecar')
    return (await hasRequiredPluginFiles(sourceDir)) ? sourceDir : undefined
  }

  const moduleDir =
    typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(moduleDir, '../../../resources/antigravity-sidecar'),
    path.resolve(moduleDir, '../../resources/antigravity-sidecar')
  ]

  for (const candidate of candidates) {
    if (await hasRequiredPluginFiles(candidate)) {
      return candidate
    }
  }
  return undefined
}

export async function getAntigravitySidecarStatus(options?: {
  installDir?: string
  quotaFilePath?: string
}): Promise<AntigravitySidecarStatus> {
  const installDir = options?.installDir ?? resolveAntigravityPluginInstallDir()
  const quotaFilePath = options?.quotaFilePath ?? resolveAntigravityQuotaFilePath()
  const [installed, nodeOnPath] = await Promise.all([
    hasRequiredPluginFiles(installDir),
    hasNodeOnPath()
  ])
  return {
    installed,
    installDir,
    quotaFilePath,
    nodeOnPath
  }
}

export async function installAntigravitySidecar(
  options?: SidecarInstallOptions
): Promise<AntigravitySidecarStatus> {
  const status = await getAntigravitySidecarStatus(options)
  const { installDir } = status
  const sourceDir =
    options?.sourceDir ?? (await resolveBundledSidecarSourceDir(options?.resourcesPath))

  if (!sourceDir) {
    logDiag(`antigravity-sidecar install error=${JSON.stringify(SIDECAR_RESOURCE_MISSING)}`)
    return { ...status, error: SIDECAR_RESOURCE_MISSING }
  }

  try {
    for (const relPath of REQUIRED_RELATIVE_FILES) {
      const src = path.join(sourceDir, relPath)
      const dest = path.join(installDir, relPath)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.copyFile(src, dest)
    }
    logDiag(`antigravity-sidecar installed dir=${JSON.stringify(installDir)}`)
    return { ...status, installed: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logDiag(`antigravity-sidecar install error=${JSON.stringify(message)}`)
    return {
      ...status,
      installed: await hasRequiredPluginFiles(installDir),
      error: `安装 Sidecar 插件失败：${message}`
    }
  }
}

export async function ensureAntigravitySidecarInstalled(
  options?: SidecarInstallOptions
): Promise<AntigravitySidecarStatus> {
  const installDir = options?.installDir ?? resolveAntigravityPluginInstallDir()
  const quotaFilePath = options?.quotaFilePath ?? resolveAntigravityQuotaFilePath()
  const sourceDir =
    options?.sourceDir ?? (await resolveBundledSidecarSourceDir(options?.resourcesPath))

  if (!sourceDir) {
    const status = await getAntigravitySidecarStatus({ installDir, quotaFilePath })
    return { ...status, error: SIDECAR_RESOURCE_MISSING }
  }

  if (await isInstalledUpToDate(sourceDir, installDir)) {
    return getAntigravitySidecarStatus({ installDir, quotaFilePath })
  }

  return installAntigravitySidecar({ sourceDir, installDir, quotaFilePath })
}

async function hasNodeOnPath(): Promise<boolean> {
  const executable = process.platform === 'win32' ? 'node.exe' : 'node'
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, '$1')
    if (!path.isAbsolute(directory)) continue
    const candidate = path.join(directory, executable)
    try {
      if (!(await fs.stat(candidate)).isFile()) continue
      await fs.access(candidate, fsConstants.X_OK)
      return true
    } catch {
      // 继续检查 PATH 中的下一项。
    }
  }
  return false
}

async function isInstalledUpToDate(sourceDir: string, installDir: string): Promise<boolean> {
  for (const relPath of REQUIRED_RELATIVE_FILES) {
    try {
      const [srcBuf, destBuf] = await Promise.all([
        fs.readFile(path.join(sourceDir, relPath)),
        fs.readFile(path.join(installDir, relPath))
      ])
      if (!srcBuf.equals(destBuf)) return false
    } catch {
      return false
    }
  }
  return true
}

async function hasRequiredPluginFiles(rootDir: string): Promise<boolean> {
  for (const relPath of REQUIRED_RELATIVE_FILES) {
    try {
      const stat = await fs.stat(path.join(rootDir, relPath))
      if (!stat.isFile()) return false
    } catch {
      return false
    }
  }
  return true
}
