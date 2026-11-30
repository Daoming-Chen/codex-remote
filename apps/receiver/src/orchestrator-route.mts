import {access,writeFile} from 'node:fs/promises';
import type {createOrchestrator} from '../../../packages/orchestrator/src/coordinator.ts';
import {handleMcpJsonRpc} from '../../../packages/orchestrator/src/mcp-server.ts';
import type {AgentKind, RuntimeTurn} from '../../../packages/protocol/orchestration.ts';

type Engine=Awaited<ReturnType<typeof createOrchestrator>>;
type Snapshot=ReturnType<Engine['list']>;
type HostCall=(action:string,body?:any)=>Promise<any>;
interface Remote {orchestratorCall?: HostCall; connectionId?: string}

export async function createReceiverOrchestrationRoute(legacy: Engine, openRemote:()=>Promise<Remote>, stateDir: URL) {
  const marker=new URL('orchestrator/host-owner-v1',stateDir);
  let hostOwned=await access(marker).then(()=>true,error=>{
    if(error.code!=='ENOENT')throw error;
    return false;
  });
  let unsupported: Remote|undefined;
  let probing: Promise<HostCall|null>|undefined;
  let latest: Snapshot|undefined;
  async function hostCall(): Promise<HostCall|null> {
    if(probing)return probing;
    const discover=async()=>{
      const remote=await openRemote();
      const call=remote.orchestratorCall;
      if(!call){
        if(hostOwned)throw Object.assign(Error('已切换到 Host 调度账本，当前 Host 不可用'),{httpStatus:503});
        return null;
      }
      if(hostOwned)return call;
      if(remote===unsupported)return null;
      try {
        latest=await call('list');
      }catch(error){
        if(!['METHOD_NOT_FOUND','METHOD_NOT_ALLOWED','FEATURE_NOT_SUPPORTED'].includes((error as NodeJS.ErrnoException)?.code??''))throw error;
        unsupported=remote;
        return null;
      }
      // Once a Receiver has used a Host ledger, a stale connection or downgrade must not start a second writer.
      await writeFile(marker,'host\n',{mode:0o600});
      hostOwned=true;
      return call;
    };
    probing=discover();
    try{return await probing}finally{probing=undefined}
  }
  const merge=(local: Snapshot,remote?: Snapshot)=>remote?{
    ...remote,records:[...new Map([...local.records,...remote.records].map(record=>[record.id,record])).values()]
      .sort((a,b)=>a.createdAt-b.createdAt),bindings:[...local.bindings,...remote.bindings]
  }:local;
  function wasDispatchedLocally(action: string,body: any) {
    if(action==='mcp'&&body?.method==='tools/call'&&body.params?.name==='dispatch_worker'){
      return wasDispatchedLocally('dispatch',{...body.params.arguments,from:body.params?._meta?.from});
    }
    if(action==='dispatch'){
      const records=legacy.list().records;
      return records.some(record=>record.id===body?.parentDispatchId||
        (body?.operationId&&record.operationId===body.operationId&&record.from.agent===body.from?.agent&&
          record.from.sessionId===body.from?.sessionId));
    }
    return ['approve','cancel','interrupt','list'].includes(action)&&
      typeof body?.id==='string'&&legacy.list({id:body.id}).records.length>0;
  }
  return {
    async snapshot() {
      const call=await hostCall();
      if(call)latest=await call('list');
      return merge(legacy.list(),latest);
    },
    cachedSnapshot:()=>merge(legacy.list(),latest),
    async request(action: string, body: any, cli=false,signal?: AbortSignal) {
      if(!wasDispatchedLocally(action,body)){
        const call=await hostCall();
        if(call){
          if(action==='mcp')return call(action,{message:body,from:body.params?._meta?.from});
          if(action==='list'){
            const remote=await call(action,body);
            return merge(legacy.list(body),remote);
          }
          return call(action,body);
        }
      }
      switch(action){
        case 'mcp':return handleMcpJsonRpc(legacy,body,{from:body.params?._meta?.from,signal});
        case 'interrupt':return legacy.interrupt(body.id,body);
        case 'list':return {...legacy.list(body),...(body.cwd?{sessions:await legacy.sessions(body.cwd)}:{})};
        case 'dispatch':return legacy.dispatch(body,cli);
        case 'approve':return legacy.approve(body);
        case 'cancel':return legacy.cancel(body);
        case 'policy':return legacy.policy(body);
        default:throw Object.assign(Error('未知调度操作'),{httpStatus:404});
      }
    },
    async observe(agent: AgentKind,job: RuntimeTurn) {
      if(job.status!=='done'||!job.cwd||!/```orchestrator-dispatch[ \t]*\r?\n/.test(job.answer??job.text??''))return;
      if(legacy.list().records.some(r=>r.sourceJob===job.id||r.targetJobId===job.id||r.returnJobId===job.id))return;
      const call=await hostCall();
      if(call){await call('observe',{agent,job});return}
      await legacy.observe(agent,job);
    },
  };
}
