import {createHash, randomBytes, timingSafeEqual} from 'node:crypto'
import {mkdir, readFile, unlink, writeFile} from 'node:fs/promises'
import {createServer, request} from 'node:http'
import {join, resolve} from 'node:path'
import type {SessionRef} from '../../../packages/protocol/orchestration.ts'
import {forwardAgyMcp} from '../../../packages/orchestrator/src/agy-mcp.ts'
import {handleMcpJsonRpc, recoverAgyCaller, runMcpStdio} from '../../../packages/orchestrator/src/mcp-server.ts'

type Engine = Parameters<typeof handleMcpJsonRpc>[0]
const maxRequestBytes=65536
const pathForCredential=(dataDir: string)=>join(dataDir,'orchestrator','local-mcp.key')

function endpoint(dataDir: string) {
  const directory=resolve(dataDir)
  if(process.platform!=='win32')return join(directory,'orchestrator','local-mcp.sock')
  const hash=createHash('sha256').update(directory.toLowerCase()).digest('hex').slice(0,32)
  return '\\\\.\\pipe\\codexremote-orchestrator-'+hash
}

export async function listenForOrchestrator(dataDir: string, getEngine: ()=>Engine|undefined) {
  await mkdir(join(dataDir,'orchestrator'),{recursive:true,mode:0o700})
  const key=randomBytes(32).toString('hex')
  const expected=Buffer.from('Bearer '+key)
  const server=createServer(async(req,res)=>{
    const respond=(status: number,data: unknown)=>{
      if(res.destroyed)return
      res.writeHead(status,{'Content-Type':'application/json'})
      res.end(JSON.stringify(data??null))
    }
    const received=Buffer.from(req.headers.authorization??'')
    if(req.method!=='POST'||req.url!=='/mcp'||received.length!==expected.length||
        !timingSafeEqual(received,expected))return respond(403,{error:'本机协调器访问凭据无效'})
    const engine=getEngine()
    if(!engine)return respond(503,{error:'Host 协调器正在启动'})
    try {
      const chunks: Buffer[]=[]
      let bytes=0
      for await(const chunk of req){
        bytes+=chunk.length
        if(bytes>maxRequestBytes)return respond(413,{error:'MCP 请求过大'})
        chunks.push(chunk)
      }
      const {message,from,recoveryCwd}=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {message:unknown;from?:SessionRef;recoveryCwd?:string}
      const abort=new AbortController()
      res.once('close',()=>abort.abort())
      const cwd=from?.cwd??recoveryCwd
      const tool=(message as {params?:{name?:string}})?.params?.name
      const allowRecovery=tool!=='message_worker'
      const caller=from??(cwd&&allowRecovery?recoverAgyCaller(engine,message,cwd):undefined)
      if((message as {method?:string})?.method==='tools/call'&&!caller){
        return respond(200,{jsonrpc:'2.0',id:(message as {id?:unknown}).id??null,result:{
          isError:true,content:[{type:'text',text:'缺少 AGY 会话 ID，请指定当前项目中已有的 workerId 或派单 ID'}],
        }})
      }
      respond(200,await handleMcpJsonRpc(engine,message,{from:caller,localAgy:true,signal:abort.signal}))
    } catch {
      respond(400,{error:'本机 MCP 请求无效'})
    }
  })
  await new Promise<void>((fulfill,reject)=>{
    server.once('error',reject)
    server.listen(endpoint(dataDir),()=>{server.off('error',reject);fulfill()})
  })
  const credential=pathForCredential(dataDir)
  try {await writeFile(credential,key,{mode:0o600})}
  catch(error){server.close();throw error}
  return {
    async close(){
      await unlink(credential).catch(()=>{})
      await new Promise<void>(fulfill=>{
        server.close(()=>fulfill())
        server.closeAllConnections()
      })
    },
  }
}

export function runAgyMcp(dataDir: string) {
  async function invoke(message: unknown,signal: AbortSignal,from?: SessionRef,recoveryCwd?: string) {
    const key=(await readFile(pathForCredential(dataDir),'utf8')).trim()
    return new Promise<unknown>((fulfill,reject)=>{
      const body=JSON.stringify({message,from,recoveryCwd})
      const client=request({socketPath:endpoint(dataDir),method:'POST',path:'/mcp',
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
        signal},async response=>{
        try{
          const chunks=[]
          for await(const chunk of response)chunks.push(chunk)
          const data=JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if(response.statusCode!==200)throw Error(data.error||'本机协调器请求失败')
          fulfill(data)
        }catch(error){reject(error)}
      })
      client.once('error',reject)
      client.end(body)
    })
  }
  return runMcpStdio((message,client,signal)=>{
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(65000)])
    return forwardAgyMcp(message,client,(frame,from,cwd)=>invoke(frame,deadline,from,cwd))
  })
}
