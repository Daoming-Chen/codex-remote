import {execFile} from 'node:child_process'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {readFile,readdir,stat} from 'node:fs/promises'
import {promisify} from 'node:util'
import type {SessionRef} from '../../../packages/protocol/orchestration.ts'

const run=promisify(execFile)

// Desktop conversations belong to the desktop language server, which can use a
// different conversation store from the standalone ACP process.
export async function notifyDesktopAgy(target:SessionRef,message:string) {
  const base=join(homedir(),'.gemini')
  const cliConversation=join(base,'antigravity-cli','conversations',target.sessionId+'.db')
  const cli=await stat(cliConversation).then(file=>file.isFile(),()=>false)
  const profile=join(base,cli?'antigravity-cli':'antigravity')
  const daemon=join(profile,'daemon')
  const windows=process.platform==='win32'
  const executable=windows && cli ? join(process.env.LOCALAPPDATA??'','agy','bin','agy.exe') : windows
    ?join(process.env.LOCALAPPDATA??'', 'Programs','antigravity','resources','bin','language_server.exe')
    :join(profile,'bin','agentapi')
  const prefix=windows?['agentapi']:[]
  const entries=await readdir(daemon)
  for(const entry of entries.filter(name=>/^hub_\d+\.json$/.test(name))){
    let env:NodeJS.ProcessEnv
    try{
      const hub=JSON.parse(await readFile(join(daemon,entry),'utf8'))
      if(!Number.isInteger(hub.pid)||hub.pid<=0||!Number.isInteger(hub.httpPort))continue
      process.kill(hub.pid,0)
      env={...process.env,ANTIGRAVITY_LS_ADDRESS:'127.0.0.1:'+hub.httpPort,
        ANTIGRAVITY_CSRF_TOKEN:hub.csrfToken,ANTIGRAVITY_LS_VERSION:hub.lsVersion,
        ANTIGRAVITY_CONVERSATION_ID:target.sessionId}
      const probe=await run(executable,[...prefix,'get-conversation-metadata',target.sessionId],
        {env,windowsHide:true,timeout:4000})
      if(!JSON.parse(probe.stdout).response?.conversationMetadata?.metadata)continue
    }catch{continue}
    try{
      const sent=await run(executable,[...prefix,'send-message','--title=CodexRemote',target.sessionId,message],
        {env,windowsHide:true,timeout:10000})
      const result=JSON.parse(sent.stdout)
      if(result.error)throw Error('delivery rejected')
      return
    }catch{throw Error('AGY 尚未确认消息投递')}
  }
  throw Error('原 AGY 桌面会话暂时不可达')
}
