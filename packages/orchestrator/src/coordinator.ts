import {randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import {join, posix, win32} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {isAgent, validCodexWorkerSettings, validPolicy, validSessionId} from '../../protocol/orchestration.ts';
import type {AgentKind, AgentRuntimeAdapter, CodexWorkerSettings, DispatchRecord, DispatchPolicy, DispatchRequest, RuntimeTurn, SessionRef} from '../../protocol/orchestration.ts';

import {checkConcurrencyLimits,hasWritePathOverlap,normalizeWritePaths} from './policy.ts';
import {SessionMailbox} from './mailbox.ts';
type Target = DispatchRequest['to'];
type Submission = Parameters<AgentRuntimeAdapter['startTurn']>[0];
type Decision = Parameters<AgentRuntimeAdapter['answerApproval']>[2];
type RecordState = DispatchRecord & {sourceJob?: string; fingerprint?: string; rootKey?:string; goalAttempted?:boolean; interruptSent?: boolean; localCaller?: true};
interface State {policy: DispatchPolicy; bindings: Record<string,SessionRef>; records: RecordState[]}
type Question = {question: string; commandReview?: object; fileReview?: object; options?: {label: string}[]};
export type CodexBridge = Omit<AgentRuntimeAdapter,'getTurnStatus'|'cancelTurn'> & {
  getTurnStatus(id: string): Promise<RuntimeTurn & {inputRequests?: Record<string, Question[]>}>;
  getGoal?(session: string,seedTurn?: string | null): Promise<{status: unknown; outcome?: Pick<RuntimeTurn,'answer'|'progress'>; running?: boolean}>;
  pauseGoal?(session: string): Promise<unknown>;
  cancelTurn(id: string): Promise<unknown>;
};
interface AcpItem {archived?: boolean; cwd?: string; path?: string; conversationId?: string; session?: string; title?: string}
interface AcpRequest {
  (action:'sessions', body:object): Promise<{items:AcpItem[]}>;
  (action:'status', body:object): Promise<RuntimeTurn>;
  (action:'stop'|'cancel-queued'|'answer'|'submit', body:object): Promise<unknown>;
}
interface Options {
  codexBridge: CodexBridge;
  antigravity: AcpRequest;
  stateDir: string | URL;
  onEvent?: (type:'dispatch.updated'|'policy.updated', data:DispatchRecord|DispatchPolicy)=>void;
  notifyAgy?: (target:SessionRef, message:string)=>Promise<void>;
  interval?: number;
  workerSelection?: 'legacy'|'explicit';
  localCodexDefaults?: CodexWorkerSettings;
}
function runtimeError(error: unknown) {
  return (error instanceof Error?error:Error(String(error))) as Error & {httpStatus?: number; code?: string};
}
const terminal = new Set(['done','stopped','failed','rejected']);
const stopped = new Set(['paused','stopped','interrupted','cancelled']);
const goalTerminal = new Set(['complete','blocked','budget_limited','usage_limited','failed','cancelled']);
function goalStatus(value: unknown): DispatchRecord['goalStatus'] {
  if(value==='budgetLimited')return 'budget_limited';
  if(value==='usageLimited')return 'usage_limited';
  if(value==='canceled')return 'cancelled';
  if(value==='active'||value==='paused'||(typeof value==='string'&&goalTerminal.has(value)))
    return value as DispatchRecord['goalStatus'];
  return null;
}
const defaults: DispatchPolicy = {mode:'confirm', maxHops:3,maxDepth:1,maxThreads:4,defaultUseGoal:true,defaultOnBusy:'interrupt', singleWriterLock:true, codexPermission:'danger-full-access'};
function requireValue(ok: unknown, message: string, httpStatus=400): asserts ok {
  if (!ok) throw Object.assign(Error(message), {httpStatus});
}
export function workspaceKey(cwd: unknown) {
  requireValue(typeof cwd==='string' && cwd.length<=4096 && !/[\x00-\x1f]/.test(cwd), '无效项目目录');
  if (/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(cwd))
    return win32.normalize(cwd).replaceAll('\\','/').toLowerCase().replace(/\/+$/,'');
  requireValue(posix.isAbsolute(cwd), '需要主机项目的绝对路径');
  return posix.normalize(cwd).replace(/\/+$/,'') || '/';
}
function ref(input: SessionRef): SessionRef;
function ref(input: Target, optional: true): Target;
function ref(input: Target, optional=false): Target {
  requireValue(input && isAgent(input.agent), '无效助手');
  workspaceKey(input.cwd);
  requireValue(optional && input.sessionId==null || validSessionId(input.agent,input.sessionId), '无效会话 ID');
  requireValue(input.projectId==null || typeof input.projectId==='string' && input.projectId.length<=256, '无效项目 ID');
  return {agent:input.agent,cwd:input.cwd,sessionId:input.sessionId??null,projectId:input.projectId??null};
}
function directive(text?: string) {
  const match=/(?:^|\n)```orchestrator-dispatch[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(text||'');
  if (!match) return;
  try {return JSON.parse(match[1])} catch {return}
}
function receipt(record: DispatchRecord,job: RuntimeTurn) {
  const items=job.progress?.items || (job.rows||[]).flatMap(row=>row.items||[]);
  const tools=items.filter(i=>i.type!=='agyThought').slice(-8).map(i=>({
    tool:String(i.title||i.command||i.type).slice(0,160),status:i.status,exitCode:i.exitCode,
    files:(i.locations||i.changes?.map(change=>change.path)||[]).slice(0,8).map(p=>String(p).slice(0,140))
  }));
  // Include whole JSON fields even when the host returns very large UTF-8 strings.
  let answer=String(job.answer??job.text??'').slice(-2800);
  for (;;) {
    const result=JSON.stringify({dispatchId:record.id,objective:record.objective,status:'done',
      ...(record.goalStatus?{goalStatus:record.goalStatus}:{}),answer,tools});
    if (Buffer.byteLength(result)<=15000) return result;
    if (tools.length) tools.pop(); else answer=answer.slice(Math.ceil(answer.length/2));
  }
}

export class AntigravityAdapter implements AgentRuntimeAdapter {
  request;
  constructor(request: AcpRequest) {this.request=request}
  async sessions({cwd}: Pick<SessionRef,'cwd'>): Promise<SessionRef[]> {
    const {items}=await this.request('sessions',{cwd});
    return items.filter(i=>!i.archived).map(i=>({agent:'antigravity',cwd:i.cwd||i.path||cwd,
      sessionId:i.conversationId||i.session||'',title:i.title}));
  }
  startTurn({id,cwd,sessionId,prompt,model,mode}: Submission) {
    return this.request('submit',{id,cwd,session:sessionId,prompt,model,mode,queue:true,orchestrated:true});
  }
  getTurnStatus(id: string) {return this.request('status',{id})}
  cancelTurn(id: string,job: RuntimeTurn) {return this.request(job.status==='queued'?'cancel-queued':'stop',{id})}
  answerApproval(id: string,token: string,decision: Decision) {return this.request('answer',{id,token,decision})}
}
export class CodexAdapter implements AgentRuntimeAdapter {
  bridge;
  constructor(bridge: CodexBridge) {this.bridge=bridge}
  sessions(target: Target) {return this.bridge.sessions(target)}
  startTurn(input: Submission) {return this.bridge.startTurn(input)}
  async getTurnStatus(id: string) {
    const job=await this.bridge.getTurnStatus(id),pending=Object.entries(job.inputRequests||{})[0];
    if(!pending)return job;
    const [token,questions]=pending,q=questions[0],review=q.commandReview||q.fileReview;
    return {...job,approval:{token,title:q.question,detail:JSON.stringify(review||questions).slice(0,4096),
      canAnswer:!!review && q.options?.some(o=>o.label==='仅允许本次')}};
  }
  cancelTurn(id: string) {return this.bridge.cancelTurn(id)}
  answerApproval(id: string,token: string,decision: Decision) {return this.bridge.answerApproval(id,token,decision)}
}

// All state transitions, including model-initiated dispatches, use one writer per device.
// Stable submission IDs are committed before either adapter can contact the host.
export async function createOrchestrator({codexBridge,antigravity,stateDir,notifyAgy,onEvent=()=>{},interval=650,workerSelection='legacy',localCodexDefaults}: Options) {
  const explicitWorkers=workerSelection==='explicit';
  const defaultPolicy: DispatchPolicy=explicitWorkers
    ? {...defaults,defaultUseGoal:false,defaultOnBusy:'queue'}
    : defaults;
  const adapters: Record<AgentKind,AgentRuntimeAdapter>={codex:new CodexAdapter(codexBridge),antigravity:new AntigravityAdapter(antigravity)};
  const folder=join(stateDir instanceof URL?fileURLToPath(stateDir):stateDir,'orchestrator');
  const path=join(folder,'state.json');
  await mkdir(folder,{recursive:true});
  let state: State={policy:{...defaultPolicy},bindings:{},records:[]};
  try {state=JSON.parse(await readFile(path,'utf8'))} catch(error) {const e=runtimeError(error);if(e.code!=='ENOENT')throw e}
  state.policy={...defaultPolicy,...state.policy};
  const listeners=new Set<(record:DispatchRecord)=>void>();
  const mailbox=new SessionMailbox<RecordState>();
  let checkpoint=JSON.stringify(state);
  let tail: Promise<unknown>=Promise.resolve(),timer: NodeJS.Timeout | undefined,closed=false;
  function serialized<T>(work: ()=>Promise<T>) {
    const result=tail.then(work);
    tail=result.catch(()=>{});
    return result;
  }
  async function commit(type: 'dispatch.updated'|'policy.updated',data: DispatchRecord|DispatchPolicy) {
    const tmp=join(folder,randomUUID()+'.tmp');
    const next=JSON.stringify(state);
    try {
      await writeFile(tmp,next,{mode:0o600});
      for(let retry=0;;retry++){
        try{await rename(tmp,path);break}
        catch(error){
          if(process.platform!=='win32'||retry>=4||!['EPERM','EACCES','EBUSY'].includes(runtimeError(error).code??''))throw error;
          await delay(10*2**retry)
        }
      }
    } catch(error) {
      await unlink(tmp).catch(()=>{});
      const saved: State=JSON.parse(checkpoint);
      records.splice(0,records.length,...saved.records);state.policy=saved.policy;state.bindings=saved.bindings;
      throw Object.assign(Error('保存调度状态失败',{cause:error}),{code:'STATE_WRITE'});
    }
    checkpoint=next;
    if(type==='dispatch.updated')for(const listener of listeners)listener(structuredClone(data as DispatchRecord));
    onEvent(type,structuredClone(data));
  }
  const records: RecordState[]=state.records;
  // Adopt outstanding local dispatches from the synchronous MCP implementation.
  if(notifyAgy)for(const record of records){
    if(record.localCaller && record.notifyOrigin===undefined && !terminal.has(record.status))record.notifyOrigin=true;
  }
  const find=(id: string)=>records.find(r=>r.id===id);
  function bindingKey(r: RecordState){
    if(r.to.agent!=='codex')return r.to.agent+'|'+workspaceKey(r.to.cwd);
    const source=find(r.chainId)?.from??r.from;
    return JSON.stringify([source.agent,source.sessionId,r.to.agent,workspaceKey(r.to.cwd)])
  }
  async function update(r: RecordState,changes: Partial<RecordState>) {
    if(r.notifyOrigin && (!r.delivery || r.delivery.kind==='question') && changes.status && ['done','failed','stopped'].includes(changes.status)){
      changes.delivery={id:randomUUID(),text:changes.summary||changes.status,kind:changes.status};
    }
    Object.assign(r,changes,{updatedAt:Date.now()});
    if(terminal.has(r.status))r.completedAt??=r.updatedAt;
    await commit('dispatch.updated',r);
  }
  async function add(body: DispatchRequest,parent?: RecordState | null,sourceJob?: string,localCaller?: true) {
    const from=ref(body.from);
    const to=ref({...body.to,cwd:body.to?.cwd??from.cwd},true);
    requireValue(from.agent!==to.agent && workspaceKey(from.cwd)===workspaceKey(to.cwd),'只能委派给同项目的另一助手');
    const worker=resolveWorker(body,from,to);
    requireValue(typeof body.prompt==='string' && body.prompt.trim() && Buffer.byteLength(body.prompt)<=16000,'委派消息须在 16 KB 内');
    requireValue(typeof body.objective==='string' && body.objective.trim() && body.objective.length<=512,'任务目标须在 512 字内');
    requireValue(body.autoReturn==null || typeof body.autoReturn==='boolean','无效回传选项');
    // Target replies and receipt replies share one budget, even when both request another turn.
    const hop=parent?records.reduce((last,r)=>r.chainId===parent.chainId?Math.max(last,r.hop):last,0)+1:1;
    const id=randomUUID();
    requireValue(hop<=state.policy.maxHops,'已达到最大调度跳数',409);
    if(parent)requireValue(!records.some(r=>r.chainId===parent.chainId && (r.cancelRequested||['failed','stopped','rejected'].includes(r.status))), '调度链已停止',409);
    const record: RecordState={id,chainId:parent?.chainId||id,parentDispatchId:parent?.id||null,sourceJob,hop,from,to,
      ...(localCaller?{localCaller,notifyOrigin:!!notifyAgy}:{}),
      ...(explicitWorkers?{coordinator:'host' as const,...(to.agent==='codex'?{workerId:worker?.workerId??id}:{})}:{}),
      objective:body.objective.trim(),prompt:body.prompt,autoReturn:!localCaller&&body.autoReturn!==false,
      status:state.policy.mode==='confirm'&&!localCaller?'awaiting_confirm':'queued',createdAt:Date.now(),updatedAt:Date.now()};
    const writePaths=normalizeWritePaths(body.writePaths);
    requireValue(body.operationId==null||typeof body.operationId==='string'&&body.operationId.length>0&&body.operationId.length<=256,'无效幂等键');
    requireValue(body.useGoal===undefined||typeof body.useGoal==='boolean','无效 Goal 选项');
    requireValue(body.tokenBudget==null||Number.isSafeInteger(body.tokenBudget)&&body.tokenBudget>0,'无效 token 预算');
    requireValue(body.onBusy===undefined||['interrupt','steer','queue'].includes(body.onBusy),'无效忙碌策略');
    requireValue(body.codexSettings===undefined||to.agent==='codex'&&validCodexWorkerSettings(body.codexSettings),'无效 Codex 执行设置');
    const settings=body.codexSettings;
    const fingerprint=JSON.stringify([from,to,record.objective,record.prompt,record.autoReturn,parent?.id,writePaths,body.useGoal,body.tokenBudget,body.onBusy,
      ...(explicitWorkers?[worker?.workerId]:[]),...(settings?[settings.model,settings.effort,settings.serviceTier]:[])]);
    const previous=body.operationId&&records.find(r=>r.operationId===body.operationId&&r.from.agent===from.agent&&r.from.sessionId===from.sessionId);
    if(previous){
      if(previous.fingerprint!==fingerprint)throw Object.assign(Error('Operation ID conflict'),{httpStatus:409,code:'OPERATION_ID_CONFLICT'});
      return previous;
    }
    const rootKey=parent?.rootKey??JSON.stringify([workspaceKey(from.cwd),from.agent,from.sessionId]);
    const siblings=records.filter(r=>(r.rootKey??JSON.stringify([workspaceKey(r.from.cwd),r.from.agent,r.from.sessionId]))===rootKey);
    checkConcurrencyLimits({records:siblings.map(r=>({...r,chainId:rootKey})),chainId:rootKey,parentDepth:parent?.depth??(parent?1:0),policy:state.policy});
    Object.assign(record,{rootKey,fingerprint,operationId:body.operationId,depth:(parent?.depth??(parent?1:0))+1,
      codexSettings:localCaller&&localCodexDefaults?{...localCodexDefaults,...settings}:settings,
      writePaths:body.writePaths===undefined?undefined:writePaths,onBusy:body.onBusy??state.policy.defaultOnBusy,
      useGoal:body.useGoal??state.policy.defaultUseGoal,tokenBudget:body.tokenBudget});
    records.push(record);
    await commit('dispatch.updated',record);
    return record;
  }
  function resolveWorker(body: DispatchRequest,from: SessionRef,to: Target) {
    if(body.workerId===undefined&&body.resumeDispatchId===undefined)return;
    const id=body.workerId??body.resumeDispatchId;
    requireValue(explicitWorkers&&to.agent==='codex'&&!to.sessionId&&typeof id==='string'&&
      (body.workerId===undefined||body.resumeDispatchId===undefined),'请选择一个 Codex worker 或派单作为续派目标');
    const selected=find(id);
    requireValue(selected?.workerId&&(body.resumeDispatchId!==undefined||selected.workerId===id)&&
      selected.from.agent===from.agent&&selected.from.sessionId===from.sessionId&&
      workspaceKey(selected.to.cwd)===workspaceKey(to.cwd),'找不到该项目下可续派的 worker',404);
    const worker=find(selected.workerId);
    requireValue(worker?.to.sessionId,'该 worker 尚无可续派的 Codex 会话',409);
    to.sessionId=worker.to.sessionId;
    return worker;
  }
  async function intercept(from: Target,job: RuntimeTurn,parent?: RecordState) {
    const command=directive(job.answer??job.text);
    if(!command || records.some(r=>r.sourceJob===job.id))return;
    try {
      requireValue(validSessionId(from.agent,from.sessionId),'无效的发起会话');
      await add({from:{...from,sessionId:from.sessionId},to:{agent:command.toAgent,sessionId:command.toSessionId,cwd:from.cwd,projectId:from.projectId},
        objective:command.objective,prompt:command.prompt,autoReturn:command.autoReturn},parent,job.id);
    } catch(error) {const e=runtimeError(error);
      if(!e.httpStatus)throw e;
      if(parent)await update(parent,{dispatchNotice:e.message});
    }
  }
  async function sessions(target: Target) {
    return (await adapters[target.agent].sessions(target)).filter(s=>validSessionId(target.agent,s.sessionId)
      && workspaceKey(s.cwd)===workspaceKey(target.cwd));
  }
  async function reserve(r: RecordState) {
    if((!r.sourceJob||explicitWorkers)&&!r.localCaller)requireValue((await sessions(r.from)).some(s=>s.sessionId===r.from.sessionId),
      '发起会话已删除、归档或不属于此项目',409);
    const bound=explicitWorkers&&r.to.agent==='codex'?undefined:state.bindings[bindingKey(r)];
    const available=r.to.sessionId||bound||r.to.agent==='antigravity'?await sessions(r.to):[];
    const idle=available.filter(s=>!records.some(other=>other!==r&&!terminal.has(other.status)&&other.targetJobId&&other.to.agent===s.agent&&other.to.sessionId===s.sessionId));
    const selected=r.to.sessionId?available.find(s=>s.sessionId===r.to.sessionId):
      idle.find(s=>s.sessionId===bound?.sessionId)??(r.to.agent==='antigravity'?idle[0]:undefined);
    requireValue(!r.to.sessionId||selected,'目标会话已删除、归档或不属于此项目',409);
    if(selected)r.to={...r.to,...selected};
    await update(r,{targetJobId:randomUUID(),permission:state.policy.codexPermission});
  }
  async function status(adapter: AgentRuntimeAdapter,id: string) {
    try {return await adapter.getTurnStatus(id)}
    catch(error) {const e=runtimeError(error);if(e.httpStatus!==404 && e.code!=='ENOENT')throw e;return null}
  }
  async function advance(r: RecordState) {
    const returning=!!r.returnJobId;
    const target=returning?r.from:r.to,adapter=adapters[target.agent];
    const id=returning?r.returnJobId:r.targetJobId;
    requireValue(id,'缺少调度任务 ID');
    let job=await status(adapter,id);
    const sessionId=job?.session||job?.thread||(!returning?r.to.sessionId:null);
    const hasGoal=()=>!returning&&target.agent==='codex'&&r.useGoal&&r.goalAttempted&&!!r.goalStatus;
    if(r.cancelRequested) {
      if(hasGoal()&&sessionId&&r.goalStatus==='active'&&codexBridge.pauseGoal){
        await codexBridge.pauseGoal(sessionId);await update(r,{goalStatus:'paused'});
      }
      if(!job || terminal.has(job.status)||stopped.has(job.status)||['error','disconnected'].includes(job.status))
        await update(r,{status:'stopped',approval:null});
      else if(!r.interruptSent){
        try {await adapter.cancelTurn(id,job);await update(r,{interruptSent:true})}
        catch(error){const e=runtimeError(error);if(e.httpStatus!==409)throw e}
      }
      return;
    }
    if(!job) {
      try {
        if(returning && !(await sessions(target)).some(s=>s.sessionId===target.sessionId))
          throw Error('发起会话已删除、归档或不属于此项目');
        const sandbox=state.policy.codexPermission;
        const permissions=target.agent!=='codex'?{}:sandbox==='ask'?{sandbox}:{sandbox,approvalPolicy:'never'};
        await adapter.startTurn({...target,id,prompt:returning?'委派结果\n'+r.summary:r.notifyOrigin?(r.followup??r.prompt)+'\n\n如需要协调者决定，请在最终答复首行单独写 [AGY_QUESTION]，下一行写问题，然后结束本轮等待答复。':r.prompt,queue:true,...permissions,
          ...(!returning?r.codexSettings:{}),
          ...(explicitWorkers&&!returning&&r.from.agent==='antigravity'&&target.agent==='codex'?{allowProjectRegistration:true}:{})});
      } catch(error) {const e=runtimeError(error);if(e.code==='SESSION_BUSY')return;throw e}
      return;
    }
    if(!returning && (job.session||job.thread) && sessionId) {
      const key=bindingKey(r);
      const bind=r.to.agent!=='codex'||(!explicitWorkers&&!r.to.sessionId);
      if(r.to.sessionId!==sessionId || bind&&state.bindings[key]?.sessionId!==sessionId) {
        r.to={...r.to,sessionId};
        if(bind)state.bindings[key]={...r.to,sessionId};
        await update(r,{});
      }
    }
    if(!returning){
      if(r.useGoal&&(job.session||job.thread)&&sessionId&&target.agent==='codex'&&!r.goalAttempted&&codexBridge.setGoal&&
         !stopped.has(job.status)&&!['error','failed','disconnected'].includes(job.status)){
        let activated=false;
        try{await codexBridge.setGoal(sessionId,r.objective,r.tokenBudget);activated=true}catch(error){
          const e=runtimeError(error);
          if(/OFFLINE|DISCONNECT|TRANSPORT|TIMEOUT|RATE_LIMIT/i.test([e.code,e.message].join(' ')))throw e;
        }
        await update(r,{goalAttempted:true,goalStatus:activated?'active':null});
      }
      const hostGoal=hasGoal()&&sessionId?await codexBridge.getGoal?.(sessionId,job.turn):null;
      const nextGoal=goalStatus(hostGoal?.status)??r.goalStatus;
      if(hostGoal?.outcome)job={...job,...hostGoal.outcome};
      const items=job.progress?.items??(job.rows??[]).flatMap(row=>row.items??[]);
      const last=items.at(-1);
      const changedFiles=[...new Set([...(r.changedFiles??[]),...(job.changedFiles??[]),...items.flatMap(i=>i.changes?.map(c=>c.path)??[])])];
      const liveActivity=String(last?.title??last?.command??last?.type??'').split(/\r?\n/)[0].slice(0,240)||null;
      if(liveActivity!==r.liveActivity||JSON.stringify(changedFiles)!==JSON.stringify(r.changedFiles)||nextGoal!==r.goalStatus)
        await update(r,{liveActivity,changedFiles,goalStatus:nextGoal});
      if(r.notifyOrigin && job.status==='done' && /^\[AGY_QUESTION\]\r?\n/.test(job.answer??job.text??'')){
        const question=(job.answer??job.text??'').split(/\r?\n/).slice(1).join('\n').trim();
        if(question){
          if(hasGoal()&&sessionId&&nextGoal==='active'&&codexBridge.pauseGoal)await codexBridge.pauseGoal(sessionId);
          await update(r,{question,delivery:{id:randomUUID(),kind:'question',text:question}});
          return;
        }
      }
      if(r.notifyOrigin && job.status==='done' && ['failed','cancelled','blocked','budget_limited','usage_limited'].includes(nextGoal??'') && !hostGoal?.running){
        await update(r,{status:nextGoal==='cancelled'?'stopped':'failed',summary:job.answer||job.text||String(nextGoal),approval:null});
        return;
      }
      if(job.status==='done'&&hasGoal()&&(!goalTerminal.has(goalStatus(hostGoal?.status)??'')||hostGoal?.running)){
        if(r.status!=='running'||r.approval)await update(r,{status:'running',approval:null});
        return;
      }
    }
    if(job.status==='done') {
      if(!r.localCaller)await intercept(returning?r.from:r.to,job,r);
      if(!returning && r.autoReturn)await update(r,{status:'returning',approval:null,summary:receipt(r,job),returnJobId:randomUUID()});
      else await update(r,{status:'done',approval:null,summary:returning?r.summary:receipt(r,job)});
      return;
    }
    if(stopped.has(job.status)||['error','failed','disconnected'].includes(job.status)) {
      await update(r,{status:stopped.has(job.status)?'stopped':'failed',approval:null,summary:job.error||job.status});
      return;
    }
    const approval=job.approval?{...job.approval,agent:target.agent,jobId:id,canAnswer:job.approval.canAnswer!==false}:null;
    const next=approval?'waiting_approval':returning?'returning':job.status==='queued'?'queued':'running';
    const returnStarted=returning&&job.status!=='queued';
    if(r.status!==next || returnStarted!==!!r.returnStarted || JSON.stringify(approval)!==JSON.stringify(r.approval??null))
      await update(r,{status:next,approval,returnStarted});
  }
  async function tick() {
    for(const {id} of [...records]) {
      const r=find(id);if(!r)continue;
      if(r.delivery && !r.delivery.sent && notifyAgy && (r.delivery.retryAt??0)<=Date.now()){
        const delivery=r.delivery;
        try {
          await notifyAgy(r.from,JSON.stringify({dispatchId:r.id,messageId:delivery.id,type:delivery.kind,
            text:delivery.text,...(delivery.kind==='question'?{replyTool:'message_worker'}:{})}));
          await update(r,{delivery:{...delivery,sent:true,error:undefined}});
        }catch(error){
          if(runtimeError(error).code==='STATE_WRITE')throw error;
          await update(r,{delivery:{...delivery,error:runtimeError(error).message,retryAt:Date.now()+30000}});
        }
      }
      if(r.question&&!terminal.has(r.status)&&!r.cancelRequested)continue;
      if(terminal.has(r.status)||r.status==='awaiting_confirm')continue;
      try {
        if(!r.targetJobId) {
          if(r.hop>state.policy.maxHops)throw Error('已达到最大调度跳数');
          if(r.parentDispatchId && records.some(p=>p.chainId===r.chainId && ['failed','stopped','rejected'].includes(p.status))){
            await update(r,{status:'stopped',summary:'上级调度已停止'});continue;
          }
          const same=records.filter(other=>other!==r && other.targetJobId && !terminal.has(other.status)
            && workspaceKey(other.to.cwd)===workspaceKey(r.to.cwd));
          const busy=same.find(o=>r.to.sessionId&&o.to.agent===r.to.agent&&o.to.sessionId===r.to.sessionId&&!o.returnJobId);
          if(busy&&!busy.cancelRequested&&r.onBusy!=='queue'){
            await mailbox.deliver(String(r.to.sessionId),{fingerprint:r.id,onBusy:r.onBusy??'interrupt'},{
              busy:()=>true,interrupt:()=>update(busy,{cancelRequested:true}),queue:async()=>r,send:async()=>r,
              steer:async()=>{requireValue(codexBridge.steerTurn&&r.to.agent==='codex','主机不支持插话',409);
                await codexBridge.steerTurn(busy.targetJobId!,r.prompt);await update(r,{status:'done',summary:'已发送补充要求'});return r}
            });
            if(terminal.has(r.status))continue;
          }
          const blocker=busy??same.find(other=>state.policy.singleWriterLock&&hasWritePathOverlap(r.writePaths,other.writePaths));
          if(blocker){if(r.blockedByDispatchId!==blocker.id)await update(r,{blockedByDispatchId:blocker.id});continue}
          r.blockedByDispatchId=null;
          await reserve(r);
        }
        await advance(r);
      } catch(error) {const e=runtimeError(error);
        if(e.code==='STATE_WRITE'||e.code==='CODEX_UNAVAILABLE'||
          /OFFLINE|DISCONNECT|TRANSPORT|TIMEOUT|RATE_LIMIT/i.test([e.code,e.message].join(' '))||r.cancelRequested)continue;
        await update(r,{status:'failed',approval:null,summary:e.message});
      }
    }
  }
  function schedule() {
    if(closed||!interval||timer)return;
    timer=setTimeout(async()=>{
      try {await serialized(tick)}catch(error){const e=runtimeError(error);console.error('Orchestrator:',e.message)}
      timer=undefined;if(records.some(r=>r.delivery&&!r.delivery.sent||!terminal.has(r.status)&&r.status!=='awaiting_confirm'))schedule();
    },interval);
    timer.unref();
  }
  schedule();
  return {
    list:({cwd,id}: {cwd?: string;id?: string}={})=>{
      const key=cwd&&workspaceKey(cwd);
      return structuredClone({records:records.filter(r=>(!id||r.id===id)&&(!key||workspaceKey(r.from.cwd)===key)),
        policy:state.policy,bindings:Object.entries(state.bindings).filter(([id,b])=>!id.startsWith('codex|')&&
          (!key||workspaceKey(b.cwd)===key)).map(([,b])=>b)});
    },
    subscribe(listener:(record:DispatchRecord)=>void){listeners.add(listener);return ()=>{listeners.delete(listener)}},
    messageWorker(id:string,text:string,from:SessionRef){return serialized(async()=>{
      const r=find(id);
      requireValue(r?.localCaller && r.from.sessionId===from.sessionId && from.agent==='antigravity' &&
        workspaceKey(r.from.cwd)===workspaceKey(from.cwd),'找不到当前会话的派单',404);
      requireValue(typeof text==='string' && text.trim() && Buffer.byteLength(text)<=12000,'消息须在 12 KB 内');
      requireValue(!terminal.has(r.status)&&!r.cancelRequested,'派单已结束，请用 workerId 续派',409);
      if(r.question && r.to.sessionId){
        await update(r,{question:undefined,delivery:undefined,followup:text,targetJobId:randomUUID(),goalAttempted:false,goalStatus:null,status:'running'});
      }else{
        requireValue(r.targetJobId && codexBridge.steerTurn,'Worker 尚未开始接收补充要求',409);
        await codexBridge.steerTurn(r.targetJobId,text);
      }
      schedule();return {dispatchId:id,accepted:true};
    })},
    interrupt(id:string,options:{mode?:'interrupt'|'steer';redirectPrompt?:string;reason?:string}={}){return serialized(async()=>{
      const r=find(id);requireValue(r&&!terminal.has(r.status),'委派已结束或不存在',409);
      requireValue(!options.mode||['interrupt','steer'].includes(options.mode),'无效中断模式');
      if(options.mode==='steer'){
        requireValue(options.redirectPrompt&&r.to.agent==='codex'&&r.targetJobId&&!r.returnJobId&&codexBridge.steerTurn,'此任务不支持插话',409);
        await codexBridge.steerTurn(r.targetJobId,options.redirectPrompt);
      }else{
        await update(r,{cancelRequested:true,status:r.targetJobId?r.status:'stopped',summary:options.reason});
        if(r.targetJobId)await advance(r);
        if(options.redirectPrompt) {
          const {workerId,...request}=r;
          await add({...request,...(workerId&&r.to.sessionId?{to:{...r.to,sessionId:null},workerId}:{}),
            prompt:options.redirectPrompt,operationId:null,onBusy:'queue'},null,undefined,r.localCaller);
        }
      }
      schedule();return structuredClone(r);
    })},
    sessions:async (cwd: string)=>(await Promise.all((['codex','antigravity'] as const).map(agent=>sessions({agent,cwd})))).flat(),
    dispatchLocal(body: DispatchRequest) {
      return serialized(async()=>{
        requireValue(explicitWorkers&&body?.from?.agent==='antigravity'&&body.to?.agent==='codex'&&
          !body.parentDispatchId,'本机入口仅接受独立的 AGY 到 Codex 派单');
        const record=await add(body,null,undefined,true);
        schedule();
        return structuredClone(record);
      });
    },
    async dispatch(body: DispatchRequest,fromCli=false) {
      return serialized(async()=>{
        const parent=body.parentDispatchId?find(body.parentDispatchId):fromCli&&records.find(r=>{
          if(terminal.has(r.status)||!r.targetJobId)return false;
          const active=r.returnJobId?r.from:r.to;
          return active.agent===body.from?.agent && active.sessionId===body.from?.sessionId
            && workspaceKey(active.cwd)===workspaceKey(body.from.cwd);
        });
        requireValue(!body.parentDispatchId||parent,'找不到上级委派',404);
        if(parent)requireValue([parent.from,parent.to].some(s=>s.agent===body.from?.agent && s.sessionId===body.from?.sessionId
          && workspaceKey(s.cwd)===workspaceKey(body.from.cwd)),'发起会话与调度链不匹配');
        const predecessor=explicitWorkers?find(body.workerId??body.resumeDispatchId??''):undefined;
        const record=await add(body,parent||null,undefined,predecessor?.localCaller);schedule();return structuredClone(record);
      });
    },
    observe(agent: AgentKind,job: RuntimeTurn) {
      const cwd=job.cwd;
      if(job.status!=='done'||!cwd||!directive(job.answer??job.text))return Promise.resolve();
      return serialized(async()=>{
        if(records.some(r=>r.targetJobId===job.id||r.returnJobId===job.id))return;
        await intercept({agent,cwd,sessionId:job.thread||job.session,projectId:job.selection?.projectId},job);schedule();
      });
    },
    policy(patch: Partial<DispatchPolicy>={}) {return serialized(async()=>{
      const policy={...state.policy,...patch};
      requireValue(validPolicy(policy) && Object.keys(policy).every(k=>Object.hasOwn(defaults,k)),'无效调度策略');
      if(Object.keys(patch).length){state.policy=policy;await commit('policy.updated',policy)}
      return {...policy};
    })},
    approve({id,decision,token}: {id: string;decision: string;token?: string}) {return serialized(async()=>{
      const r=find(id);
      requireValue(r && ['approve','reject'].includes(decision),'无效委派或决定');
      if(r.status==='waiting_approval') {
        requireValue(!r.cancelRequested && token && token===r.approval?.token && r.approval.canAnswer,'审批已关闭或需要在会话中回答',409);
        await adapters[r.approval.agent].answerApproval(r.approval.jobId,token,decision==='approve'?'allow-once':'reject-once');
        await update(r,{status:r.returnJobId?'returning':'running',approval:null});
      } else {
        requireValue(r.status==='awaiting_confirm' && !token,'此委派已处理',409);
        await update(r,{status:decision==='approve'?'queued':'rejected'});
      }
      schedule();return structuredClone(r);
    })},
    cancel({id}: {id: string}) {return serialized(async()=>{
      const record=find(id);requireValue(record,'找不到委派',404);
      const chain=records.filter(r=>r.chainId===record.chainId&&!terminal.has(r.status));
      // Persist the whole chain's cancellation fence before attempting any interrupt.
      for(const r of chain){r.cancelRequested=true;if(!r.targetJobId){r.status='stopped';r.completedAt=Date.now()}}
      for(const r of chain)await update(r,{approval:null});
      schedule();return structuredClone(record);
    })},
    tick:()=>serialized(tick),
    close:async()=>{closed=true;clearTimeout(timer);await tail}
  };
}
