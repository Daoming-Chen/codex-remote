import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHostCodexBridge} from '../apps/host-daemon/src/orchestrator-codex.ts'

const error=(code)=>Object.assign(Error(code),{code})

async function fixture(t,{loseAcknowledgment=false}={}) {
  const state=await mkdtemp(join(tmpdir(),'cr-host-worker-test-'))
  t.after(()=>rm(state,{recursive:true,force:true}))
  const thread={id:randomUUID(),cwd:state,turns:[]}
  const calls=[]
  let started=false
  let registered=false
  let events
  const runtime={
    async codexCall({method,params}){
      calls.push({method,params})
      switch(method){
        case 'project/create': registered=true;return {}
        case 'thread/start':
          if(!registered)throw error('CODEX_PATH_NOT_ALLOWED')
          return {thread}
        case 'thread/resume':return {thread}
        case 'thread/read':return {thread:structuredClone(thread)}
        case 'turn/start':{
          assert.deepEqual(params.input,[{type:'text',text:'perform task'}])
          started=true
          const turn={id:randomUUID(),status:'inProgress',items:[{type:'userMessage',content:params.input}]}
          thread.turns.push(turn)
          if(loseAcknowledgment)throw error('CODEX_TIMEOUT')
          return {turn}
        }
        case 'turn/steer':return {turnId:params.expectedTurnId}
        case 'turn/interrupt':thread.turns.at(-1).status='interrupted';return {}
        default:throw Error('Unexpected RPC '+method)
      }
    },
    async codexOpenStream({streamId},publish){
      events=(method,params)=>publish('codex.app.frame',{streamId,method,params})
    },
    async codexCloseStream(){},
    async codexRespond(params){calls.push({method:'approval',params})},
  }
  const bridge=await createHostCodexBridge(runtime,state)
  const submission={id:randomUUID(),cwd:state,prompt:'perform task',queue:true,allowProjectRegistration:true}
  return {state,thread,calls,bridge,submission,runtime,hasStarted:()=>started,emit:(...args)=>events(...args)}
}

test('Host opens a local project, starts, steers, resolves approvals, and stops the same native turn',async t=>{
  const f=await fixture(t)
  await f.bridge.startTurn(f.submission)
  assert.equal(f.hasStarted(),true)
  const turn=f.thread.turns[0]
  const running=await f.bridge.getTurnStatus(f.submission.id)
  assert.equal(running.thread,f.thread.id)
  assert.equal(running.turn,turn.id)
  assert.equal(running.status,'running')
  await f.emit('item/commandExecution/requestApproval',{requestHandle:'approval-request',command:'git status'})
  assert.ok((await f.bridge.getTurnStatus(f.submission.id)).inputRequests['approval-request'])
  await f.bridge.answerApproval(f.submission.id,'approval-request','allow-once')
  assert.equal(f.calls.at(-1).params.decision,'accept')
  await f.bridge.steerTurn?.(f.submission.id,'use the existing file')
  assert.equal(f.calls.at(-1).params.expectedTurnId,turn.id)
  await f.bridge.cancelTurn(f.submission.id)
  assert.equal(f.calls.at(-1).params.turnId,turn.id)
  assert.equal((await f.bridge.getTurnStatus(f.submission.id)).status,'interrupted')
  await f.bridge.close()
})

test('Host recovers a lost submit response after restart without replaying turn/start',async t=>{
  const f=await fixture(t,{loseAcknowledgment:true})
  await f.bridge.startTurn(f.submission)
  await f.bridge.close()
  const turn=f.thread.turns[0]
  turn.status='completed'
  turn.items.push({type:'agentMessage',text:'final answer'},{type:'commandExecution',exitCode:0,command:'git status'})
  const restarted=await createHostCodexBridge(f.runtime,f.state)
  await restarted.startTurn(f.submission)
  const result=await restarted.getTurnStatus(f.submission.id)
  assert.equal(result.turn,turn.id)
  assert.equal(result.status,'done')
  assert.equal(result.answer,'final answer')
  assert.equal(result.progress.items[0].exitCode,0)
  assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1)
  await restarted.close()
})
