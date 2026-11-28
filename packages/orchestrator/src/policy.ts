import type {DispatchPolicy,DispatchRecord} from '../../protocol/orchestration.ts';
export function normalizeWritePaths(paths?:string[]):string[] {
  if(paths===undefined)return ['.'];
  if(!Array.isArray(paths))throw Object.assign(Error('Invalid writePaths'),{httpStatus:400});
  return [...new Set(paths.map(path=>{
    if(typeof path!=='string'||!path.trim()||path.includes('\0'))throw Object.assign(Error('Invalid write path'),{httpStatus:400});
    const parts=path.replaceAll('\\','/').split('/').filter(p=>p&&p!=='.');
    if(parts.includes('..'))throw Object.assign(Error('Invalid relative write path'),{httpStatus:400});
    return parts.join('/')||'.';
  }))].sort();
}
export function hasWritePathOverlap(a?:string[],b?:string[]){
  const right=normalizeWritePaths(b);
  return normalizeWritePaths(a).some(x=>right.some(y=>x==='.'||y==='.'||x===y||x.startsWith(y+'/')||y.startsWith(x+'/')));
}
export function checkConcurrencyLimits({records,chainId,parentDepth,policy}:{records:DispatchRecord[],chainId:string,parentDepth:number,policy:Partial<DispatchPolicy>}){
  if(parentDepth+1>(policy.maxDepth??1))throw Object.assign(Error('超过派生深度'),{code:'MAX_DEPTH_EXCEEDED',httpStatus:409});
  if(records.filter(r=>r.chainId===chainId&&!['done','failed','rejected','stopped'].includes(r.status)).length>=(policy.maxThreads??4))
    throw Object.assign(Error('活跃 Worker 已达上限'),{code:'AGENT_LIMIT_REACHED',httpStatus:429});
}
