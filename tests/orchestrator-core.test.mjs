import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {
  normalizeWritePaths,
  hasWritePathOverlap,
  checkConcurrencyLimits,
  SessionMailbox,
  handleMcpJsonRpc,
  routeHostRpc,
} from '../packages/orchestrator/src/index.ts';
import {createOrchestrator} from '../apps/receiver/src/orchestrator.mts';
import {forwardAgyMcp} from '../packages/orchestrator/src/agy-mcp.ts';
import {recoverAgyCaller} from '../packages/orchestrator/src/mcp-server.ts';

const cwd='C:\\Repo',from={agent:'antigravity',cwd,sessionId:'coord-session'};

test('local AGY tools derive their caller and workspace from MCP metadata and roots',async()=>{
  const project=join(tmpdir(),'project one');
  const other=join(tmpdir(),'project two');
  const frame={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'list_workers',arguments:{},
    _meta:{'antigravity.google/conversation_id':'actual-chat',from:{agent:'antigravity',sessionId:'other-chat'}}}};
  const client=(...paths)=>async method=>{
    assert.equal(method,'roots/list');
    return {roots:paths.map(path=>({uri:pathToFileURL(path).href}))};
  };
  const invoke=async(message,source)=>{
    assert.equal(message.params._meta,undefined);
    return source;
  };
  assert.deepEqual(await forwardAgyMcp(frame,client(project),invoke),{agent:'antigravity',sessionId:'actual-chat',cwd:project});
  assert.equal((await forwardAgyMcp(frame,client(project,other),invoke)).result.isError,true);
  frame.params.arguments={cwd:other};
  assert.equal((await forwardAgyMcp(frame,client(project,other),invoke)).cwd,other);
  assert.equal((await forwardAgyMcp(frame,client(project),invoke)).result.isError,true);
  const id=randomUUID();
  const missing={...frame,params:{name:'dispatch_worker',arguments:{workerId:id}}};
  const host={list:filter=>({records:filter.id===id&&filter.cwd===project?[{coordinator:'host',from:{...from,cwd:project},to:{agent:'codex'}}]:[]})};
  const recover=async(message,source,recoveryCwd)=>source??recoverAgyCaller(host,message,recoveryCwd);
  assert.deepEqual(await forwardAgyMcp(missing,client(project),recover),{...from,cwd:project});
  assert.equal(await forwardAgyMcp(missing,client(other),recover),undefined);
});

test('local AGY can supply an existing absolute cwd when its MCP client does not answer roots/list',async t=>{
  const project=await mkdtemp(join(tmpdir(),'orchestrator-roots-'));
  t.after(()=>rm(project,{recursive:true,force:true}));
  const rootsUnavailable=async()=>{throw Error('MCP client did not answer roots/list')};
  const frame={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'list_workers',
    _meta:{'antigravity.google/conversation_id':'actual-chat'},arguments:{}}};
  const invoke=async(_message,source)=>source;
  const missing=await forwardAgyMcp(frame,rootsUnavailable,invoke);
  assert.match(missing.result.content[0].text,/cwd/);
  frame.params.arguments={cwd:join(project,'absent')};
  assert.equal((await forwardAgyMcp(frame,rootsUnavailable,invoke)).result.isError,true);
  frame.params.arguments={cwd:project};
  assert.equal((await forwardAgyMcp(frame,rootsUnavailable,invoke)).cwd,await realpath(project));
});

