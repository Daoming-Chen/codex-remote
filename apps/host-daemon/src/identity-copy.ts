import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const identityFiles = ['device.json', 'device.key', 'server-credentials.json'] as const
const importFiles = [...identityFiles, 'trusted-peers.json', 'pairing-host-only.json'] as const
type ImportFile = typeof importFiles[number]

export class IdentityImportError extends Error {}

interface SourceOptions {
  fromDir?: string
  serverUrl: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
}

export function scopedHostDirectory(rootDir: string, serverUrl: string): string {
  const scope = createHash('sha256').update(new URL(serverUrl).origin).digest('hex').slice(0, 24)
  return join(rootDir, 'servers', scope, 'host')
}

async function fileStat(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }
}

export async function resolveDshSourceDirectory({
  fromDir, serverUrl, env = process.env, homeDir = homedir(),
}: SourceOptions): Promise<string | undefined> {
  const dshHome = env.DSH_HOME || join(homeDir, '.dsh')
  const roots = fromDir === undefined
    ? [join(dshHome, 'ds-harness-remote'), join(dshHome, 'remote')]
    : [fromDir]
  for (const root of roots) {
    for (const directory of [scopedHostDirectory(root, serverUrl), root]) {
      if (!(await fileStat(directory))?.isDirectory()) continue
      const [device, key] = await Promise.all(identityFiles.slice(0, 2).map(name => fileStat(join(directory, name))))
      if (device?.isFile() && key?.isFile()) return directory
    }
  }
}

async function readRegularFile(path: string): Promise<Buffer | undefined> {
  const checked = await fileStat(path)
  if (!checked?.isFile()) return
  const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW
  const handle = await open(path, constants.O_RDONLY | noFollow)
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.ino !== checked.ino || opened.dev !== checked.dev) {
      throw new IdentityImportError('An identity file changed while it was being read. Stop DeepSeek Harness and retry.')
    }
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

function metadata(data: Buffer | undefined, file: ImportFile): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(data?.toString('utf8') ?? '')
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // Parser errors may include snippets of private files.
  }
  throw new IdentityImportError(`Invalid ${file}. Check the exported Host identity files.`)
}

async function publishFiles(target: string, files: Map<ImportFile, Buffer>, force: boolean): Promise<void> {
  const lock = join(target, 'device.lock')
  const acquired = await open(lock, 'wx', 0o600).catch(() => {
    throw new IdentityImportError('Unable to lock the target identity. Stop the standalone host and retry.')
  })
  let staging: string | undefined
  let preserveStaging = false
  try {
    try {
      await acquired.writeFile(`${process.pid}\n`)
    } finally {
      await acquired.close()
    }
    const existing = new Set<ImportFile>()
    for (const name of importFiles) {
      const entry = await fileStat(join(target, name))
      if (!entry) continue
      if (!force && identityFiles.some(file => file === name)) {
        throw new IdentityImportError('Target identity files already exist. Stop the standalone host and use --force to replace them.')
      }
      if (!force && !files.has(name)) continue
      if (!entry.isFile()) throw new IdentityImportError('A target identity path is occupied by a link or a non-file.')
      existing.add(name)
    }
    staging = await mkdtemp(join(target, '.import-'))
    const dir = staging
    for (const [name, data] of files) await writeFile(join(dir, name), data, { mode: 0o600 })
    const backedUp: ImportFile[] = []
    const published: ImportFile[] = []
    try {
      for (const name of existing) {
        await rename(join(target, name), join(dir, name + '.bak'))
        backedUp.push(name)
      }
      for (const name of files.keys()) {
        await rename(join(dir, name), join(target, name))
        published.push(name)
      }
    } catch (error) {
      try {
        for (const name of published) await rm(join(target, name))
        for (const name of backedUp) await rename(join(dir, name + '.bak'), join(target, name))
      } catch {
        preserveStaging = true
        throw new IdentityImportError('Import rollback failed. Recovery files remain in the target identity directory.')
      }
      throw error
    }
  } finally {
    try {
      if (staging && !preserveStaging) await rm(staging, { recursive: true, force: true })
    } finally {
      await rm(lock, { force: true })
    }
  }
}

interface ImportOptions extends Omit<SourceOptions, 'fromDir'> {
  sourceDir?: string
  targetDataDir: string
  force?: boolean
}

export async function importDshIdentity({ sourceDir: fromDir, targetDataDir, force, ...options }: ImportOptions) {
  try {
    const sourceDir = await resolveDshSourceDirectory({ ...options, fromDir })
    if (!sourceDir) {
      throw new IdentityImportError('找不到完整的 DSH Host 身份。 No complete DSH Host identity found. Pass --from with a directory containing device.json and device.key.')
    }
    const files = new Map<ImportFile, Buffer>()
    for (const name of importFiles) {
      const data = await readRegularFile(join(sourceDir, name))
      if (data !== undefined) files.set(name, data)
    }
    const device = metadata(files.get('device.json'), 'device.json')
    const { schemaVersion, deviceId, publicKey } = device
    const deviceName = device.name ?? device.deviceName
    if (schemaVersion !== 1 || typeof deviceId !== 'string' || !deviceId.trim() ||
        typeof publicKey !== 'string' || !publicKey.trim() || !files.get('device.key')?.toString('utf8').trim()) {
      throw new IdentityImportError('DSH Host 身份文件无效。 The DSH Host identity files are invalid or incomplete.')
    }
    const credentialsFile = files.get('server-credentials.json')
    const credentials = credentialsFile === undefined ? undefined : metadata(credentialsFile, 'server-credentials.json')
    const credentialsServerMismatch = typeof credentials?.serverUrl === 'string' &&
      URL.parse(credentials.serverUrl)?.origin !== new URL(options.serverUrl).origin
    const targetDir = scopedHostDirectory(targetDataDir, options.serverUrl)
    await mkdir(targetDir, { recursive: true, mode: 0o700 })
    if (!(await fileStat(targetDir))?.isDirectory() || (await realpath(sourceDir)) === (await realpath(targetDir))) {
      throw new IdentityImportError('Choose a separate standalone Host data directory for the import.')
    }
    await publishFiles(targetDir, files, force === true)
    return {
      sourceDir,
      targetDir,
      copiedFiles: [...files.keys()],
      deviceId,
      deviceName: typeof deviceName === 'string' ? deviceName : undefined,
      hasCredentials: credentialsFile !== undefined,
      account: typeof credentials?.account === 'string' ? credentials.account : undefined,
      credentialsServerMismatch,
    }
  } catch (error) {
    if (error instanceof IdentityImportError) throw error
    throw new IdentityImportError('Unable to import DSH Host identity. Check directory permissions and stop both hosts before retrying.')
  }
}
