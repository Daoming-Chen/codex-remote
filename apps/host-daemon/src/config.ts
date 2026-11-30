import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import {validCodexWorkerSettings,type CodexWorkerSettings} from '../../../packages/protocol/orchestration.ts'

interface AcpCommand {
  enabled?: boolean
  command?: string
  args?: string[]
  cwd?: string
}

interface AcpBackend extends AcpCommand { id: string }

export interface HostDaemonConfig {
  deviceName: string
  serverUrl: string
  dataDir: string
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  forceRelay: boolean
  detachedApprovalGraceSec: number
  codex: { enabled: boolean; binary?: string; workerDefaults?: CodexWorkerSettings }
  antigravity: AcpCommand & { enabled: boolean }
  acpBackends: AcpBackend[]
  loopback: { ports: number[] }
  terminal: { enabled: boolean }
}

export class HostConfigError extends Error {}

export function defaultHostDaemonConfig(): HostDaemonConfig {
  return {
    deviceName: hostname(),
    serverUrl: 'https://dsh.r2049.cn',
    dataDir: join(homedir(), '.codex-remote-host'),
    logLevel: 'info',
    forceRelay: false,
    detachedApprovalGraceSec: 300,
    codex: { enabled: true },
    antigravity: { enabled: true },
    acpBackends: [],
    loopback: { ports: [] },
    terminal: { enabled: false },
  }
}

export function resolveDataDir(dataDir: string, configPath: string, homeDir = homedir()): string {
  if (/^~[/\\]/.test(dataDir)) return join(homeDir, dataDir.slice(2).replace(/[/\\]/g, sep))
  return resolve(dirname(configPath), dataDir)
}

export async function ensureConfigFile(configPath: string, force = false): Promise<boolean> {
  await mkdir(dirname(configPath), { recursive: true })
  try {
    await writeFile(configPath, JSON.stringify(defaultHostDaemonConfig(), null, 2) + '\n', {
      flag: force ? 'w' : 'wx',
      mode: 0o600,
    })
    return true
  } catch (error) {
    if (!force && (error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw new HostConfigError('Unable to write host config.')
  }
}

function invalid(field: string, expected: string): never {
  throw new HostConfigError(`Invalid host config ${field}. Expected ${expected}.`)
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(field, 'an object')
  return value as Record<string, unknown>
}

function string(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) invalid(field, 'a non-empty string')
  return value
}

function boolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invalid(field, 'a boolean')
  return value
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(field, `an integer from ${min} to ${max}`)
  }
  return value
}

function array(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) invalid(field, 'an array')
  return value
}

function acpCommand(value: Record<string, unknown>, field: string): AcpCommand {
  const args = value.args === undefined ? undefined : array(value.args, `${field}.args`).map(item => {
    if (typeof item !== 'string' || item.includes('\0')) invalid(`${field}.args`, 'strings')
    return item
  })
  return {
    ...(args === undefined ? {} : { args }),
    ...optional('enabled', boolean(value.enabled, `${field}.enabled`)),
    ...optional('command', string(value.command, `${field}.command`)),
    ...optional('cwd', string(value.cwd, `${field}.cwd`)),
  }
}

function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : { [key]: value } as Record<K, V>
}

export async function loadHostDaemonConfig(configPath: string): Promise<HostDaemonConfig> {
  let raw: string
  try {
    raw = await readFile(configPath, 'utf8')
  } catch {
    throw new HostConfigError('Unable to read host config. Use init-config to create it.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    throw new HostConfigError('Invalid host config JSON.')
  }
  const defaults = defaultHostDaemonConfig()
  const cfg = object(parsed, 'root')
  const logLevel = cfg.logLevel === undefined ? defaults.logLevel : cfg.logLevel
  if (logLevel !== 'debug' && logLevel !== 'info' && logLevel !== 'warn' && logLevel !== 'error') {
    invalid('logLevel', 'debug, info, warn, or error')
  }
  const url = URL.parse(string(cfg.serverUrl, 'serverUrl') ?? defaults.serverUrl)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username || url.password || url.href !== url.origin + '/') {
    invalid('serverUrl', 'an HTTP or HTTPS origin without credentials, path, query, or fragment')
  }
  const codex = object(cfg.codex === undefined ? {} : cfg.codex, 'codex')
  const workerDefaults=codex.workerDefaults
  if(workerDefaults!==undefined&&!validCodexWorkerSettings(workerDefaults))invalid('codex.workerDefaults','Codex worker model, effort, and service tier settings')
  const antigravity = acpCommand(object(cfg.antigravity === undefined ? {} : cfg.antigravity, 'antigravity'), 'antigravity')
  const terminal = object(cfg.terminal === undefined ? {} : cfg.terminal, 'terminal')
  const loopback = object(cfg.loopback === undefined ? {} : cfg.loopback, 'loopback')
  const ports = loopback.ports === undefined ? [] : array(loopback.ports, 'loopback.ports')
    .map(port => integer(port, 'loopback.ports', 1, 65535))
  const acpBackends = cfg.acpBackends === undefined ? [] : array(cfg.acpBackends, 'acpBackends').map((item, index) => {
    const field = `acpBackends[${index}]`
    const backend = object(item, field)
    const id = string(backend.id, `${field}.id`)
    if (id === undefined || !/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(id)) invalid(`${field}.id`, 'an ACP backend ID')
    return { id: id.toLowerCase(), ...acpCommand(backend, field) }
  })
  return {
    deviceName: string(cfg.deviceName, 'deviceName') ?? defaults.deviceName,
    serverUrl: url.origin,
    dataDir: resolveDataDir(string(cfg.dataDir, 'dataDir') ?? defaults.dataDir, configPath),
    logLevel,
    forceRelay: boolean(cfg.forceRelay, 'forceRelay') ?? defaults.forceRelay,
    detachedApprovalGraceSec: cfg.detachedApprovalGraceSec === undefined ? defaults.detachedApprovalGraceSec
      : integer(cfg.detachedApprovalGraceSec, 'detachedApprovalGraceSec', 0, 600),
    codex: {
      enabled: boolean(codex.enabled, 'codex.enabled') ?? defaults.codex.enabled,
      ...optional('binary', string(codex.binary, 'codex.binary')),
      ...optional('workerDefaults', workerDefaults),
    },
    antigravity: { ...antigravity, enabled: antigravity.enabled ?? defaults.antigravity.enabled },
    acpBackends,
    loopback: { ports: [...new Set(ports)] },
    terminal: { enabled: boolean(terminal.enabled, 'terminal.enabled') ?? defaults.terminal.enabled },
  }
}

export function toResolvedPluginConfigInput(cfg: HostDaemonConfig) {
  const backends: AcpBackend[] = [{ id: 'antigravity', ...cfg.antigravity }]
  const ids = new Set(['antigravity'])
  for (const backend of cfg.acpBackends) {
    const id = backend.id.toLowerCase()
    if (ids.has(id)) continue
    ids.add(id)
    backends.push({ ...backend, id })
  }
  return {
    role: 'host' as const,
    enabled: true,
    serverUrl: cfg.serverUrl,
    deviceName: cfg.deviceName,
    logLevel: cfg.logLevel,
    forceRelay: cfg.forceRelay,
    detachedApprovalGraceSec: cfg.detachedApprovalGraceSec,
    loopback: cfg.loopback,
    terminal: cfg.terminal,
    codex: cfg.codex,
    acp: { enabled: backends.some(backend => backend.enabled !== false), backends },
  }
}
