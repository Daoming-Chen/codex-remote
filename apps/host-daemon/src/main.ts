import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { runCli } from '../../../vendor/ds-harness-remote/packages/plugin/src/cli.ts'
import { resolveConfig } from '../../../vendor/ds-harness-remote/packages/plugin/src/config.ts'
import { IdentityStore, serverStorageDirectory } from '../../../vendor/ds-harness-remote/packages/plugin/src/identity-store.ts'
import { SafeLogger } from '../../../vendor/ds-harness-remote/packages/plugin/src/logging.ts'
import { HostServerApi } from '../../../vendor/ds-harness-remote/packages/plugin/src/server-api.ts'
import { ServerCredentialStore } from '../../../vendor/ds-harness-remote/packages/plugin/src/server-credentials.ts'
import { HostPluginRuntime } from '../../../vendor/ds-harness-remote/packages/plugin/src/service.ts'
import { ensureConfigFile, HostConfigError, loadHostDaemonConfig, toResolvedPluginConfigInput, type HostDaemonConfig } from './config.ts'
import { IdentityImportError, importDshIdentity } from './identity-copy.ts'
import { createStandaloneCodexGateway } from './standalone-gateway.ts'

const defaultConfigPath = join(import.meta.dirname, 'config.json')
const help = `Standalone Remote Host

Usage: npm run host -- [command] [--config <path>]

  start [--allow-unauthorized]      Start the Host (default command)
  import-dsh-identity [--from <dir>] [--force]
                                    Copy an existing DeepSeek Harness Host identity
  status                            Read local identity and authorization status
  login [provider|list]             Sign in by QR code or list providers
  reset-identity                    Replace the local identity and clear authorization
  init-config [--force]              Write default JSON configuration
  help                              Show this help

The default config is host/config.json. Stop the running Host before replacing
its identity. Quit DeepSeek Harness before importing and starting a copied identity.`

class CommandError extends Error {}

