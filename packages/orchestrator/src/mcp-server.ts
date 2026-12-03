import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import type {DispatchRecord,DispatchRequest,SessionRef} from '../../protocol/orchestration.ts';
import {codexEfforts,codexServiceTiers} from '../../protocol/orchestration.ts';
type Host={
 list(filter?:{id?:string;cwd?:string}):{records:DispatchRecord[]};
 dispatch(body:DispatchRequest,cli?:boolean):Promise<DispatchRecord>;
 dispatchLocal?(body:DispatchRequest):Promise<DispatchRecord>;
 messageWorker?(id:string,text:string,from:SessionRef):Promise<unknown>;
 interrupt(id:string,params:any):Promise<unknown>;
 subscribe(listener:(record:DispatchRecord)=>void):()=>void;
};
const str={type:'string'};
function tool(name:string,description:string,properties:object,required:string[]=[]){
 return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}};
}
const tools=[
 tool('list_workers','List worker dispatches.',{}),
 tool('dispatch_worker','Delegate work. Name a worker or a previous dispatch to continue it. Set useGoal for an autonomous Codex Goal. Declare disjoint writePaths for parallel writes, or [] for read-only work. Returns immediately.',{
 targetAgent:{enum:['antigravity','codex']},sessionId:str,workerId:str,resumeDispatchId:str,objective:str,prompt:str,writePaths:{type:'array',items:str},useGoal:{type:'boolean'},tokenBudget:{type:'integer',minimum:1},onBusy:{enum:['interrupt','steer','queue']},operationId:str,
 codexSettings:{type:'object',properties:{model:str,effort:{enum:codexEfforts},serviceTier:{enum:codexServiceTiers}},additionalProperties:false}
 },['targetAgent','objective','prompt']),
 tool('interrupt_worker','Interrupt or steer a worker.',{dispatchId:str,mode:{enum:['interrupt','steer']},redirectPrompt:str},['dispatchId']),
 tool('read_worker_status','Read the current worker snapshot.',{dispatchId:str},['dispatchId']),
 tool('wait_workers','Wait for a worker event.',{dispatchIds:{type:'array',items:str},timeoutMs:{type:'integer',minimum:0,maximum:60000}})
];
const localTools=[...tools,tool('message_worker','Send an answer or additional instructions to this dispatch.',{dispatchId:str,text:str},['dispatchId','text'])].map(definition=>({
 ...definition,...(definition.name==='dispatch_worker'?{description:definition.description.replace('Returns immediately.','Returns the dispatch ID immediately. Omit workerId for a new worker. Host delivers questions and results to this conversation.')}:{}),inputSchema:{...definition.inputSchema,
  properties:{...definition.inputSchema.properties,...(definition.name==='dispatch_worker'?{background:{type:'boolean'}}:{}),cwd:{type:'string',description:'Absolute path of the current project. Supply it when choosing among multiple roots or when the MCP client cannot answer roots/list.'}}}
}));
function ready(record:DispatchRecord){
 return ['done','failed','stopped','rejected','waiting_approval','awaiting_confirm'].includes(record.status);
}
function waitForRecord(host:Host,visible:()=>DispatchRecord[],ids:string[]|undefined,completionOnly:boolean,signal?:AbortSignal,timeout?:number){
 return new Promise<DispatchRecord|{timedOut:true}|{aborted:true}>(resolve=>{
  const matches=(r:DispatchRecord)=>!ids||ids.includes(r.id);
  const finish=(value:DispatchRecord|{timedOut:true}|{aborted:true})=>{
   clearTimeout(timer);unsubscribe();signal?.removeEventListener('abort',abort);resolve(value);
  };
  const abort=()=>finish({aborted:true});
  const timer=timeout===undefined?undefined:setTimeout(()=>finish({timedOut:true}),timeout);
  const unsubscribe=host.subscribe(r=>{
   if(matches(r)&&(!completionOnly||ready(r))&&visible().some(item=>item.id===r.id))finish(r);
  });
  signal?.addEventListener('abort',abort,{once:true});
  if(signal?.aborted)return abort();
  // An explicit wait can start after the completion event was committed.
  const existing=ids&&visible().find(r=>matches(r)&&ready(r));
  if(existing)finish(existing);
 });
}
export async function handleMcpJsonRpc(host:Host,msg:any,context:{from?:SessionRef;signal?:AbortSignal;localAgy?:true}={}){
 const id=msg?.id??null;
 const error=(code:number,message:string)=>({jsonrpc:'2.0',id,error:{code,message}});
 if(msg?.jsonrpc!=='2.0'||typeof msg.method!=='string')return error(-32600,'Invalid request');
 if(!Object.hasOwn(msg,'id'))return null;
 let result:unknown;
 if(msg.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'orchestrator',version:'1'}};
 else if(msg.method==='ping')result={};
 else if(msg.method==='tools/list')result={tools:context.localAgy?localTools:tools};
 else if(msg.method==='tools/call'){
 const a=msg.params?.arguments??{},name=msg.params?.name;
 const records=()=>host.list(context.from?{cwd:context.from.cwd}:{}).records.filter(r=>!context.from||(r.from.agent===context.from.agent&&r.from.sessionId===context.from.sessionId));
 try{
 let data:unknown;
 if(name==='list_workers')data=records();
 else if(name==='dispatch_worker'){
 if(!context.from)throw Error('Coordinator session is required');
  const {background,...args}=a;
  if(background!==undefined&&(!context.localAgy||typeof background!=='boolean'))throw Error('Invalid background option');
  const body={...args,from:context.from,to:{cwd:context.from.cwd,agent:a.targetAgent,sessionId:a.sessionId}};
  if(context.localAgy&&!host.dispatchLocal)throw Error('Local AGY orchestration is unavailable');
  const r=context.localAgy?await host.dispatchLocal!(body):await host.dispatch(body,true);
 data={dispatchId:r.id,workerId:r.workerId,workerSessionId:r.to.sessionId,status:r.status};
 }else if(name==='message_worker'&&context.localAgy&&context.from&&host.messageWorker){
 data=await host.messageWorker(a.dispatchId,a.text,context.from);
 }else if(name==='wait_workers'){
 if(a.dispatchIds!==undefined&&(!Array.isArray(a.dispatchIds)||!a.dispatchIds.every((v:unknown)=>typeof v==='string')))throw Error('Invalid dispatchIds');
 const timeout=a.timeoutMs??60000;if(!Number.isInteger(timeout)||timeout<0)throw Error('Invalid timeout');
 data=await waitForRecord(host,records,a.dispatchIds,false,context.signal,Math.min(60000,timeout));
 }else if(name==='read_worker_status'||name==='interrupt_worker'){
 const record=records().find(r=>r.id===a.dispatchId);if(!record)throw Error('Unknown dispatch');
 data=name==='read_worker_status'?record:await host.interrupt(record.id,a);
 }else return error(-32602,'Unknown tool');
 result={content:[{type:'text',text:JSON.stringify(data)}]};
 }catch(e){result={isError:true,content:[{type:'text',text:e instanceof Error?e.message:String(e)}]}}
 }else return error(-32601,'Method not found');
 return {jsonrpc:'2.0',id,result};
}

