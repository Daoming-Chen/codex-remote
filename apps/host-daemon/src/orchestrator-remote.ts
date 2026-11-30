import type {RemoteClientCore} from '../../../vendor/ds-harness-remote/packages/client-core/src/index.ts'
import {AgentAcpClient} from '../../../vendor/ds-harness-remote/packages/client-core/src/acp-client.ts'
import {createEvent} from '../../../vendor/ds-harness-remote/packages/protocol/src/index.ts'
import {RpcError} from '../../../vendor/ds-harness-remote/packages/plugin/src/safe-error.ts'
import type {HostPluginRuntime} from '../../../vendor/ds-harness-remote/packages/plugin/src/service.ts'
import {createAntigravity} from '../../receiver/src/antigravity.mts'
import type {createOrchestrator} from '../../../packages/orchestrator/src/coordinator.ts'
import {handleMcpJsonRpc} from '../../../packages/orchestrator/src/mcp-server.ts'
import {isAgent} from '../../../packages/protocol/orchestration.ts'

type Engine = Awaited<ReturnType<typeof createOrchestrator>>

export function createHostAntigravity(runtime: HostPluginRuntime,stateDir: URL) {
  const listeners=new Set<Parameters<RemoteClientCore['onEvent']>[0]>()
  const publish: Parameters<HostPluginRuntime['acpOpenStream']>[1]=async(event,data)=>{
    for(const listener of listeners)listener(createEvent(event,data).payload)
  }
  const core: ConstructorParameters<typeof AgentAcpClient>[0]={
    async rpc<TResult,TParams>(method,params,signal) {
      signal?.throwIfAborted()
      switch(method){
        case 'agent.acp.call':return await runtime.acpCall(params) as TResult
        case 'agent.acp.respond':return await runtime.acpRespond(params) as TResult
        case 'agent.acp.stream.open':return await runtime.acpOpenStream(params,publish) as TResult
        case 'agent.acp.stream.close':return await runtime.acpCloseStream(params) as TResult
        default:throw new RpcError('METHOD_NOT_FOUND','Host orchestration ACP method is unavailable.')
      }
    },
    onEvent(listener){listeners.add(listener);return ()=>{listeners.delete(listener)}},
    onClose(){return ()=>{}},
  }
  class LocalAcpClient extends AgentAcpClient {
    override transferCall(method: string,params: unknown,signal?: AbortSignal) {
      return this.call(method,params,signal)
    }
  }
  const antigravity=new LocalAcpClient(core,['agent.acp.antigravity.model-load.v1'])
  return createAntigravity(async()=>({antigravity}),stateDir)
}

export function createHostOrchestratorRpc(getEngine: ()=>Engine|undefined) {
  return async (request: unknown) => {
    const host=getEngine()
    if(!host)throw new RpcError('ORCHESTRATOR_STARTING','Host 协调器正在启动',undefined,true)
    if(!request||typeof request!=='object'||Array.isArray(request))throw new RpcError('INVALID_MESSAGE','无效调度请求')
    const {action,body={}}=request as {action: string;body?: Record<string,any>}
    if(!body||typeof body!=='object'||Array.isArray(body))throw new RpcError('INVALID_MESSAGE','无效调度参数')
    try {
      switch(action){
        case 'list':return {...host.list(body),...(body.cwd?{sessions:await host.sessions(body.cwd)}:{})}
        case 'dispatch':return await host.dispatch(body as Parameters<Engine['dispatch']>[0])
        case 'interrupt':return await host.interrupt(body.id,body)
        case 'approve':return await host.approve(body as Parameters<Engine['approve']>[0])
        case 'cancel':return await host.cancel({id:body.id})
        case 'policy':return await host.policy(body)
        case 'mcp':return await handleMcpJsonRpc(host,body.message,{from:body.from,signal:AbortSignal.timeout(62000)})
        case 'observe':
          if(!isAgent(body.agent)||!body.job||typeof body.job.id!=='string')throw new RpcError('INVALID_MESSAGE','无效会话事件')
          await host.observe(body.agent,body.job)
          return {observed:true}
        default:throw new RpcError('METHOD_NOT_FOUND','未知 Host 调度操作')
      }
    } catch(error) {
      if(error instanceof RpcError)throw error
      if(error instanceof Error&&'httpStatus' in error){
        const status=error.httpStatus===404?404:error.httpStatus===409?409:400
        throw new RpcError('ORCHESTRATOR_'+status,error.message)
      }
      throw error
    }
  }
}
