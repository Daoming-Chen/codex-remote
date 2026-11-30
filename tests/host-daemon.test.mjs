import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { hostBundleOptions } from '../scripts/build-host-daemon.mjs'
import {
  defaultHostDaemonConfig, ensureConfigFile, loadHostDaemonConfig, resolveDataDir, toResolvedPluginConfigInput,
} from '../apps/host-daemon/src/config.ts'
import { importDshIdentity, resolveDshSourceDirectory, scopedHostDirectory } from '../apps/host-daemon/src/identity-copy.ts'
import { createStandaloneCodexGateway } from '../apps/host-daemon/src/standalone-gateway.ts'

const exec = promisify(execFile)
const serverUrl = 'https://remote.example.test'
const daemon = fileURLToPath(new URL('../host/daemon.mjs', import.meta.url))

async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'codex-remote-host-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function writeJson(file, value) {
  await writeFile(file, JSON.stringify(value), { mode: 0o600 })
}

async function snapshot(directory) {
  const result = {}
  for (const name of (await readdir(directory)).sort()) {
    const file = join(directory, name)
    const stat = await lstat(file)
    result[name] = {
      mode: stat.mode,
      mtime: stat.mtimeMs,
      ...(stat.isFile() ? { hash: createHash('sha256').update(await readFile(file)).digest('hex') } : {}),
    }
  }
  return result
}

test('config creates defaults and preserves an existing file without force', async t => {
  const directory = await tempDir(t)
  const path = join(directory, 'nested', 'config.json')
  assert.equal(await ensureConfigFile(path), true)
  const defaults = defaultHostDaemonConfig()
  assert.equal(defaults.deviceName, hostname())
  assert.equal(defaults.serverUrl, 'https://dsh.r2049.cn')
  assert.equal(defaults.dataDir, join(homedir(), '.codex-remote-host'))
  assert.deepEqual(await loadHostDaemonConfig(path), defaults)
  await writeJson(path, { deviceName: 'custom' })
  assert.equal(await ensureConfigFile(path), false)
  assert.equal((await loadHostDaemonConfig(path)).deviceName, 'custom')
  assert.equal(await ensureConfigFile(path, true), true)
  assert.deepEqual(await loadHostDaemonConfig(path), defaults)
})

test('config resolves paths, deduplicates ports, and maps explicit backends', async t => {
  const directory = await tempDir(t)
  const path = join(directory, 'config.json')
  assert.equal(resolveDataDir('~/host/data', path, directory), join(directory, 'host', 'data'))
  assert.equal(resolveDataDir('~\\host\\data', path, directory), join(directory, 'host', 'data'))
  await writeJson(path, {
    serverUrl: 'http://localhost:8123/',
    dataDir: 'relative',
    codex: { binary: 'custom-codex' },
    antigravity: { enabled: false, command: 'agy', args: ['acp'], cwd: directory },
    acpBackends: [{ id: 'antigravity' }, { id: 'extra', command: 'agent' }, { id: 'EXTRA', enabled: false }],
    loopback: { ports: [1, 8080, 8080, 65535] },
    detachedApprovalGraceSec: 0,
  })
  const cfg = await loadHostDaemonConfig(path)
  assert.equal(cfg.dataDir, join(directory, 'relative'))
  assert.equal(cfg.serverUrl, 'http://localhost:8123')
  assert.deepEqual(cfg.loopback.ports, [1, 8080, 65535])
  const input = toResolvedPluginConfigInput(cfg)
  assert.equal(input.role, 'host')
  assert.equal(input.enabled, true)
  assert.equal(input.detachedApprovalGraceSec, 0)
  assert.deepEqual(input.codex, { enabled: true, binary: 'custom-codex' })
  assert.deepEqual(input.acp, {
    enabled: true,
    backends: [{ id: 'antigravity', enabled: false, command: 'agy', args: ['acp'], cwd: directory }, { id: 'extra', command: 'agent' }],
  })
  assert.equal(toResolvedPluginConfigInput({ ...cfg, acpBackends: [] }).acp.enabled, false)
})

