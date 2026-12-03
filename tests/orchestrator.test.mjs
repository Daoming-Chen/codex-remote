import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createReceiverOrchestrationRoute} from '../apps/receiver/src/orchestrator-route.mts';
import {createAntigravity} from '../apps/receiver/src/antigravity.mts';
import {randomUUID} from 'node:crypto';
import {createOrchestrator} from '../apps/receiver/src/orchestrator.mts';

const cwd='C:\\Repo',from={agent:'antigravity',cwd,sessionId:'source'};
const request={from,to:{agent:'codex'},objective:'检查测试',prompt:'运行测试'};
const block=agent=>'回复\n```orchestrator-dispatch\n'+JSON.stringify({toAgent:agent,objective:'review',prompt:'review'})+'\n```';
async function fixture(t,goal={},options={}) {
  const stateDir=await mkdtemp(join(tmpdir(),'orchestrator-')),jobs=new Map(),starts=[],answers=[],events=[];
  let threads=[],busy=false,engine;
  function start(data,agent) {
    assert(!jobs.has(data.id),'job submitted twice');
    if(busy && agent==='codex')throw Object.assign(Error('busy'),{code:'SESSION_BUSY'});
    starts.push({...data,agent});
    const sessionId=data.sessionId||randomUUID();
    if(agent==='codex' && !data.sessionId)threads.push({agent,cwd,sessionId});
    jobs.set(data.id,{id:data.id,status:'running',cwd,session:sessionId});
  }
  function status(id) {
    if(!jobs.has(id))throw Object.assign(Error('missing'),{httpStatus:404});
    return jobs.get(id);
  }
  const config={interval:0,stateDir,onEvent:(type,data)=>events.push({type,data}),...options,
    codexBridge:{
      sessions:()=>threads,startTurn:data=>start(data,'codex'),getTurnStatus:status,
      cancelTurn:id=>{status(id).status='interrupted'},
      answerApproval:(id,token,decision)=>{answers.push({id,token,decision});delete status(id).approval},
      ...goal
    },
    antigravity:async(action,body)=>{
      if(action==='submit'){assert.equal(body.queue,true);return start({...body,sessionId:body.session},'antigravity')}
      if(action==='sessions')return {items:[{conversationId:from.sessionId,cwd},{conversationId:'different-source',cwd}]};
      if(action==='status')return status(body.id);
      if(action==='stop'){status(body.id).status='stopped';return}
      assert.fail(action);
    }};
  engine=await createOrchestrator(config);
  t.after(async()=>{await engine.close();await rm(stateDir,{recursive:true,force:true})});
  return {get e(){return engine},stateDir,starts,jobs,answers,events,
    record:id=>engine.list().records.find(r=>r.id===id),
    async auto(){await engine.policy({mode:'auto'})},
    async restart(){await engine.close();engine=await createOrchestrator(config)},
    busy:value=>{busy=value},archive:()=>{threads=[]},
    existingCodex:(sessionId)=>threads.push({agent:'codex',cwd,sessionId})};
}

test('AGY delegates to Codex and receives a bounded structured result on the original session',async t=>{
  const f=await fixture(t);await f.auto();
  assert.equal(f.e.list().policy.codexPermission,'danger-full-access');
  const {id}=await f.e.dispatch(request);await f.e.tick();
  assert.equal(f.starts[0].sandbox,'danger-full-access');
  assert.equal(f.starts[0].approvalPolicy,'never');
  const job=f.jobs.get(f.record(id).targetJobId);
  Object.assign(job,{status:'done',answer:'通过',progress:{items:[{type:'commandExecution',exitCode:0}]}});
  await f.e.tick();assert.equal(f.record(id).status,'returning');await f.e.tick();
  assert.equal(f.starts[1].sessionId,'source');
  const receipt=JSON.parse(f.starts[1].prompt.split('\n')[1]);
  assert.equal(receipt.tools[0].exitCode,0);assert.equal(receipt.answer,'通过');
  f.jobs.get(f.record(id).returnJobId).status='done';await f.e.tick();
  assert.equal(f.record(id).status,'done');
});