async function makeOrchestrator(t,overrides={}){
  const stateDir=await mkdtemp(join(tmpdir(),'orchestrator-core-'));
  const jobs=new Map(),starts=[],goals=[],steers=[],events=[];
  let threads=[];
  function start(data,agent){
    const sessionId=data.sessionId||randomUUID();
    if(agent==='codex'&&!threads.some(x=>x.sessionId===sessionId))threads.push({agent,cwd,sessionId});
    starts.push({...data,agent,sessionId});
    jobs.set(data.id,{id:data.id,status:'running',cwd,session:sessionId});
  }
  function status(id){
    if(!jobs.has(id))throw Object.assign(Error('missing'),{httpStatus:404});
    return jobs.get(id);
  }
  const engine=await createOrchestrator({
    interval:0,
    stateDir,
    onEvent:(type,data)=>events.push({type,data}),
    codexBridge:{
      sessions:()=>threads,
      startTurn:data=>start(data,'codex'),
      getTurnStatus:status,
      cancelTurn:id=>{status(id).status='interrupted'},
      answerApproval:()=>{},
      setGoal:overrides.setGoal??(async(session,objective,budget)=>{goals.push({session,objective,budget})}),
      steerTurn:overrides.steerTurn??(async(id,prompt)=>{steers.push({id,prompt})}),
    },
    antigravity:async(action,body)=>{
      if(action==='submit')return start({...body,sessionId:body.session},'antigravity');
      if(action==='sessions')return {items:[{conversationId:from.sessionId,cwd}]};
      if(action==='status')return status(body.id);
      if(action==='stop'){status(body.id).status='stopped';return}
      assert.fail(action);
    },
  });
  t.after(async()=>{await engine.close();await rm(stateDir,{recursive:true,force:true})});
  return {engine,jobs,starts,goals,steers,events,record:id=>engine.list().records.find(r=>r.id===id)};
}

test('normalizeWritePaths and hasWritePathOverlap enforce Codex-style disjoint write sets',()=>{
  assert.deepEqual(normalizeWritePaths(undefined),['.']);
  assert.deepEqual(normalizeWritePaths([]),[]);
  assert.deepEqual(normalizeWritePaths(['./packages\\orchestrator/','packages/orchestrator']),['packages/orchestrator']);
  assert.throws(()=>normalizeWritePaths(['../escape']),{httpStatus:400});
  assert.throws(()=>normalizeWritePaths(['a\0b']),{httpStatus:400});

  assert.equal(hasWritePathOverlap(['packages/a'],['packages/b']),false);
  assert.equal(hasWritePathOverlap(['packages/a'],['packages/ab']),false);
  assert.equal(hasWritePathOverlap(['packages/a'],['packages/a/src']),true);
  assert.equal(hasWritePathOverlap([],undefined),false);
  assert.equal(hasWritePathOverlap(undefined,[]),false);
  assert.equal(hasWritePathOverlap(undefined,['apps/workbench']),true);
});

test('checkConcurrencyLimits enforces maxThreads and maxDepth guardrails',()=>{
  const active=(id)=>({id,chainId:'root',status:'running'});
  const done=(id)=>({id,chainId:'root',status:'done'});
  checkConcurrencyLimits({records:[active('1'),done('2')],chainId:'root',parentDepth:0,policy:{maxThreads:2,maxDepth:1}});
  assert.throws(
    ()=>checkConcurrencyLimits({records:[active('1'),active('2')],chainId:'root',parentDepth:0,policy:{maxThreads:2,maxDepth:1}}),
    {code:'AGENT_LIMIT_REACHED',httpStatus:429},
  );
  assert.throws(
    ()=>checkConcurrencyLimits({records:[],chainId:'root',parentDepth:1,policy:{maxThreads:4,maxDepth:1}}),
    {code:'MAX_DEPTH_EXCEEDED',httpStatus:409},
  );
});

test('SessionMailbox supports interrupt-first, steer, queue and operationId idempotency',async()=>{
  const mb=new SessionMailbox();
  const log=[];
  const host={
    busy:()=>true,
    interrupt:async()=>{log.push('interrupt')},
    steer:async()=>{log.push('steer');return 'steered'},
    queue:async()=>{log.push('queue');return 'queued'},
    send:async()=>{log.push('send');return 'sent'},
  };
  assert.equal(await mb.deliver('s1',{operationId:'op-1',fingerprint:'fp1',onBusy:'interrupt'},host),'sent');
  assert.deepEqual(log,['interrupt','send']);
  // Same operationId + same fingerprint reuses cached result without re-running host
  assert.equal(await mb.deliver('s1',{operationId:'op-1',fingerprint:'fp1',onBusy:'interrupt'},host),'sent');
  assert.deepEqual(log,['interrupt','send']);
  // Conflicting fingerprint with same operationId fails closed
  assert.throws(()=>mb.deliver('s1',{operationId:'op-1',fingerprint:'fp2',onBusy:'interrupt'},host),{code:'OPERATION_ID_CONFLICT',httpStatus:409});

  assert.equal(await mb.deliver('s1',{fingerprint:'fp3',onBusy:'steer'},host),'steered');
  assert.equal(await mb.deliver('s1',{fingerprint:'fp4',onBusy:'queue'},host),'queued');
  assert.deepEqual(log,['interrupt','send','steer','queue']);
});