test('config rejects malformed fields and JSON without echoing input', async t => {
  const path = join(await tempDir(t), 'config.json')
  for (const [config, error] of [
    [{ loopback: { ports: [0] } }, /loopback\.ports/],
    [{ loopback: { ports: [65536] } }, /loopback\.ports/],
    [{ loopback: { ports: [1024.5] } }, /loopback\.ports/],
    [{ detachedApprovalGraceSec: 601 }, /detachedApprovalGraceSec/],
    [{ codex: { enabled: 'true' } }, /codex\.enabled/],
    [{ antigravity: { args: [false] } }, /antigravity\.args/],
    [{ acpBackends: [{}] }, /acpBackends\[0\]\.id/],
    [{ serverUrl: 'file:///sensitive' }, /serverUrl/],
    [{ serverUrl: 'https://user:secret@example.test' }, /serverUrl/],
    [{ logLevel: 'trace' }, /logLevel/],
    [null, /root/],
  ]) {
    await writeJson(path, config)
    await assert.rejects(loadHostDaemonConfig(path), error)
  }
  await writeFile(path, 'invalid-marker')
  await assert.rejects(loadHostDaemonConfig(path), { message: 'Invalid host config JSON.' })
})

test('gateway handles only the carrier probe and fails closed for all native calls', async () => {
  const gateway = createStandaloneCodexGateway()
  const signal = new AbortController().signal
  const probe = { args: { __remoteCapabilityProbe: true } }
  assert.equal(gateway.supportsCarrier, true)
  assert.deepEqual(await gateway.dispatch('session/list', probe, signal), {
    ok: false,
    error: { code: 'gateway/arguments-invalid', message: 'Standalone host capability probe', details: {} },
  })
  const unavailable = 'gateway/invocation-unavailable'
  const invalidProbe = Object.assign([], probe.args)
  for (const [endpoint, payload] of [
    ['session/list', { args: {} }],
    ['session/list', { args: invalidProbe }],
    ['session/list', Object.create(probe)],
    ['session/create', probe],
    ['commands/execute', {}],
  ]) {
    assert.equal((await gateway.dispatch(endpoint, payload, signal)).error.code, unavailable)
  }
  await assert.rejects(gateway.open(), { code: unavailable })
  await assert.rejects(gateway.invoke(), { code: unavailable })
  assert.equal(gateway.failure({ code: 'example' }).code, 'example')
  assert.equal(gateway.failure(new Error()).code, unavailable)
  const peer = gateway.createPeer()
  assert.notEqual(peer, gateway)
  assert.deepEqual(await peer.dispatch('session/list', probe, signal), await gateway.dispatch('session/list', probe, signal))
  await peer.dispose()
})

async function mockIdentity(directory, id, { withCredentials = true, credentialServer = serverUrl } = {}) {
  await mkdir(directory, { recursive: true })
  await writeJson(join(directory, 'device.json'), { schemaVersion: 1, deviceId: id, name: 'Imported Host', publicKey: 'public-test-key' })
  await writeFile(join(directory, 'device.key'), 'mock-private-key-marker', { mode: 0o600 })
  if (withCredentials) {
    await writeJson(join(directory, 'server-credentials.json'), {
      serverUrl: credentialServer, deviceId: id, account: 'host@example.test', authorizationMethod: 'account',
      accessToken: 'mock-access-token-marker', refreshToken: 'mock-refresh-token-marker',
    })
  }
}