test('old orchestration state inherits the Codex permission default',async t=>{
  const f=await fixture(t);
  const old={mode:'auto',maxHops:5,singleWriterLock:false};
  await writeFile(join(f.stateDir,'orchestrator','state.json'),JSON.stringify({policy:old,bindings:{},records:[]}));
  await f.restart();
  assert.deepEqual(f.e.list().policy,{...old,maxDepth:1,maxThreads:4,defaultOnBusy:'interrupt',defaultUseGoal:true,codexPermission:'danger-full-access'});
  await f.e.policy({maxHops:6});
  await f.restart();
  assert.deepEqual(f.e.list().policy,{...old,maxDepth:1,maxThreads:4,defaultOnBusy:'interrupt',defaultUseGoal:true,maxHops:6,codexPermission:'danger-full-access'});
});

test('active Goal survives completed seed turn and restart until the host reports convergence',async t=>{
  let host={status:'active'},sets=0;
  const f=await fixture(t,{setGoal:async()=>{sets++},getGoal:async()=>host});await f.auto();
  const {id}=await f.e.dispatch({...request,useGoal:true});await f.e.tick();
  const job=f.jobs.get(f.record(id).targetJobId);
  await f.e.tick();assert.equal(f.record(id).goalStatus,'active');
  Object.assign(job,{status:'done',answer:'初次回复'});await f.e.tick();
  assert.equal(f.record(id).status,'running');assert.equal(f.record(id).returnJobId,undefined);
  await f.restart();
  for(const state of [{status:null},{status:'paused'},{status:'complete',running:true}]){
    host=state;await f.e.tick();assert.equal(f.record(id).status,'running')
  }
  host={status:'complete',outcome:{answer:'续轮结果',progress:{items:[{type:'fileChange',changes:[{path:'src/result.ts'}]}]}}};
  await f.e.tick();await f.e.tick();
  assert.equal(sets,1);assert.equal(f.starts.length,2);
  assert.equal(JSON.parse(f.starts[1].prompt.split('\n')[1]).answer,'续轮结果');
  assert.deepEqual(f.record(id).changedFiles,['src/result.ts']);
});

test('Goal terminal statuses and an unsupported Goal both allow the normal return',async t=>{
  for(const terminal of ['blocked','budgetLimited','usage_limited','failed','cancelled',null]){
    const f=await fixture(t,{setGoal:async()=>{if(!terminal)throw Error('unsupported')},
      getGoal:async()=>({status:terminal})});await f.auto();
    const {id}=await f.e.dispatch({...request,useGoal:true});await f.e.tick();
    f.jobs.get(f.record(id).targetJobId).status='done';
    await f.e.tick();assert.equal(f.record(id).status,'returning',String(terminal));
    assert.equal(f.record(id).goalStatus,terminal==='budgetLimited'?'budget_limited':terminal)
  }
});

test('Codex delegation applies the selected permission to outbound and return turns',async t=>{
  const f=await fixture(t);await f.auto();
  for(const codexPermission of ['auto-review','host-default','ask']){
    const approvalPolicy=codexPermission==='ask'?undefined:'never';
    await f.e.policy({codexPermission});
    assert.equal(f.events.at(-1).type,'policy.updated');
    assert.equal(f.events.at(-1).data.codexPermission,codexPermission);
    const {id}=await f.e.dispatch({...request,autoReturn:false});await f.e.tick();
    const target=f.starts.at(-1);
    assert.equal(target.sandbox,codexPermission);
    assert.equal(target.approvalPolicy,approvalPolicy);
    const job=f.jobs.get(target.id);
    job.status='done';await f.e.tick();
    const back=await f.e.dispatch({from:f.record(id).to,to:{agent:'antigravity',sessionId:from.sessionId},
      objective:'复核',prompt:'检查结果',autoReturn:true});
    await f.e.tick();
    const agy=f.starts.at(-1);
    assert.equal(agy.agent,'antigravity');
    assert.equal(agy.sandbox,undefined);
    f.jobs.get(agy.id).status='done';await f.e.tick();await f.e.tick();
    const returned=f.starts.at(-1);
    assert.equal(returned.sessionId,job.session);
    assert.equal(returned.sandbox,codexPermission);
    assert.equal(returned.approvalPolicy,approvalPolicy);
    f.jobs.get(f.record(back.id).returnJobId).status='done';await f.e.tick();
  }
  await assert.rejects(f.e.policy({codexPermission:'invalid'}),{httpStatus:400});
  assert.equal(f.e.list().policy.codexPermission,'ask');
});