function parseCommand() {
  return parseArgs({
    options: {
      config: { type: 'string' },
      from: { type: 'string' },
      force: { type: 'boolean' },
      'allow-unauthorized': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  })
}

function pluginConfig(cfg: HostDaemonConfig) {
  const input = toResolvedPluginConfigInput(cfg)
  const server = new URL(cfg.serverUrl)
  try {
    const resolved = resolveConfig({
      ...input,
      loopback: { ports: [] },
      httpServerAllowlist: server.protocol === 'http:' ? [server.hostname.replace(/^\[|\]$/g, '')] : [],
    }, {})
    // The plugin couples Codex enablement to the shared ACP switch and enables
    // extra built-in ACP backends by default. Standalone opts in per backend.
    resolved.codex = { enabled: cfg.codex.enabled, binary: cfg.codex.binary ?? 'codex' }
    if (resolved.acp) {
      const enabled = new Set(input.acp.backends.filter(backend => backend.enabled !== false).map(backend => backend.id))
      resolved.acp.backends = resolved.acp.backends.filter(backend => enabled.has(backend.id))
    }
    resolved.loopback = cfg.loopback
    return resolved
  } catch {
    throw new HostConfigError('Host config exceeds a runtime limit or contains an unsupported server or backend setting.')
  }
}

async function regularLocalFile(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isFile()) throw new CommandError('A Host identity path is occupied by a link or a non-file.')
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function print(value: Record<string, unknown>) {
  console.log(JSON.stringify(value, null, 2))
}

const authorizationHelp = 'Host authorization is missing or does not match this server and device. Quit DeepSeek Harness and run npm run host:import-identity, or run npm run host -- login to sign in. Use start --allow-unauthorized only for intentional pairing.'

async function runHost(
  cfg: HostDaemonConfig,
  resolved: ReturnType<typeof pluginConfig>,
  identities: IdentityStore,
  allowUnauthorized: boolean,
) {
  const [hasIdentity, hasKey, hasCredentials] = await Promise.all(
    ['device.json', 'device.key', 'server-credentials.json'].map(name => regularLocalFile(join(identities.directory, name))),
  )
  if ((!hasIdentity || !hasKey || !hasCredentials) && !allowUnauthorized) throw new CommandError(authorizationHelp)
  if (hasIdentity && hasKey && hasCredentials && !allowUnauthorized) {
    let authorized
    try {
      const identity = await identities.loadExisting()
      authorized = identity && await new ServerCredentialStore(identities.directory).load(cfg.serverUrl, identity.deviceId)
    } catch {
      // Keep parser messages and credential contents out of CLI output.
      throw new CommandError(authorizationHelp)
    }
    if (!authorized) throw new CommandError(authorizationHelp)
  }

  // Runtime fields can contain upstream diagnostics. Emit the event text only.
  const eventText = (line: string) => line.split(' {', 1)[0]
  const logger = new SafeLogger({
    debug: line => console.debug(eventText(line)),
    info: line => console.info(eventText(line)),
    warn: line => console.warn(eventText(line)),
    error: line => console.error(eventText(line)),
  }, cfg.logLevel)
  const runtime = new HostPluginRuntime(resolved, identities, logger, createStandaloneCodexGateway())
  let stop!: () => void
  const stopped = new Promise<void>(done => { stop = done })
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  let timer: ReturnType<typeof setInterval> | undefined
  try {
    await runtime.start()
    const { deviceId, fingerprint } = runtime.currentIdentity()
    print({
      host: 'Standalone Remote Host',
      deviceName: cfg.deviceName,
      deviceId,
      fingerprint,
      serverUrl: cfg.serverUrl,
      dataDir: cfg.dataDir,
      codex: cfg.codex.enabled,
      antigravity: cfg.antigravity.enabled,
      loopbackPorts: cfg.loopback.ports,
    })
    let previous = ''
    const report = () => {
      const { online, reconnecting, connectedClients } = runtime.hostStatus()
      const state = online ? 'online' : reconnecting ? 'reconnecting' : 'offline'
      const snapshot = JSON.stringify({ server: state, connectedClients: connectedClients.length })
      const signature = JSON.stringify([snapshot, connectedClients.map(client => client.deviceId).sort()])
      if (signature === previous) return
      previous = signature
      console.log(snapshot)
    }
    report()
    timer = setInterval(report, 2_000)
    await stopped
  } finally {
    clearInterval(timer)
    try {
      await runtime.close()
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  }
}

async function login(args: string[], cfg: HostDaemonConfig, resolved: ReturnType<typeof pluginConfig>, hostDir: string) {
  const scratch = await mkdtemp(join(tmpdir(), 'codex-remote-host-login-'))
  try {
    return await runCli(['login', ...args], {
      // runCli prepares its legacy storage before using the injected factories.
      env: { DSH_HOME: scratch, DSH_REMOTE_DEVICE_NAME: cfg.deviceName },
      createIdentityStore: () => new IdentityStore({ directory: hostDir, role: 'host' }),
      createHostApi: () => new HostServerApi(cfg.serverUrl, new ServerCredentialStore(hostDir), fetch, 'host', resolved.httpServerAllowlist),
      stdout: {
        isTTY: process.stdout.isTTY,
        write: value => process.stdout.write(value
          .replaceAll('ds-harness-remote login', 'npm run host -- login')
          .replace('Restart the Harness instance to bring the Remote Host online.', 'Run npm run host to start the standalone Host.')),
      },
      stderr: { write: () => undefined },
    })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

async function main(): Promise<number> {
  let parsed: ReturnType<typeof parseCommand>
  try {
    parsed = parseCommand()
  } catch {
    throw new CommandError('Invalid command arguments. Run with --help.')
  }
  const { values, positionals: [command = 'start', ...args] } = parsed
  if (values.help || command === 'help') {
    console.log(help)
    return 0
  }
  if (!['start', 'init-config', 'import-dsh-identity', 'status', 'login', 'reset-identity'].includes(command) ||
      (command === 'login' ? args.length > 1 : args.length > 0) ||
      (values.force && command !== 'init-config' && command !== 'import-dsh-identity') ||
      (values.from !== undefined && command !== 'import-dsh-identity') ||
      (values['allow-unauthorized'] && command !== 'start') || values.config === '' || values.from === '') {
    throw new CommandError('Invalid command arguments. Run with --help.')
  }
  const configPath = values.config === undefined ? defaultConfigPath : resolve(values.config)
  if (command === 'init-config') {
    if (!await ensureConfigFile(configPath, values.force)) throw new CommandError('Config already exists. Pass --force to replace it.')
    print({ configWritten: configPath })
    return 0
  }
  if (values.config === undefined && command !== 'status' && await ensureConfigFile(configPath)) {
    print({ configWritten: configPath })
  }
  const cfg = await loadHostDaemonConfig(configPath)
  const hostDir = serverStorageDirectory(cfg.dataDir, cfg.serverUrl, 'host')
  if (command === 'import-dsh-identity') {
    const summary = await importDshIdentity({
      sourceDir: values.from === undefined ? undefined : resolve(values.from),
      targetDataDir: cfg.dataDir,
      serverUrl: cfg.serverUrl,
      force: values.force,
    })
    print(summary)
    if (summary.credentialsServerMismatch) console.warn('Imported credentials are for a different server. Sign in for the configured server.')
    console.warn('Quit DeepSeek Harness completely before running host\\start.cmd or host/start.sh with the imported identity.')
    return 0
  }
  const identities = new IdentityStore({ directory: hostDir, role: 'host' })
  const credentials = new ServerCredentialStore(hostDir)
  if (command === 'reset-identity') {
    await identities.reset(cfg.deviceName, { clearPairingPolicy: true })
    await credentials.clear()
    console.log('Local Host identity reset. Run npm run host -- login to authorize it.')
    return 0
  }
  const resolved = pluginConfig(cfg)
  if (command === 'status') {
    await Promise.all(['device.json', 'device.key', 'server-credentials.json'].map(name => regularLocalFile(join(hostDir, name))))
    const identity = await identities.loadExisting()
    const stored = identity && await credentials.load(cfg.serverUrl, identity.deviceId)
    print({
      configPath,
      dataDir: cfg.dataDir,
      hostDir,
      deviceId: identity?.deviceId ?? null,
      deviceName: identity?.name ?? cfg.deviceName,
      fingerprint: identity?.fingerprint ?? null,
      authorized: stored !== undefined,
      account: stored?.account ?? null,
      enabledBackends: [
        ...(cfg.codex.enabled ? ['codex'] : []),
        ...(resolved.acp?.backends.filter(item => item.enabled && item.id !== 'codex').map(item => item.id) ?? []),
      ],
      loopbackPorts: cfg.loopback.ports,
    })
    return 0
  }
  if (command === 'login') {
    const code = await login(args, cfg, resolved, hostDir)
    if (code !== 0) console.error('Host login failed. Check the configured server and run npm run host -- login list to verify providers.')
    return code
  }
  await runHost(cfg, resolved, identities, values['allow-unauthorized'] === true)
  return 0
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main().then(code => { process.exitCode = code }).catch(error => {
    console.error(error instanceof HostConfigError || error instanceof IdentityImportError || error instanceof CommandError
      ? error.message
      : 'Standalone Host command failed. Check the local config, identity files, and directory permissions.')
    process.exitCode = 1
  })
}