test('identity import prefers the scoped record and copies only regular allowlisted files', async t => {
  const directory = await tempDir(t)
  const dshHome = join(directory, 'mock-dsh')
  const root = join(dshHome, 'ds-harness-remote')
  const scoped = scopedHostDirectory(root, serverUrl)
  const hash = createHash('sha256').update(serverUrl).digest('hex').slice(0, 24)
  assert.equal(scoped, join(root, 'servers', hash, 'host'))
  assert.equal(scopedHostDirectory(root, serverUrl + '/ignored-path'), scoped)
  await mockIdentity(root, 'flat')
  await mockIdentity(scoped, 'scoped', { credentialServer: 'https://other.example.test' })
  await writeJson(join(scoped, 'trusted-peers.json'), { peers: [] })
  await writeJson(join(scoped, 'pairing-host-only.json'), { hostOnly: true })
  for (const name of ['server-credentials.json.refresh-lock', 'device.key.tmp', 'device.json.bak']) {
    await writeFile(join(scoped, name), 'ignored')
  }
  await mkdir(join(scoped, 'subdirectory'))
  const before = await snapshot(scoped)
  const targetDataDir = join(directory, 'daemon')
  const summary = await importDshIdentity({ targetDataDir, serverUrl, env: { DSH_HOME: dshHome }, homeDir: directory })
  const expectedFiles = ['device.json', 'device.key', 'server-credentials.json', 'trusted-peers.json', 'pairing-host-only.json']
  assert.deepEqual(summary, {
    sourceDir: scoped, targetDir: scopedHostDirectory(targetDataDir, serverUrl),
    copiedFiles: expectedFiles, deviceId: 'scoped', deviceName: 'Imported Host', hasCredentials: true,
    account: 'host@example.test', credentialsServerMismatch: true,
  })
  assert.doesNotMatch(JSON.stringify(summary), /privateKey|accessToken|refreshToken|mock-.*-marker/)
  assert.deepEqual((await readdir(summary.targetDir)).sort(), expectedFiles.toSorted())
  const copied = await snapshot(summary.targetDir)
  for (const name of expectedFiles) assert.equal(copied[name].hash, before[name].hash)
  if (process.platform !== 'win32') assert.equal(copied['device.key'].mode & 0o077, 0)
  assert.deepEqual(await snapshot(scoped), before)

  const options = { sourceDir: root, targetDataDir, serverUrl, env: {}, homeDir: directory }
  await assert.rejects(importDshIdentity(options), /--force/)
  assert.deepEqual(await snapshot(summary.targetDir), copied)
  const replacement = join(directory, 'flat')
  await mockIdentity(replacement, 'replacement', { withCredentials: false })
  await mkdir(join(replacement, 'trusted-peers.json'))
  const replaced = await importDshIdentity({ ...options, sourceDir: replacement, force: true })
  assert.equal(replaced.deviceId, 'replacement')
  assert.equal(replaced.hasCredentials, false)
  assert.deepEqual((await readdir(replaced.targetDir)).sort(), ['device.json', 'device.key'])
  assert.deepEqual(await snapshot(scoped), before)
})

test('identity import falls back to legacy storage and rejects incomplete identities before writing', async t => {
  const directory = await tempDir(t)
  const legacy = join(directory, '.dsh', 'remote')
  await mockIdentity(legacy, 'legacy')
  const options = { serverUrl, env: {}, homeDir: directory, targetDataDir: join(directory, 'target') }
  assert.equal(await resolveDshSourceDirectory(options), legacy)
  await assert.rejects(importDshIdentity({ ...options, sourceDir: directory }), /No complete DSH Host identity/)
  await writeFile(join(legacy, 'device.key'), '')
  await assert.rejects(importDshIdentity(options), /invalid or incomplete/)
  await assert.rejects(lstat(options.targetDataDir), { code: 'ENOENT' })
})

test('identity import skips credential symlinks', async t => {
  const directory = await tempDir(t)
  const sourceDir = join(directory, 'source')
  const options = { sourceDir, serverUrl, targetDataDir: join(directory, 'target'), homeDir: directory }
  await mockIdentity(sourceDir, 'symlink', { withCredentials: false })
  const other = join(directory, 'other')
  await writeJson(other, {})
  try {
    await symlink(other, join(sourceDir, 'server-credentials.json'), 'file')
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
    // Windows junctions exercise the same lstat guard without symlink privilege.
    const directoryTarget = join(directory, 'junction-target')
    await mkdir(directoryTarget)
    await symlink(directoryTarget, join(sourceDir, 'server-credentials.json'), 'junction')
  }
  assert.equal((await importDshIdentity(options)).hasCredentials, false)
})