test('normalized workspace binding is reused across restart and replaced after archival',async t=>{
  const f=await fixture(t);await f.auto();
  const submit=async cwd=>{
    const {id}=await f.e.dispatch({...request,from:{...from,cwd},autoReturn:false});
    await f.e.tick();const job=f.jobs.get(f.record(id).targetJobId);
    job.status='done';await f.e.tick();return job.session;
  };
  const first=await submit(cwd);await f.restart();
  assert.equal(await submit('c:/repo/./'),first);
  assert.equal(f.e.list().bindings.length,1);
  f.archive();assert.notEqual(await submit(cwd),first);
});

test('Codex delegates use owned sessions scoped to the source and only open ordinary sessions explicitly',async t=>{
  const f=await fixture(t);await f.auto();
  const ordinary=randomUUID();f.existingCodex(ordinary);
  async function finish(body){
    const {id}=await f.e.dispatch({...request,autoReturn:false,useGoal:false,...body});
    await f.e.tick();
    const job=f.jobs.get(f.record(id).targetJobId);
    job.status='done';await f.e.tick();
    return job.session
  }
  assert.equal(await finish({to:{agent:'codex',sessionId:ordinary}}),ordinary);
  assert.equal(f.e.list().bindings.length,0);
  const first=await finish({});
  assert.notEqual(first,ordinary);
  const other=await finish({from:{...from,sessionId:'different-source'}});
  assert.notEqual(other,first);assert.notEqual(other,ordinary);
  await f.restart();
  assert.equal(await finish({}),first);
  assert.equal(await finish({from:{...from,sessionId:'different-source'}}),other);
});

test('explicit selection creates independent Codex workers and continues only the requested worker',async t=>{
  const f=await fixture(t,{}, {workerSelection:'explicit'});await f.auto();
  const submit=(body={})=>f.e.dispatch({...request,autoReturn:false,...body});
  async function finish(dispatch) {
    await f.e.tick();
    const job=f.jobs.get(f.record(dispatch.id).targetJobId);
    job.status='done';await f.e.tick();return job.session;
  }
  const first=await submit();
  const firstSession=await finish(first);
  const second=await submit();
  assert.equal(first.workerId,first.id);
  assert.equal(first.useGoal,false);
  assert.equal(first.onBusy,'queue');
  assert.notEqual(second.workerId,first.workerId);
  assert.notEqual(await finish(second),firstSession);
  await f.restart();
  const next=await submit({workerId:first.workerId,operationId:'follow-up'});
  assert.equal(next.workerId,first.workerId);
  assert.equal(await finish(next),firstSession);
  assert.equal((await submit({workerId:first.workerId,operationId:'follow-up'})).id,next.id);
  const third=await submit({resumeDispatchId:next.id,useGoal:true});
  assert.equal(third.workerId,first.workerId);
  assert.equal(third.useGoal,true);
  assert.equal(await finish(third),firstSession);
  await assert.rejects(submit({from:{...from,sessionId:'different-source'},workerId:first.workerId}),{httpStatus:404});
  await assert.rejects(submit({workerId:first.workerId,resumeDispatchId:next.id}),{httpStatus:400});
});

