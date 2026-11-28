import type {DispatchRequest,DispatchPolicy} from '../../protocol/orchestration.ts';
export interface HostOrchestratorBridge {
  list(params:{id?:string;cwd?:string}):unknown;
  dispatch(params:DispatchRequest):Promise<unknown>;
  interrupt(id:string,options:{mode?:'interrupt'|'steer';redirectPrompt?:string;reason?:string}):Promise<unknown>;
  cancel(params:{id:string}):Promise<unknown>;
  policy(params?:Partial<DispatchPolicy>):Promise<unknown>;
}
export function routeHostRpc(host:HostOrchestratorBridge,method:string,params:any={}){
  switch(method){
    case 'orchestrator.state.get':return host.list(params);
    case 'orchestrator.dispatch.create':return host.dispatch(params);
    case 'orchestrator.dispatch.interrupt':return host.interrupt(params.id,params);
    case 'orchestrator.dispatch.cancel_chain':return host.cancel(params);
    case 'orchestrator.policy.get':return host.policy();
    case 'orchestrator.policy.update':return host.policy(params);
    default:throw Object.assign(Error('Method not found'),{code:-32601});
  }
}