async function loadRuntimeFixture(directory) {
  const vendor = './vendor/ds-harness-remote/packages'
  const { outputFiles: [bundle] } = await build({
    ...hostBundleOptions,
    write: false,
    stdin: {
      resolveDir: hostBundleOptions.absWorkingDir,
      contents: `
        export { HostPluginRuntime } from '${vendor}/plugin/src/service.ts'
        export { IdentityStore, serverStorageDirectory } from '${vendor}/plugin/src/identity-store.ts'
        export { ServerCredentialStore } from '${vendor}/plugin/src/server-credentials.ts'
        export { SafeLogger } from '${vendor}/plugin/src/logging.ts'
        export { resolveConfig } from '${vendor}/plugin/src/config.ts'
        export { CodexRemoteDomain } from '${vendor}/plugin/src/codex/domain.ts'
        export { createRpcRequest } from '${vendor}/protocol/src/index.ts'
        export { createOrchestrator } from './packages/orchestrator/src/coordinator.ts'
        export { createHostOrchestratorRpc } from './apps/host-daemon/src/orchestrator-remote.ts'
      `,
    },
  })
  const file = join(directory, 'runtime-fixture.mjs')
  await writeFile(file, bundle.contents)
  return import(pathToFileURL(file).href)
}

function fakePeer(createRpcRequest, peerKey) {
  const pending = new Map()
  let onMessage
  return {
    security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId: 'local-test-connection', membershipId: 'test-membership' },
    peerDeviceId: 'test-client',
    peerIdentityKey: peerKey,
    async send(message) {
      if (message.type === 'rpc.response' || message.type === 'rpc.error') {
        pending.get(message.payload.requestId)?.(message)
      }
    },
    async close() {},
    onMessage(callback) {
      onMessage = callback
      return () => { onMessage = undefined }
    },
    async rpc(method, params) {
      const request = createRpcRequest(method, params)
      let timeout
      try {
        return await new Promise((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), 3_000)
          pending.set(request.id, reply => {
            if (reply.type === 'rpc.error') reject(new Error(`RPC failed: ${reply.payload.code} ${reply.payload.message}`))
            else resolve(reply.payload.result)
          })
          onMessage(request)
        })
      } finally {
        clearTimeout(timeout)
        pending.delete(request.id)
      }
    },
  }
}

test('offline runtime advertises the carrier and reads Codex workspace files on disk', async t => {
  const directory = await tempDir(t)
  const workspace = await realpath(directory)
  await writeFile(join(workspace, 'hello.txt'), 'hello')
  const { HostPluginRuntime, IdentityStore, SafeLogger, resolveConfig, CodexRemoteDomain, createRpcRequest } = await loadRuntimeFixture(directory)
  const config = resolveConfig({
    role: 'host', codex: { enabled: true }, loopback: { ports: [8080] }, terminal: { enabled: false },
    acp: { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: process.execPath }] },
  }, {})
  assert.equal(config.serverUrl, undefined)
  const identities = new IdentityStore({ directory: join(directory, 'identity'), role: 'host' })
  const quiet = () => {}
  const logger = new SafeLogger({ debug: quiet, info: quiet, warn: quiet, error: quiet })
  const runtime = new HostPluginRuntime(config, identities, logger, createStandaloneCodexGateway())
  // Keep the real RPC and Codex domain. Only the external agent processes are simulated.
  t.mock.method(runtime.acp, 'start', async () => {})
  runtime.codex = new CodexRemoteDomain(config.codex, logger, () => ({
    async start() {},
    isReady: () => true,
    onInbound: () => quiet,
    onUnavailable: () => quiet,
    async close() {},
    async call(method, params) {
      if (method === 'account/read') return { requiresOpenaiAuth: true, account: { type: 'chatgpt' } }
      if (method === 'project/list') return { data: [{ id: 'project', name: 'Test project', roots: [{ path: workspace }] }] }
      if (method === 'thread/read' && params.threadId === 'test-thread') return { thread: { id: 'test-thread', cwd: workspace } }
      throw new Error(`Unexpected app-server method ${method}`)
    },
  }))
  try {
    await runtime.start()
    assert.equal(runtime.codexStatus().available, true)
    const peer = fakePeer(createRpcRequest, runtime.currentIdentity().publicKey)
    await identities.trustPeer({ deviceId: peer.peerDeviceId, name: 'Test phone', platform: 'android', publicKey: peer.peerIdentityKey })
    await runtime.acceptAuthenticatedPeer(peer)
    const { capabilities } = await peer.rpc('harness.transport.describe', {})
    for (const capability of ['harness.remote.v1', 'agent.acp.antigravity.v1', 'loopback.http-ws.v1']) {
      assert.ok(capabilities.includes(capability), `Missing capability ${capability}`)
    }
    const call = (endpoint, args) => peer.rpc('harness.remote.call', { endpoint, payload: { args } })
    const scope = { workspaceFileScopeId: 'codex:test-thread' }
    const list = await call('workspaceFiles/list', { ...scope, path: '.' })
    assert.equal(list.ok, true)
    assert.ok(list.value.entries.some(entry => entry.name === 'hello.txt'))
    const stat = await call('workspaceFiles/stat', { ...scope, path: 'hello.txt' })
    assert.equal(stat.ok, true)
    assert.equal(stat.value.bytes, 5)
    assert.equal(stat.value.absolutePath, join(workspace, 'hello.txt'))
    const read = await call('workspaceFiles/readBytes', { ...scope, path: 'hello.txt', range: { offset: 1, length: 3 } })
    assert.equal(read.ok, true)
    assert.equal(Buffer.from(read.value.data, 'base64').toString(), 'ell')
    const unsupported = await call('session/create', {})
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.error.code, 'gateway/invocation-unavailable')
  } finally {
    await runtime.close()
  }
})

