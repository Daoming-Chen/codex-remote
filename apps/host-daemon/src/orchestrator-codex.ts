import {createHash, randomUUID} from 'node:crypto'
import {mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises'
import {basename, join} from 'node:path'
import {workspaceKey, type CodexBridge} from '../../../packages/orchestrator/src/coordinator.ts'
import {validSessionId, type RuntimeTool, type RuntimeTurn, type SessionRef} from '../../../packages/protocol/orchestration.ts'

interface NativeCodex {
  codexCall(input: unknown): Promise<unknown>
  codexRespond(input: unknown): Promise<unknown>
  codexOpenStream(input: unknown, publish: (event: string, data: unknown) => Promise<void>): Promise<unknown>
  codexCloseStream(input: unknown): Promise<unknown>
}

type NativeItem = RuntimeTool & {id?: string; text?: string; content?: {type: string; text?: string}[]}
type NativeTurn = {id: string; status: string; items?: NativeItem[]; error?: {message?: string}}
type NativeThread = {id: string; cwd: string; name?: string; preview?: string; turns?: NativeTurn[]}
type Snapshot = Awaited<ReturnType<CodexBridge['getTurnStatus']>>
type Journal = {thread: string; cwd: string; fresh?: true; before?: string[]; inputDigest?: string; pendingSince?: number; turn?: string; result?: Snapshot}
type Stream = {current?: NativeTurn; items: Map<string,NativeItem>; approvals: NonNullable<Snapshot['inputRequests']>}

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function transient(error: unknown) {
  return /UNAVAILABLE|REMOVED|CLOSED|DISCONNECT|TIMEOUT|RATE_LIMIT|THREAD_BUSY|TURN_OWNED/i.test(errorCode(error)??'')
}

function notMaterialized(error: unknown) {
  return /NOT_FOUND|NOT_MATERIALIZED/.test(errorCode(error)??'')||
    error instanceof Error&&/not persisted yet|not materialized yet|before first user message/i.test(error.message)
}

const digest=(input: string)=>createHash('sha256').update(input).digest('hex')

function matchesInput(turn: NativeTurn,value: string|undefined) {
  const input=turn.items?.find(item=>item.type==='userMessage')?.content
  return !!value&&input?.length===1&&input[0]?.type==='text'&&typeof input[0].text==='string'&&digest(input[0].text)===value
}

function snapshot(id: string, row: Journal, turn: NativeTurn, stream?: Stream): Snapshot {
  const items=[...(turn.items??[]),...(stream?.current?.id===turn.id?stream.items.values():[])]
  const unique=[...new Map(items.map((item,index)=>[item.id??index,item])).values()]
  const answer=unique.filter(item=>item.type==='agentMessage').at(-1)?.text
  const status=turn.status==='completed'?'done':turn.status==='interrupted'?'interrupted':turn.status==='failed'?'error':'running'
  return {id,cwd:row.cwd,thread:row.thread,turn:turn.id,status,answer,error:turn.error?.message,
    progress:{items:unique.flatMap(item=>['commandExecution','fileChange','webSearch','mcpToolCall','dynamicToolCall'].includes(item.type)
      ? [{type:item.type,status:item.status,title:item.title,command:item.command,exitCode:item.exitCode,changes:item.changes}]
      : [])},...(stream&&status==='running'?{inputRequests:stream.approvals}:{})}
}

export async function createHostCodexBridge(runtime: NativeCodex, stateDir: string): Promise<CodexBridge & {close(): Promise<void>}> {
  const folder=join(stateDir,'orchestrator','codex')
  await mkdir(folder,{recursive:true})
  const streams=new Map<string,Stream>()
  const call=<T>(method: string,params: object)=>runtime.codexCall({method,params}) as Promise<T>
  const readThread=(threadId: string)=>call<{thread:NativeThread}>('thread/read',{threadId,includeTurns:true}).then(result=>result.thread)
  const statePath=(id: string)=>{
    if(!validSessionId('codex',id))throw Error('无效调度任务 ID')
    return join(folder,id+'.json')
  }
  async function load(id: string): Promise<Journal> {
    return JSON.parse(await readFile(statePath(id),'utf8'))
  }
  async function save(id: string,row: Journal) {
    const temporary=join(folder,randomUUID()+'.tmp')
    try {
      await writeFile(temporary,JSON.stringify(row),{mode:0o600})
      await rename(temporary,statePath(id))
    } finally {
      await unlink(temporary).catch(()=>{})
    }
  }
  async function publish(event: string, data: unknown) {
    const frame=data as {streamId: string;method: string;params?: Record<string,unknown>}
    const stream=streams.get(frame.streamId)
    if(!stream)return
    if(event==='codex.app.stream.closed'){streams.delete(frame.streamId);return}
    const p=frame.params??{}
    if(frame.method==='turn/started'||frame.method==='turn/completed') {
      const turn=p.turn as NativeTurn|undefined
      if(turn&&stream.current?.id!==turn.id){stream.items.clear();stream.approvals={}}
      if(turn)stream.current=turn
      return
    }
    if(frame.method==='item/started'||frame.method==='item/completed') {
      const item=p.item as NativeItem|undefined
      if(item?.id)stream.items.set(item.id,item)
      return
    }
    if(typeof p.requestHandle!=='string')return
    if(frame.method==='serverRequest/resolved')delete stream.approvals[p.requestHandle]
    if(frame.method==='item/commandExecution/requestApproval'||frame.method==='item/fileChange/requestApproval') {
      const command=frame.method==='item/commandExecution/requestApproval'
      stream.approvals[p.requestHandle]=[{question:command?'允许执行命令？':'允许修改文件？',
        ...(command?{commandReview:{command:p.command,cwd:p.cwd,reason:p.reason}}:{fileReview:{grantRoot:p.grantRoot,reason:p.reason}}),
        options:[{label:'仅允许本次'},{label:'拒绝'}]}]
    }
  }
  async function subscribe(id: string,thread: string) {
    if(streams.has(id))return
    streams.set(id,{items:new Map(),approvals:{}})
    try {await runtime.codexOpenStream({streamId:id,threadId:thread},publish)}
    catch(error){streams.delete(id);throw error}
  }
  async function closeStream(id: string) {
    if(streams.delete(id))await runtime.codexCloseStream({streamId:id}).catch(()=>{})
  }
  async function complete(id: string,row: Journal,value: Snapshot) {
    row.result=value
    await save(id,row)
    await closeStream(id)
    return value
  }
  const text=(prompt: string)=>[{type:'text',text:prompt}]
  function getJob(id: string,row: Journal): RuntimeTurn {
    return {id,cwd:row.cwd,thread:row.thread,turn:row.turn,status:'running'}
  }
  return {
    async sessions({cwd}) {
      const sessions: SessionRef[]=[]
      const seen=new Set<string>()
      let cursor: string|undefined
      do {
        const result: {data:NativeThread[];nextCursor?:string}=await call('thread/list',{cwd,cursor,limit:100,archived:false})
        for(const thread of result.data)if(workspaceKey(thread.cwd)===workspaceKey(cwd)){
          sessions.push({agent:'codex',cwd:thread.cwd,sessionId:thread.id,title:thread.name||thread.preview})
        }
        cursor=result.nextCursor||undefined
        if(!cursor||seen.has(cursor))break
        seen.add(cursor)
      } while(cursor)
      return sessions
    },
    async startTurn({id,cwd,sessionId,prompt,model,effort,serviceTier,sandbox,allowProjectRegistration}) {
      const existing=await load(id).catch(error=>{if(errorCode(error)!=='ENOENT')throw error;return null})
      if(existing?.pendingSince||existing?.turn)return
      const permissionPreset=sandbox==='host-default'||!sandbox?undefined:sandbox==='danger-full-access'?sandbox:'workspace-write'
      let row=existing
      if(!row) {
        const start=()=>call<{thread:NativeThread}>('thread/start',{cwd,model,permissionPreset,...(!permissionPreset?{useHostPermissions:true}:{})})
        const opened=sessionId?await call<{thread:NativeThread}>('thread/resume',{threadId:sessionId,model}):
          await start().catch(async error=>{
            if(!allowProjectRegistration||errorCode(error)!=='CODEX_PATH_NOT_ALLOWED')throw error
            await call('project/create',{name:basename(cwd)||cwd,roots:[{path:cwd}],idempotencyKey:id})
            return start()
          })
        if(workspaceKey(opened.thread.cwd)!==workspaceKey(cwd))throw Error('目标 Codex 会话的项目已更改')
        row={thread:opened.thread.id,cwd,...(!sessionId?{fresh:true}:{})}
        await save(id,row)
      }
      const turns=row.fresh?[]:(await readThread(row.thread)).turns??[]
      if(turns.some(turn=>turn.status==='inProgress')){
        throw Object.assign(Error('Codex 会话已有任务运行'),{code:'SESSION_BUSY'})
      }
      await subscribe(id,row.thread)
      row.before=turns.map(turn=>turn.id)
      row.inputDigest=digest(prompt)
      row.pendingSince=Date.now()
      await save(id,row)
      try {
        const result=await call<{turn:NativeTurn}>('turn/start',{threadId:row.thread,input:text(prompt),
          model,effort,serviceTierForTurn:serviceTier,permissionPreset,
          ...(sandbox==='auto-review'?{approvalsReviewer:'auto_review'}:{})})
        if(!result.turn?.id)throw Object.assign(Error('Codex 尚未确认轮次'),{code:'CODEX_TIMEOUT'})
        row.turn=result.turn.id
        await save(id,row)
      } catch(error) {
        if(errorCode(error)==='CODEX_THREAD_BUSY'||errorCode(error)==='CODEX_TURN_OWNED'){
          delete row.pendingSince
          await save(id,row)
          throw Object.assign(Error('Codex 会话已有任务运行'),{code:'SESSION_BUSY'})
        }
        if(transient(error))return
        await complete(id,row,{...getJob(id,row),status:'error',error:error instanceof Error?error.message:String(error)})
      }
    },
    async getTurnStatus(id) {
      const row=await load(id)
      if(row.result)return row.result
      if(!row.pendingSince)throw Object.assign(Error('任务等待提交'),{code:'ENOENT'})
      const observed=streams.get(id)
      const current=observed?.current
      if(row.turn&&current?.id===row.turn&&current.status!=='inProgress')return complete(id,row,snapshot(id,row,current,observed))
      let turns: NativeTurn[]
      try {turns=(await readThread(row.thread)).turns??[]}
      catch(error){
        if(transient(error))throw error
        if(!notMaterialized(error))throw error
        turns=[]
      }
      const candidates=turns.filter(turn=>!(row.before??[]).includes(turn.id)&&matchesInput(turn,row.inputDigest))
      const turn=row.turn?turns.find(turn=>turn.id===row.turn)??(current?.id===row.turn?current:undefined):
        candidates.length===1?candidates[0]:undefined
      if(!turn) {
        if(Date.now()-row.pendingSince<30000)return getJob(id,row)
        return complete(id,row,{...getJob(id,row),status:'error',error:'无法确认 Codex 是否收到派单，请检查原会话'})
      }
      if(!row.turn){row.turn=turn.id;await save(id,row)}
      const value=snapshot(id,row,turn,observed)
      if(value.status!=='running')return complete(id,row,value)
      if(!observed)await subscribe(id,row.thread)
      return value
    },
    async steerTurn(id,prompt) {
      const row=await load(id)
      if(!row.turn||row.result)throw Error('Codex 当前没有可插话的轮次')
      return call('turn/steer',{threadId:row.thread,expectedTurnId:row.turn,input:text(prompt)})
    },
    async cancelTurn(id) {
      const row=await load(id)
      if(row.result)return
      if(!row.turn)throw Object.assign(Error('等待 Codex 确认轮次'),{code:'CODEX_TIMEOUT'})
      return call('turn/interrupt',{threadId:row.thread,turnId:row.turn})
    },
    async answerApproval(id,requestHandle,decision) {
      await load(id)
      const stream=streams.get(id)
      if(!stream?.approvals[requestHandle])throw Error('Codex 审批已过期')
      await runtime.codexRespond({requestHandle,decision:decision==='allow-once'?'accept':'decline'})
      delete stream.approvals[requestHandle]
    },
    async setGoal(threadId,objective,tokenBudget) {
      return call('thread/goal/set',{threadId,objective,tokenBudget:tokenBudget??null,origin:'user'})
    },
    async pauseGoal(threadId) {
      return call('thread/goal/set',{threadId,status:'paused',origin:'user'})
    },
    async getGoal(threadId,seedTurn) {
      const {goal}=await call<{goal?:{status:unknown}}>('thread/goal/get',{threadId})
      const status=goal?.status
      if(!status||status==='active'||status==='paused')return {status}
      const thread=await readThread(threadId)
      const turns=thread.turns??[]
      const start=turns.findIndex(turn=>turn.id===seedTurn)
      const items=turns.slice(start<0?Math.max(0,turns.length-1):start).flatMap(turn=>turn.items??[])
      const answer=items.filter(item=>item.type==='agentMessage').at(-1)?.text
      return {status,running:turns.at(-1)?.status==='inProgress',outcome:{answer,progress:{items}}}
    },
    async close() {await Promise.all([...streams.keys()].map(closeStream))},
  }
}