test('disjoint writePaths run Codex workers in parallel while overlapping writePaths queue with blockedByDispatchId',async t=>{
  const {engine,jobs,starts,record}=await makeOrchestrator(t);
  await engine.policy({mode:'auto',maxThreads:3,singleWriterLock:true,defaultUseGoal:false});

  const a=await engine.dispatch({from,to:{agent:'codex'},objective:'slice A',prompt:'edit A',writePaths:['packages/a'],autoReturn:false});
  const b=await engine.dispatch({from,to:{agent:'codex'},objective:'slice B',prompt:'edit B',writePaths:['packages/b'],autoReturn:false});
  const c=await engine.dispatch({from,to:{agent:'codex'},objective:'overlap A',prompt:'edit A2',writePaths:['packages/a/sub'],autoReturn:false});
  await engine.tick();
  await engine.tick();

  assert.equal(starts.length,2,'two disjoint write workers start in parallel');
  assert.equal(record(a.id).status,'running');
  assert.equal(record(b.id).status,'running');
  assert.equal(record(c.id).status,'queued');
  assert.equal(record(c.id).blockedByDispatchId,a.id);

  // Max threads = 3; 4th concurrent dispatch is rejected with AGENT_LIMIT_REACHED
  await assert.rejects(
    engine.dispatch({from,to:{agent:'codex'},objective:'overflow',prompt:'too many',writePaths:[],autoReturn:false}),
    {code:'AGENT_LIMIT_REACHED',httpStatus:429},
  );

  // Completing A unblocks C
  jobs.get(record(a.id).targetJobId).status='done';
  await engine.tick();
  await engine.tick();
  assert.equal(starts.length,3);
  assert.equal(record(c.id).status,'running');
  assert.equal(record(c.id).blockedByDispatchId,null);
});

test('Codex worker activates native Goal, tracks liveActivity/changedFiles and supports steer & interrupt',async t=>{
  const {engine,jobs,goals,steers,record}=await makeOrchestrator(t);
  await engine.policy({mode:'auto'});
  const d=await engine.dispatch({from,to:{agent:'codex'},objective:'build module',prompt:'implement and test',useGoal:true,tokenBudget:200000,operationId:'op-goal-1',autoReturn:false});
  // Idempotent repeat returns same dispatch
  const same=await engine.dispatch({from,to:{agent:'codex'},objective:'build module',prompt:'implement and test',useGoal:true,tokenBudget:200000,operationId:'op-goal-1',autoReturn:false});
  assert.equal(same.id,d.id);
  await assert.rejects(
    engine.dispatch({from,to:{agent:'codex'},objective:'different',prompt:'implement and test',useGoal:true,tokenBudget:200000,operationId:'op-goal-1',autoReturn:false}),
    {code:'OPERATION_ID_CONFLICT',httpStatus:409},
  );

  await engine.tick();
  await engine.tick();
  assert.equal(goals.length,1);
  assert.equal(goals[0].objective,'build module');
  assert.equal(goals[0].budget,200000);
  assert.equal(record(d.id).goalStatus,'active');

  const job=jobs.get(record(d.id).targetJobId);
  job.progress={items:[{type:'commandExecution',title:'npm test',changes:[{path:'packages/orchestrator/src/mailbox.ts'}]}]};
  job.goal={status:'active'};
  await engine.tick();
  assert.equal(record(d.id).liveActivity,'npm test');
  assert.deepEqual(record(d.id).changedFiles,['packages/orchestrator/src/mailbox.ts']);

  await engine.interrupt(d.id,{mode:'steer',redirectPrompt:'also cover edge cases'});
  assert.deepEqual(steers,[{id:record(d.id).targetJobId,prompt:'also cover edge cases'}]);

  await engine.interrupt(d.id,{mode:'interrupt'});
  await engine.tick();
  await engine.tick();
  assert.equal(record(d.id).status,'stopped');
});