export function recoverAgyCaller(host:Host,message:any,cwd:string): SessionRef|undefined {
 const name=message?.params?.name,args=message?.params?.arguments;
 const id=name==='dispatch_worker'?args?.workerId??args?.resumeDispatchId:
  name==='wait_workers'&&Array.isArray(args?.dispatchIds)?args.dispatchIds[0]:
  name==='message_worker'||name==='read_worker_status'||name==='interrupt_worker'?args?.dispatchId:undefined;
 if(typeof id!=='string'||!id)return;
 const record=host.list({cwd,id}).records[0];
 if(record?.coordinator==='host'&&record.from.agent==='antigravity'&&record.to.agent==='codex')return record.from;
}
export type McpClientRequest=(method:string,params?:object)=>Promise<unknown>;
export async function runMcpStdio(handle:(msg:any,request:McpClientRequest,signal:AbortSignal)=>Promise<unknown>){
 const pending=new Set<Promise<void>>();
 const active=new Map<string|number,AbortController>();
 const requests=new Map<string,(response?:{result?:unknown;error?:unknown})=>void>();
 const request:McpClientRequest=(method,params={})=>new Promise((resolve,reject)=>{
  const id=randomUUID();
  const timer=setTimeout(()=>finish(),5000);
  function finish(response?:{result?:unknown;error?:unknown}){
   clearTimeout(timer);
   requests.delete(id);
   if(!response||response.error)reject(Error('MCP client did not answer '+method));
   else resolve(response.result);
  }
  requests.set(id,finish);
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
 });
 for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
 const task=(async()=>{
   let response;
   try{
    const message=JSON.parse(line);
    if(message?.jsonrpc==='2.0'&&!message.method&&typeof message.id==='string'){
     requests.get(message.id)?.(message);
     return;
    }
    if(message.method==='notifications/cancelled'){
     active.get(message.params?.requestId)?.abort();
     return;
    }
    const controller=new AbortController();
    if(message.id!=null)active.set(message.id,controller);
    try{response=await handle(message,request,controller.signal)}
    finally{if(message.id!=null)active.delete(message.id)}
   }catch(e){response={jsonrpc:'2.0',id:null,error:{code:e instanceof SyntaxError?-32700:-32603,message:String(e)}}}
 if(response!=null)process.stdout.write(JSON.stringify(response)+'\n');
 })();pending.add(task);void task.finally(()=>pending.delete(task));
 }
 for(const finish of requests.values())finish();
 for(const controller of active.values())controller.abort();
 await Promise.all(pending);
}
