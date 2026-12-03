import {fileURLToPath} from 'node:url';
import {realpath, stat} from 'node:fs/promises';
import {validSessionId,type SessionRef} from '../../protocol/orchestration.ts';
import {workspaceKey} from './coordinator.ts';
import type {McpClientRequest} from './mcp-server.ts';

const conversationMetadata='antigravity.google/conversation_id';

function object(value: unknown): Record<string,unknown> {
  return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
}

async function projectDirectory(request: McpClientRequest, explicit?: unknown) {
  const explicitKey=explicit===undefined?undefined:workspaceKey(explicit);
  let response;
  try {
    response=object(await request('roots/list'));
  } catch {
    if(typeof explicit!=='string')throw Error('AGY 没有响应 roots/list，请把当前项目的绝对路径作为 cwd 重试。');
    // The local stdio caller may name a project when its MCP client cannot supply roots.
    const path=await realpath(explicit).catch(()=>null);
    if(!path||!(await stat(path).catch(()=>null))?.isDirectory())throw Error('cwd 必须指向本机上已存在的项目目录。');
    return path;
  }
  const roots=new Map<string,string>();
  if(Array.isArray(response.roots))for(const root of response.roots){
    const uri=object(root).uri;
    if(typeof uri!=='string'||!uri.startsWith('file:'))continue;
    const path=fileURLToPath(uri);
    roots.set(workspaceKey(path),path);
  }
  const cwd=explicitKey===undefined?(roots.size===1?[...roots.values()][0]:undefined):roots.get(explicitKey);
  if(!cwd)throw Error(roots.size===0?'AGY 未提供本机项目目录':'请选择一个当前 AGY 项目的目录');
  return cwd;
}

export async function forwardAgyMcp(
  message: unknown,
  request: McpClientRequest,
  invoke: (message: unknown,from?: SessionRef,recoveryCwd?: string)=>Promise<unknown>,
) {
  const frame=object(message);
  if(frame.jsonrpc!=='2.0'||frame.method!=='tools/call'||!Object.hasOwn(frame,'id'))return invoke(message);

  try {
    const params=object(frame.params);
    const args=object(params.arguments);
    const sessionId=object(params._meta)[conversationMetadata];
    const cwd=await projectDirectory(request,args.cwd);
    const clean={...frame,params:{name:params.name,arguments:args}};
    if(typeof sessionId==='string'&&validSessionId('antigravity',sessionId)){
      return await invoke(clean,{agent:'antigravity',sessionId,cwd});
    }
    return await invoke(clean,undefined,cwd);
  } catch(error) {
    return {jsonrpc:'2.0',id:frame.id,result:{isError:true,content:[{type:'text',text:error instanceof Error?error.message:String(error)}]}};
  }
}
