const unavailable = 'gateway/invocation-unavailable'
const unavailableMessage = 'Standalone host does not provide DeepSeek Harness.'

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function unavailableError() {
  return Object.assign(new Error(unavailableMessage), { code: unavailable })
}

export function createStandaloneCodexGateway() {
  return {
    supportsCarrier: true,
    async dispatch(endpoint: string, payload: unknown, _signal: AbortSignal) {
      if (endpoint === 'session/list' && plainObject(payload) && Object.hasOwn(payload, 'args') &&
          plainObject(payload.args) && Object.hasOwn(payload.args, '__remoteCapabilityProbe') &&
          payload.args.__remoteCapabilityProbe === true) {
        return {
          ok: false as const,
          error: { code: 'gateway/arguments-invalid', message: 'Standalone host capability probe', details: {} },
        }
      }
      return { ok: false as const, error: { code: unavailable, message: unavailableMessage, details: {} } }
    },
    async open(): Promise<never> { throw unavailableError() },
    async invoke(): Promise<never> { throw unavailableError() },
    failure(error: unknown) {
      const code = error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code : unavailable
      return { code, message: unavailableMessage, details: {} }
    },
    createPeer: createStandaloneCodexGateway,
    async dispose() {},
  }
}