test('a local AGY coordinator can use a Codex worker without an ACP client for its chat',async t=>{
  const f=await fixture(t,{}, {workerSelection:'explicit'});await f.auto();
  const local={...request,from:{...from,sessionId:'local-chat'}};
  const dispatch=await f.e.dispatchLocal(local);
  assert.equal(dispatch.autoReturn,false);
  await f.e.tick();
  const job=f.jobs.get(f.record(dispatch.id).targetJobId);
  assert.ok(job);
  job.status='done';await f.e.tick();
  assert.equal(f.record(dispatch.id).status,'done');
  const remote=await f.e.dispatch(local);
  await f.e.tick();
  assert.equal(f.record(remote.id).status,'failed');
  assert.match(f.record(remote.id).summary,/发起会话/);
});

test('Receiver retains old dispatch ownership and pins new dispatches to the Host ledger',async t=>{
  const f=await fixture(t);await f.auto();
  const old=await f.e.dispatch(request);
  const stateDir=new URL('./',pathToFileURL(join(f.stateDir,'stub')));
  let remote={orchestratorCall:async()=>{throw Object.assign(Error('old host'),{code:'METHOD_NOT_FOUND'})}};
  let route=await createReceiverOrchestrationRoute(f.e,async()=>remote,stateDir);
  assert.equal((await route.snapshot()).records[0].id,old.id);
  const pending=await route.request('dispatch',{...request,operationId:'before-upgrade'});
  const hostCalls=[];
  const hostRecord={id:randomUUID(),coordinator:'host',createdAt:Date.now()};
  remote={orchestratorCall:async(action,body)=>{
    hostCalls.push([action,body]);
    if(action==='list')return {...f.e.list({id:'none'}),records:[hostRecord]};
    if(action==='dispatch')return hostRecord;
    throw Error('unexpected Host dispatch mutation');
  }};
  assert.equal((await route.request('dispatch',request)).id,hostRecord.id);
  assert.equal((await route.snapshot()).records.length,3);
  assert.equal((await route.request('dispatch',{...request,operationId:'before-upgrade'})).id,pending.id);
  assert.equal((await route.request('interrupt',{id:pending.id})).status,'stopped');
  assert.deepEqual(hostCalls.map(([action])=>action),['list','dispatch','list']);
  remote={orchestratorCall:async()=>{throw Object.assign(Error('lost acknowledgment'),{code:'TRANSPORT_CLOSED'})}};
  await assert.rejects(route.request('dispatch',request),{code:'TRANSPORT_CLOSED'});
  assert.equal(f.e.list().records.length,2);
  route=await createReceiverOrchestrationRoute(f.e,async()=>({}),stateDir);
  await assert.rejects(route.request('dispatch',request),{httpStatus:503});
  assert.equal(f.e.list().records.length,2);
});

test('confirm, reject and stale approvals never launch extra turns',async t=>{
  const f=await fixture(t);
  const a=await f.e.dispatch(request),b=await f.e.dispatch(request);
  await f.e.tick();assert.equal(f.starts.length,0);
  await f.e.approve({id:b.id,decision:'reject'});await f.e.approve({id:a.id,decision:'approve'});
  await assert.rejects(f.e.approve({id:a.id,decision:'approve'}),{httpStatus:409});
  await f.e.tick();assert.equal(f.starts.length,1);assert.equal(f.record(b.id).status,'rejected');
});

