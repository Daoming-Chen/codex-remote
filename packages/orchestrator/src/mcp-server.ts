import {createInterface} from 'node:readline';
import type {DispatchRecord,DispatchRequest,SessionRef} from '../../protocol/orchestration.ts';
type Host={
 list(filter?:{id?:string;cwd?:string}):{records:DispatchRecord[]};
 dispatch(body:DispatchRequest,cli?:boolean):Promise<DispatchRecord>;
 interrupt(id:string,params:any):Promise<unknown>;
 subscribe(listener:(record:DispatchRecord)=>void):()=>void;
};
const str={type:'string'};
function tool(name:string,description:string,properties:object,required:string[]=[]){
 return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}};
}
const tools=[
 tool('list_workers','List worker dispatches.',{}),
 tool('dispatch_worker','Delegate a substantial autonomous Goal. Declare disjoint writePaths for parallel writes, or [] for read-only work. Returns immediately.',{
 targetAgent:{enum:['antigravity','codex']},sessionId:str,objective:str,prompt:str,writePaths:{type:'array',items:str},useGoal:{type:'boolean',default:true},tokenBudget:{type:'integer',minimum:1},onBusy:{enum:['interrupt','steer','queue'],default:'interrupt'},operationId:str
 },['targetAgent','objective','prompt']),
 tool('interrupt_worker','Interrupt or steer a worker.',{dispatchId:str,mode:{enum:['interrupt','steer']},redirectPrompt:str},['dispatchId']),
 tool('read_worker_status','Read the current worker snapshot.',{dispatchId:str},['dispatchId']),
 tool('wait_workers','Wait for a worker event.',{dispatchIds:{type:'array',items:str},timeoutMs:{type:'integer',minimum:0,maximum:60000}})
];
export async function handleMcpJsonRpc(host:Host,msg:any,context:{from?:SessionRef;signal?:AbortSignal}={}){
 const id=msg?.id??null;
 const error=(code:number,message:string)=>({jsonrpc:'2.0',id,error:{code,message}});
 if(msg?.jsonrpc!=='2.0'||typeof msg.method!=='string')return error(-32600,'Invalid request');
 if(!Object.hasOwn(msg,'id'))return null;
 let result:unknown;
 if(msg.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'orchestrator',version:'1'}};
 else if(msg.method==='ping')result={};
 else if(msg.method==='tools/list')result={tools};
 else if(msg.method==='tools/call'){
 const a=msg.params?.arguments??{},name=msg.params?.name;
 const records=()=>host.list(context.from?{cwd:context.from.cwd}:{}).records.filter(r=>!context.from||(r.from.agent===context.from.agent&&r.from.sessionId===context.from.sessionId));
 try{
 let data:unknown;
 if(name==='list_workers')data=records();
 else if(name==='dispatch_worker'){
 if(!context.from)throw Error('Coordinator session is required');
 const r=await host.dispatch({...a,from:context.from,to:{cwd:context.from.cwd,agent:a.targetAgent,sessionId:a.sessionId}},true);
 data={dispatchId:r.id,workerSessionId:r.to.sessionId,status:r.status};
 }else if(name==='wait_workers'){
 if(a.dispatchIds!==undefined&&(!Array.isArray(a.dispatchIds)||!a.dispatchIds.every((v:unknown)=>typeof v==='string')))throw Error('Invalid dispatchIds');
 const timeout=a.timeoutMs??60000;if(!Number.isInteger(timeout)||timeout<0)throw Error('Invalid timeout');
 data=await new Promise(resolve=>{
 const finish=(value:unknown)=>{clearTimeout(timer);unsubscribe();context.signal?.removeEventListener('abort',abort);resolve(value)};
 const abort=()=>finish({aborted:true});
 const timer=setTimeout(()=>finish({timedOut:true}),Math.min(60000,timeout));
 const unsubscribe=host.subscribe(r=>{if((!a.dispatchIds||a.dispatchIds.includes(r.id))&&records().some(item=>item.id===r.id))finish(r)});
 context.signal?.addEventListener('abort',abort,{once:true});if(context.signal?.aborted)abort();
 });
 }else if(name==='read_worker_status'||name==='interrupt_worker'){
 const record=records().find(r=>r.id===a.dispatchId);if(!record)throw Error('Unknown dispatch');
 data=name==='read_worker_status'?record:await host.interrupt(record.id,a);
 }else return error(-32602,'Unknown tool');
 result={content:[{type:'text',text:JSON.stringify(data)}]};
 }catch(e){result={isError:true,content:[{type:'text',text:e instanceof Error?e.message:String(e)}]}}
 }else return error(-32601,'Method not found');
 return {jsonrpc:'2.0',id,result};
}
export async function runMcpStdio(handle:(msg:any)=>Promise<unknown>){
 const pending=new Set<Promise<void>>();
 for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
 const task=(async()=>{
 let response;try{response=await handle(JSON.parse(line))}catch(e){response={jsonrpc:'2.0',id:null,error:{code:e instanceof SyntaxError?-32700:-32603,message:String(e)}}}
 if(response!=null)process.stdout.write(JSON.stringify(response)+'\n');
 })();pending.add(task);void task.finally(()=>pending.delete(task));
 }await Promise.all(pending);
}