test('MCP JSON-RPC server exposes 5 tools and wait_workers wakes immediately on dispatch events',async t=>{
  const {engine,jobs,record}=await makeOrchestrator(t);
  await engine.policy({mode:'auto'});

  const init=await handleMcpJsonRpc(engine,{jsonrpc:'2.0',id:1,method:'initialize'});
  assert.equal(init.result.serverInfo.name,'orchestrator');

  const listed=await handleMcpJsonRpc(engine,{jsonrpc:'2.0',id:2,method:'tools/list'});
  assert.deepEqual(listed.result.tools.map(tool=>tool.name),['list_workers','dispatch_worker','interrupt_worker','read_worker_status','wait_workers']);

  const dispatched=await handleMcpJsonRpc(engine,{
    jsonrpc:'2.0',id:3,method:'tools/call',
    params:{name:'dispatch_worker',arguments:{targetAgent:'codex',objective:'MCP task',prompt:'do work',writePaths:['docs/'],useGoal:true}},
  },{from});
  const payload=JSON.parse(dispatched.result.content[0].text);
  assert.ok(payload.dispatchId);
  assert.equal(payload.status,'queued');

  const workers=await handleMcpJsonRpc(engine,{jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'list_workers',arguments:{}}},{from});
  assert.equal(JSON.parse(workers.result.content[0].text).length,1);

  const readStatus=await handleMcpJsonRpc(engine,{jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'read_worker_status',arguments:{dispatchId:payload.dispatchId}}},{from});
  assert.equal(JSON.parse(readStatus.result.content[0].text).objective,'MCP task');

  // Start waiting and trigger an event to verify immediate wakeup (no 60s wait)
  const waiting=handleMcpJsonRpc(engine,{
    jsonrpc:'2.0',id:6,method:'tools/call',
    params:{name:'wait_workers',arguments:{dispatchIds:[payload.dispatchId],timeoutMs:5000}},
  },{from});
  await engine.tick();
  const woken=await waiting;
  assert.equal(JSON.parse(woken.result.content[0].text).id,payload.dispatchId);

  const interrupted=await handleMcpJsonRpc(engine,{
    jsonrpc:'2.0',id:7,method:'tools/call',
    params:{name:'interrupt_worker',arguments:{dispatchId:payload.dispatchId,mode:'interrupt'}},
  },{from});
  assert.equal(JSON.parse(interrupted.result.content[0].text).cancelRequested,true);
  jobs.get(record(payload.dispatchId).targetJobId).status='interrupted';
  await engine.tick();
  assert.equal(record(payload.dispatchId).status,'stopped');
});

test('local AGY receives an immediate receipt and late targeted waits replay completion',async()=>{
  let listener;
  const record={id:randomUUID(),from,to:{agent:'codex'},status:'queued'};
  const host={
    dispatchLocal:async()=>record,list:()=>({records:[record]}),
    subscribe:callback=>{listener=callback;return ()=>{listener=undefined}},
  };
  const call=async(name,args)=>{
    const reply=await handleMcpJsonRpc(host,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},{from,localAgy:true});
    return JSON.parse(reply.result.content[0].text);
  };
  assert.equal((await call('dispatch_worker',{background:true})).status,'queued');
  assert.equal((await call('dispatch_worker',{})).dispatchId,record.id);
  assert.equal(listener,undefined);
  Object.assign(record,{status:'done',summary:'worker answer'});
  const late=await call('wait_workers',{dispatchIds:[record.id],timeoutMs:0});
  assert.equal(late.status,'done');
  assert.equal(listener,undefined);
});

test('routeHostRpc dispatches orchestrator.* methods and rejects unknown methods',async t=>{
  const {engine}=await makeOrchestrator(t);
  const policy=await routeHostRpc(engine,'orchestrator.policy.get');
  assert.equal(policy.codexPermission,'danger-full-access');
  const updated=await routeHostRpc(engine,'orchestrator.policy.update',{mode:'auto',maxThreads:6});
  assert.equal(updated.mode,'auto');
  assert.equal(updated.maxThreads,6);
  const state=await routeHostRpc(engine,'orchestrator.state.get',{cwd});
  assert.deepEqual(state.records,[]);
  assert.throws(()=>routeHostRpc(engine,'orchestrator.unknown'),{code:-32601});
});