test('both ordinary and managed model completions are intercepted once and inherit the hop budget',async t=>{
  const f=await fixture(t);await f.e.policy({mode:'auto',maxDepth:2,maxHops:2});
  const root={id:randomUUID(),cwd,status:'done',session:'source',text:block('codex')};
  await f.e.observe('antigravity',root);await f.e.observe('antigravity',root);
  assert.equal(f.e.list().records.length,1);
  await f.e.tick();const first=f.e.list().records[0],job=f.jobs.get(first.targetJobId);
  Object.assign(job,{status:'done',text:block('antigravity')});
  await f.e.observe('codex',job);await f.e.tick();
  const child=f.e.list().records[1];assert.equal(child.hop,2);assert.equal(child.chainId,first.id);
  await assert.rejects(f.e.dispatch({...request,parentDispatchId:child.id,from:child.from,to:{agent:'antigravity'}}),{httpStatus:409});
  await f.e.tick();f.jobs.get(f.record(first.id).returnJobId).status='done';await f.e.tick();await f.e.tick();
  const childJob=f.jobs.get(f.record(child.id).targetJobId);
  Object.assign(childJob,{status:'done',text:block('codex')});await f.e.tick();
  assert.equal(f.e.list().records.length,2);assert.match(f.record(child.id).dispatchNotice,/跳数/);
});

test('same workspace queues until the first writer finishes, including busy Codex sessions',async t=>{
  const f=await fixture(t);await f.auto();f.busy(true);
  const [a,b]=await Promise.all([1,2].map(()=>f.e.dispatch({...request,autoReturn:false})));
  await f.e.tick();assert.equal(f.starts.length,0);f.busy(false);await f.e.tick();
  assert.equal(f.starts.length,1);assert.equal(f.record(b.id).status,'queued');
  f.jobs.get(f.record(a.id).targetJobId).status='done';await f.e.tick();assert.equal(f.starts.length,2);
});

test('runtime approval is forwarded with job and token, including restart while running',async t=>{
  const f=await fixture(t);await f.auto();const {id}=await f.e.dispatch(request);await f.e.tick();
  const job=f.jobs.get(f.record(id).targetJobId);
  job.approval={token:'review',title:'允许修改文件？',detail:'a.ts'};await f.restart();await f.e.tick();
  assert.equal(f.starts.length,1);assert.equal(f.record(id).status,'waiting_approval');
  await assert.rejects(f.e.approve({id,token:'stale',decision:'approve'}),{httpStatus:409});
  await f.e.approve({id,token:'review',decision:'approve'});
  assert.deepEqual(f.answers,[{id:job.id,token:'review',decision:'allow-once'}]);
});

test('chain cancellation survives restart, interrupts target and fences model output and returns',async t=>{
  const f=await fixture(t);await f.auto();const {id}=await f.e.dispatch(request);await f.e.tick();
  const job=f.jobs.get(f.record(id).targetJobId);job.text=block('antigravity');
  await f.e.cancel({id});await f.restart();await f.e.tick();await f.e.tick();
  assert.equal(f.record(id).status,'stopped');assert.equal(job.status,'interrupted');
  assert.equal(f.starts.length,1);assert.equal(f.e.list().records.length,1);
  await assert.rejects(f.e.dispatch({...request,parentDispatchId:id}),{httpStatus:409});
});

test('failure or manual interruption never delivers a receipt',async t=>{
  for(const [status,expected] of [['error','failed'],['interrupted','stopped']]){
    const f=await fixture(t);await f.auto();const {id}=await f.e.dispatch(request);await f.e.tick();
    Object.assign(f.jobs.get(f.record(id).targetJobId),{status,text:block('antigravity')});await f.e.tick();
    assert.equal(f.record(id).status,expected);assert.equal(f.starts.length,1);
  }
});