test('authorized Remote peer reads and controls the same dispatches accepted by Host local AGY', async t => {
  const directory=await tempDir(t)
  const {HostPluginRuntime,IdentityStore,SafeLogger,resolveConfig,createRpcRequest,createOrchestrator,createHostOrchestratorRpc}=await loadRuntimeFixture(directory)
  const identities=new IdentityStore({directory:join(directory,'identity'),role:'host'})
  const runtime=new HostPluginRuntime(resolveConfig({codex:{enabled:false}},{}),identities,new SafeLogger({},'error'),createStandaloneCodexGateway())
  const engine=await createOrchestrator({stateDir:directory,workerSelection:'explicit',interval:0,
    codexBridge:{},antigravity:async()=>{throw Error('unexpected ACP call')}})
  const from={agent:'antigravity',sessionId:'local-agy-chat',cwd:directory}
  const local=await engine.dispatchLocal({from,to:{agent:'codex'},objective:'Smoke',prompt:'Run a test'})
  runtime.setOrchestrator(createHostOrchestratorRpc(()=>engine))
  try {
    await runtime.start()
    const peer=fakePeer(createRpcRequest,runtime.currentIdentity().publicKey)
    await identities.trustPeer({deviceId:peer.peerDeviceId,name:'Test phone',platform:'android',publicKey:peer.peerIdentityKey})
    await runtime.acceptAuthenticatedPeer(peer)
    assert.ok((await peer.rpc('harness.transport.describe',{})).capabilities.includes('codexremote.orchestrator.v1'))
    const call=(action,body)=>peer.rpc('orchestrator.call',{action,body})
    const snapshot=await call('list',{})
    assert.equal(snapshot.records[0].workerId,local.workerId)
    assert.equal(snapshot.records[0].coordinator,'host')
    const stopped=await call('interrupt',{id:local.id})
    assert.equal(stopped.status,'stopped')
    assert.equal(engine.list({id:local.id}).records[0].status,'stopped')
  } finally {
    await engine.close()
    await runtime.close()
  }
})

test('bundled CLI serves offline help and status and refuses unauthorized startup', async t => {
  const directory = await tempDir(t)
  const dshHome = join(directory, 'isolated-dsh')
  const dataDir = join(directory, 'state')
  const configPath = join(directory, 'config.json')
  const guard = join(directory, 'deny-network.mjs')
  await writeFile(guard, `
    globalThis.fetch = () => { throw new Error('Unexpected fetch') }
    globalThis.WebSocket = class { constructor() { throw new Error('Unexpected WebSocket') } }
  `)
  const run = (...args) => exec(process.execPath, ['--import', pathToFileURL(guard).href, daemon, ...args], {
    cwd: directory,
    env: { ...process.env, DSH_HOME: dshHome, HOME: directory, USERPROFILE: directory },
    timeout: 10_000,
  })
  const help = await run('--help')
  assert.match(help.stdout, /Standalone Remote Host/)
  assert.match(help.stdout, /import-dsh-identity/)
  await writeJson(configPath, { serverUrl, dataDir: 'state', deviceName: 'Test Host', loopback: { ports: [8090] } })
  const { stdout } = await run('status', '--config', configPath)
  const status = JSON.parse(stdout)
  assert.equal(status.authorized, false)
  assert.equal(status.deviceName, 'Test Host')
  assert.equal(status.dataDir, dataDir)
  assert.deepEqual(status.enabledBackends, ['codex', 'antigravity'])
  assert.deepEqual(status.loopbackPorts, [8090])
  await assert.rejects(run('--config', configPath), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /npm run host:import-identity/)
    assert.match(error.stderr, /npm run host -- login/)
    return true
  })
  await assert.rejects(lstat(dataDir), { code: 'ENOENT' })
  await assert.rejects(lstat(dshHome), { code: 'ENOENT' })

  const { IdentityStore, serverStorageDirectory, ServerCredentialStore } = await loadRuntimeFixture(directory)
  const hostDir = serverStorageDirectory(dataDir, serverUrl, 'host')
  const identity = await new IdentityStore({ directory: hostDir, role: 'host' }).loadOrCreate('Stored Host')
  const expires = Date.now() + 60_000
  await new ServerCredentialStore(hostDir).save({
    serverUrl, deviceId: identity.deviceId, account: 'host@example.test', authorizationMethod: 'account',
    accessToken: 'mock-access-token-marker', refreshToken: 'mock-refresh-token-marker',
    accessTokenExpiresAt: expires, refreshTokenExpiresAt: expires,
  })
  const authorized = await run('status', '--config', configPath)
  assert.doesNotMatch(authorized.stdout + authorized.stderr, /privateKey|mock-.*-token-marker/)
  const stored = JSON.parse(authorized.stdout)
  assert.equal(stored.authorized, true)
  assert.equal(stored.account, 'host@example.test')
  assert.equal(stored.deviceName, 'Stored Host')
  assert.equal(stored.deviceId, identity.deviceId)
  assert.equal(stored.fingerprint, identity.fingerprint)
  await run('reset-identity', '--config', configPath)
  const reset = JSON.parse((await run('status', '--config', configPath)).stdout)
  assert.equal(reset.authorized, false)
  assert.notEqual(reset.deviceId, identity.deviceId)
  assert.equal(reset.deviceName, 'Test Host')
  await assert.rejects(lstat(dshHome), { code: 'ENOENT' })
  assert.doesNotMatch(await readFile(daemon, 'utf8'), /['"]@deepseek-ai\/(?:dsh-client-connection|cordis)(?:['"/])/)
})

test('bundled login list uses the configured server and identity directory', async t => {
  const directory = await tempDir(t)
  const configPath = join(directory, 'config.json')
  const dataDir = join(directory, 'isolated-host')
  const unusedDshHome = join(directory, 'isolated-dsh')
  const preload = join(directory, 'fake-oauth.mjs')
  await writeJson(configPath, { dataDir, serverUrl, deviceName: 'Login Host' })
  await writeFile(preload, `
    globalThis.fetch = (input) => {
      if (String(input) !== ${JSON.stringify(serverUrl + '/api/v1/auth/oauth/providers')}) {
        throw new Error('Unexpected request')
      }
      return Response.json({ items: [{
        id: 'mock', displayName: 'Mock OAuth', startUrl: '/api/v1/auth/start', qrStartUrl: '/api/v1/auth/qr/start',
      }] })
    }
  `)
  const { stdout } = await exec(process.execPath, [
    '--import', pathToFileURL(preload).href, daemon, 'login', 'list', '--config', configPath,
  ], {
    cwd: directory,
    env: { ...process.env, DSH_HOME: unusedDshHome, HOME: directory, USERPROFILE: directory },
    timeout: 10_000,
  })
  assert.match(stdout, /Mock OAuth: npm run host -- login mock/)
  const hostDir = scopedHostDirectory(dataDir, serverUrl)
  assert.equal(JSON.parse(await readFile(join(hostDir, 'device.json'), 'utf8')).name, 'Login Host')
  await assert.rejects(lstat(unusedDshHome), { code: 'ENOENT' })
})