test('a persisted ACP queue reattaches after restart and respects the predecessor outcome',async t=>{
  for(const outcome of ['done','stopped']){
    const dir=await mkdtemp(join(tmpdir(),'orchestrator-queue-'));
    t.after(()=>rm(dir,{force:true,recursive:true}));
    const folder=join(dir,'antigravity');await mkdir(folder);
    const predecessor=randomUUID(),id=randomUUID(),session='worker',sent=[];
    await writeFile(join(folder,predecessor+'.json'),JSON.stringify({id:predecessor,session,status:outcome}));
    await writeFile(join(folder,id+'.json'),JSON.stringify({id,cwd,session,text:'',prompt:'check',
      orchestrated:true,status:'queued',afterJobId:predecessor}));
    let stream;
    const acp={call:async()=>({}),loadSessionDetails:async()=>({running:false,events:[]}),
      sessionModes:async()=>({currentModeId:'ask',availableModes:[{id:'ask'}]}),
      openStream:async(_,fn)=>{stream=fn;return {close:async()=>{}}},
      prompt:async(_,text)=>{sent.push(text);stream({frame:{method:'session/update',params:{update:{sessionUpdate:'prompt_completed'}}}})}
    };
    const agy=createAntigravity(async()=>({antigravity:acp}),pathToFileURL(dir+sep));
    let job;
    for(let retry=0;retry<100;retry++){
      job=await agy('status',{id});if(['done','paused'].includes(job.status))break;
      await new Promise(resolve=>setTimeout(resolve,10))
    }
    assert.equal(job.status,outcome==='done'?'done':'paused');assert.deepEqual(sent,outcome==='done'?['check']:[])
  }
});

test('rejects invalid policies, cross-project routing and prompts exceeding the byte limit',async t=>{
  const {e}=await fixture(t);
  await assert.rejects(e.policy({maxHops:0}),{httpStatus:400});
  await assert.rejects(e.dispatch({...request,to:{agent:'codex',cwd:'/unrelated'}}),{httpStatus:400});
  await assert.rejects(e.dispatch({...request,prompt:'文'.repeat(5334)}),{httpStatus:400});
  assert.equal(e.list().records.length,0);
});

test('local questions and terminal results reach the original AGY after the dispatch call ends',async t=>{
  const messages=[];
  const f=await fixture(t,{}, {workerSelection:'explicit',notifyAgy:async(target,text)=>{
    messages.push({target,...JSON.parse(text)});
  }});
  const {id}=await f.e.dispatchLocal(request);
  await f.e.tick();
  const job=f.jobs.get(f.record(id).targetJobId);
  Object.assign(job,{status:'done',answer:'[AGY_QUESTION]\nWhich target?'});
  await f.e.tick();await f.restart();await f.e.tick();
  assert.equal(messages[0].type,'question');
  assert.equal(messages[0].target.sessionId,from.sessionId);
  await assert.rejects(f.e.messageWorker(id,'wrong',{...from,sessionId:'other'}));
  await f.e.messageWorker(id,'Build x64',from);
  await f.e.tick();
  assert.equal(f.starts.at(-1).sessionId,job.session);
  assert.match(f.starts.at(-1).prompt,/Build x64/);
  Object.assign(f.jobs.get(f.record(id).targetJobId),{status:'failed',error:'build failed'});
  await f.e.tick();await f.restart();await f.e.tick();await f.e.tick();
  assert.deepEqual(messages.map(m=>m.type),['question','failed']);
  assert.equal(messages[1].text,'build failed');
  assert.equal(f.record(id).status,'failed');
});

test('a successful local dispatch retains its result while AGY is offline',async t=>{
  let online=false;
  const deliveries=[];
  const f=await fixture(t,{}, {workerSelection:'explicit',notifyAgy:async(target,text)=>{
    if(!online)throw Error('offline');
    deliveries.push({target,...JSON.parse(text)});
  }});
  const {id}=await f.e.dispatchLocal(request);
  await f.e.tick();
  Object.assign(f.jobs.get(f.record(id).targetJobId),{status:'done',answer:'success'});
  await f.e.tick();await f.e.tick();
  const original=f.record(id);
  assert.equal(original.status,'done');
  assert.equal(original.delivery.error,'offline');
  online=true;
  t.mock.timers.enable({apis:['Date'],now:original.delivery.retryAt+1});
  await f.restart();await f.e.tick();await f.e.tick();
  assert.equal(deliveries.length,1);
  assert.equal(deliveries[0].messageId,original.delivery.id);
  assert.equal(deliveries[0].target.sessionId,from.sessionId);
  assert.equal(JSON.parse(deliveries[0].text).answer,'success');
});
