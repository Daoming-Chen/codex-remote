'use strict';
const $=id=>document.getElementById(id);
const deviceScope=document.querySelector('meta[name="receiver-scope"]')?.content||'';
const devicePath=deviceScope&&location.pathname.startsWith('/devices/'+deviceScope+'/')?'/devices/'+deviceScope:'';

type OrchestrationRecord = import('../../../packages/protocol/orchestration.ts').DispatchRecord;
const dispatches=new Map<string,OrchestrationRecord>();
const dispatchCardKeys=new WeakMap();
let dispatchPolicy=null,dispatchEvents,dispatchRefresh=0;
const dispatchLabels={awaiting_confirm:'待确认',queued:'排队中',running:'执行中',waiting_approval:'等待审批',
  returning:'正在回传',done:'已完成',rejected:'已拒绝',failed:'失败',stopped:'已停止'};
const dispatchEnded=r=>['done','failed','rejected','stopped'].includes(r.status);
const dispatchWait=r=>r.status==='awaiting_confirm'||r.status==='waiting_approval';
const sessionRef=c=>({agent:isAntigravity(c)?'antigravity':'codex',cwd:c.cwd,projectId:c.projectId,sessionId:isAntigravity(c)?c.agySession:c.thread});
function dispatchChatItem(ref){
  return {harness:ref.agent,thread:ref.agent==='codex'?ref.sessionId:null,session:ref.agent==='antigravity'?ref.sessionId:null,
    cwd:ref.cwd,projectId:ref.projectId,title:ref.title||((ref.agent==='codex'?'Codex':'AGY')+' 常驻会话'),shared:true}
}
async function orchestratorApi(action,body={}){
  const res=await deviceFetch('/api/orchestrator/'+action,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(body),signal:AbortSignal.timeout(45000)});
  const data=await res.json();
  if(!res.ok)throw Error(data.error||'调度请求失败');
  return data
}
function dispatchButton(label,run){
  const b=element('button','dispatch-action',label);b.type='button';
  b.onclick=async()=>{b.disabled=true;try{await run()}catch(e){toast(e.message)}finally{b.disabled=false}};
  return b
}
function dispatchComposer(chat,text='',previous?:OrchestrationRecord){
  const from=previous?.from??sessionRef(chat);
  if(!from.sessionId||!from.cwd){toast('请先在项目中开始会话');return}
  const body=modal(previous?'继续派单':'派给另一助手'),agent=from.agent==='codex'?'antigravity':'codex';
  const label=element('label','preference-label','交给 '+(agent==='codex'?'Codex':'AGY')+' 的任务');
  const field=element('textarea','field');field.rows=5;field.value=text;field.id='dispatch-prompt';label.htmlFor=field.id;
  const goal=element('input');goal.type='checkbox';
  const goalLabel=element('label','preference-label');goalLabel.append(goal,document.createTextNode(' 使用 Codex Goal'));
  let request;
  const submit=dispatchButton('发起委派',async()=>{
    const prompt=field.value.trim();
    if(!prompt){field.focus();return}
    const signature=JSON.stringify([prompt,goal.checked]);
    if(request?.signature!==signature)request={signature,id:crypto.randomUUID()};
    const record=await orchestratorApi('dispatch',{from,to:{agent,cwd:from.cwd,projectId:from.projectId},
      ...(agent==='codex'?{useGoal:goal.checked}:{}),...(previous?.workerId?{workerId:previous.workerId}:{}),
      objective:prompt.split('\n')[0].slice(0,160),prompt,autoReturn:true,operationId:request.id});
    receiveDispatch(record);closeDialog()
  });
  body.append(label,field);if(agent==='codex')body.append(goalLabel);body.append(submit);field.focus()
}
function dispatchSteer(record:OrchestrationRecord){
  const body=modal('补充要求'),field=element('textarea','field');
  field.rows=4;field.setAttribute('aria-label','补充要求');
  body.append(field,dispatchButton('发送给 worker',async()=>{
    const redirectPrompt=field.value.trim();
    if(!redirectPrompt){field.focus();return}
    receiveDispatch(await orchestratorApi('interrupt',{id:record.id,mode:'steer',redirectPrompt}));closeDialog()
  }));field.focus()
}
function delegateButton(chat,text=''){
  return btn('派给另一助手','share',()=>dispatchComposer(chat,text))
}
function openDispatchSession(r,source=false){
  const ref=source?r.from:r.to;if(!ref.sessionId)return;
  const chat=materializeWorkspaceChat(dispatchChatItem(ref));
  if(!source&&r.coordinator!=='host'&&ref.agent==='antigravity'&&r.targetJobId&&!r.returnJobId&&!dispatchEnded(r)&&r.status!=='queued'&&!chat.pending){
    chat.pending=r.targetJobId;void poll(chat)
  }
  $('layout').classList.remove('drawer');
  if(source||chat===current())void openCachedChat(chat);else openWorkspaceSessionTab(chat)
}
function renderDispatchCards(){
  renderSessionDispatches($('dispatch-cards'),current());
  renderBackgroundAgents();
  if(visibleSideChat?.workspace)renderSessionDispatches(visibleSideChat.dispatchCards,visibleSideChat.chat)
}
function renderBackgroundAgents(){
  const pane=$('scroller'),viewport=pane.getBoundingClientRect(),visible=new Set();
  if(viewport.width&&viewport.height){
    for(const card of $('dispatch-cards').children){
      const rect=card.getBoundingClientRect();
      if(Math.min(viewport.bottom,rect.bottom,innerHeight)>Math.max(viewport.top,rect.top,0)&&
         Math.min(viewport.right,rect.right,innerWidth)>Math.max(viewport.left,rect.left,0))
        visible.add(card.dataset.id)
    }
  }
  renderSessionDispatches($('background-workers-bar'),current(),visible)
}
let backgroundAgentsFrame=0;
function scheduleBackgroundAgents(){
  if(backgroundAgentsFrame)return;
  backgroundAgentsFrame=requestAnimationFrame(()=>{backgroundAgentsFrame=0;renderBackgroundAgents()})
}
$('scroller').addEventListener('scroll',scheduleBackgroundAgents,{passive:true});
new ResizeObserver(scheduleBackgroundAgents).observe($('scroller'));
function renderSessionDispatches(root,chat,visible=null){
  if(!root||!chat)return;
  const from=sessionRef(chat),records=[...dispatches.values()].filter(r=>r.from.agent===from.agent&&r.from.sessionId===from.sessionId&&
    (!visible||!dispatchEnded(r)&&!visible.has(r.id)));
  const activeChains=new Set([...dispatches.values()].filter(r=>!dispatchEnded(r)&&!r.cancelRequested).map(r=>r.chainId));
  const key=JSON.stringify([records,records.map(r=>activeChains.has(r.chainId))]);
  if(key===dispatchCardKeys.get(root))return;
  dispatchCardKeys.set(root,key);root.replaceChildren();root.hidden=!records.length;
  if(visible){
    if(records.length)root.append(element('strong','worker-strip-title','后台子 Agent · '+records.length));
    for(const r of records){
      const row=element('div','worker-strip-item');row.dataset.status=r.status;row.dataset.id=r.id;
      const label=r.cancelRequested&&!dispatchEnded(r)?'正在停止':r.status==='running'&&r.goalStatus==='active'?'Goal 运行中':dispatchLabels[r.status];
      const time=element('small','quiet');time.dataset.started=String(r.createdAt);if(r.completedAt)time.dataset.ended=String(r.completedAt);
      const summaryText=[r.objective,r.liveActivity].filter(Boolean).join(' · ');
      const title=element('span','worker-strip-objective',summaryText);title.title=summaryText;
      row.append(sessionAgentBadge(dispatchChatItem(r.to)),title,element('span','dispatch-status',label),time);
      const actions=element('div','worker-strip-actions');
      if(r.to.sessionId)actions.append(dispatchButton('在右侧查看',()=>openDispatchSession(r)));
      if(!dispatchEnded(r)&&!r.cancelRequested)actions.append(dispatchButton('打断',async()=>receiveDispatch(await orchestratorApi('interrupt',{id:r.id}))));
      row.append(actions);root.append(row)
    }
    dispatchTimes();return
  }
  for(const r of records){
    const card=element('article','dispatch-card'),head=element('div','dispatch-head'),actions=element('div','dispatch-actions');
    card.dataset.status=r.status;card.dataset.id=r.id;
    const label=r.cancelRequested&&!dispatchEnded(r)?'正在停止':r.status==='done'&&r.returnJobId?'已回传':r.status==='running'&&r.goalStatus==='active'?'Goal 运行中':dispatchLabels[r.status];
    const time=element('small','quiet');time.dataset.started=String(r.createdAt);if(r.completedAt)time.dataset.ended=String(r.completedAt);
    head.append(sessionAgentBadge(dispatchChatItem(r.to)),element('strong','','子 Agent · '+r.objective),element('span','dispatch-status',label),time);
    card.append(head);
    if(r.liveActivity)card.append(element('small','quiet',r.liveActivity));
    const changes=changedFilesCard(r.changedFiles,r.to.cwd,current());
    if(changes)card.append(changes);
    if(r.to.agent==='codex'&&r.permission==='danger-full-access')head.append(element('small','quiet','完全访问'));
    if(!dispatchEnded(r)&&!r.cancelRequested)actions.append(dispatchButton('打断',async()=>receiveDispatch(await orchestratorApi('interrupt',{id:r.id}))));
    const decide=async(decision,token?)=>receiveDispatch(await orchestratorApi('approve',{id:r.id,decision,token}));
    if(r.approval)card.append(element('p','',r.approval.title),element('pre','',r.approval.detail));
    if(!r.cancelRequested&&(r.status==='awaiting_confirm'||r.approval?.canAnswer)){
      actions.append(dispatchButton(r.approval?'批准操作':'批准执行',()=>decide('approve',r.approval?.token)),
        dispatchButton('拒绝',()=>decide('reject',r.approval?.token)))
    }
    if(r.to.sessionId)actions.append(dispatchButton('在右侧查看',()=>openDispatchSession(r)));
    if(r.workerId&&r.to.sessionId&&dispatchEnded(r))actions.append(dispatchButton('继续派单',()=>dispatchComposer(chat,'',r)));
    if(r.workerId&&r.status==='running'&&!r.cancelRequested&&!r.returnJobId)actions.append(dispatchButton('补充要求',()=>dispatchSteer(r)));
    if(activeChains.has(r.chainId))actions.append(dispatchButton('停止整条调度',async()=>receiveDispatch(await orchestratorApi('cancel',{id:r.id}))));
    if(r.summary){
      const details=element('details');details.append(element('summary','',r.status==='failed'?'失败原因':'执行结果'),element('pre','',r.summary));card.append(details)
    }
    if(r.dispatchNotice)card.append(element('p','quiet',r.dispatchNotice));
    card.append(actions);root.append(card)
  }
  dispatchTimes()
}
function dispatchTimes(){
  for(const time of document.querySelectorAll('.dispatch-card [data-started], #background-workers-bar [data-started]')){
    const seconds=Math.max(0,Math.floor((Number(time.dataset.ended||Date.now())-Number(time.dataset.started))/1000));
    time.textContent=seconds<60?seconds+' 秒':Math.floor(seconds/60)+' 分 '+seconds%60+' 秒'
  }
}
function followVisibleDispatch(r){
  if(dispatchEnded(r)||r.cancelRequested)return;
  const returning=!!r.returnJobId,ref=returning?r.from:r.to,id=returning?r.returnJobId:r.targetJobId;
  if(!id||!ref.sessionId||!(returning?r.returnStarted:['running','waiting_approval'].includes(r.status)))return;
  const item=dispatchChatItem(ref),chat=[current(),visibleSideChat?.chat].find(c=>c&&matchesActivityChat(c,item));
  if(!chat||chat.pending||chat.parent===id)return;
  if(ref.agent==='antigravity'&&r.coordinator!=='host'){chat.pending=id;void poll(chat)}
  else if(chat===current())void refreshCurrentHistory(chat);
  else void visibleSideChat?.refreshHistory()
}
function receiveDispatch(record){
  const previous=dispatches.get(record.id);
  if(previous&&previous.updatedAt>record.updatedAt)return;
  dispatches.set(record.id,record);renderDispatchCards();renderActivity();followVisibleDispatch(record);
  if(record.returnJobId&&record.status==='done'&&previous?.status!=='done'){
    const source=db.chats.find(c=>matchesActivityChat(c,dispatchChatItem(record.from)));
    if(source===current())void retryChatHistory(source);
    else if(source&&source===visibleSideChat?.chat)void visibleSideChat.refreshHistory()
  }
}
function syncPolicyFields(){
  if(!dispatchPolicy)return;
  const mode=$('dispatch-policy'),hops=$('dispatch-max-hops'),permission=$('dispatch-codex-permission');
  if(mode){mode.disabled=false;mode.value=dispatchPolicy.mode}
  if(hops){hops.disabled=false;hops.value=String(dispatchPolicy.maxHops)}
  if(permission){permission.disabled=false;permission.value=dispatchPolicy.codexPermission??'danger-full-access'}
}
function dispatchSettings(body){
  const mode=element('select','field'),hops=element('input','field'),permission=element('select','field');
  mode.id='dispatch-policy';hops.id='dispatch-max-hops';hops.type='number';hops.min='1';hops.max='32';
  permission.id='dispatch-codex-permission';
  for(const [value,label] of [['confirm','每跳需我确认'],['auto','自动流转']]){
    const option=element('option','',label);option.value=value;mode.append(option)
  }
  const ml=element('label','preference-label','多 Agent 调度'),hl=element('label','preference-label','最大调度跳数');
  for(const [value,label] of [['danger-full-access','完全访问权限（免审批，默认）'],['auto-review','帮我批准（Auto Review）'],
    ['host-default','沿用主机权限'],['ask','每次请求批准']]){
    const option=element('option','',label);option.value=value;permission.append(option)
  }
  const pl=element('label','preference-label','Codex 委派权限');
  ml.htmlFor=mode.id;hl.htmlFor=hops.id;pl.htmlFor=permission.id;mode.disabled=hops.disabled=permission.disabled=true;
  body.append(ml,mode,hl,hops,pl,permission);syncPolicyFields();
  const change=async patch=>{
    try{dispatchPolicy=await orchestratorApi('policy',patch)}catch(error){toast(error.message)}syncPolicyFields()
  };
  mode.onchange=()=>change({mode:mode.value});hops.onchange=()=>change({maxHops:Number(hops.value)});
  permission.onchange=()=>change({codexPermission:permission.value});
  if(!dispatchPolicy)void orchestratorApi('policy').then(p=>{dispatchPolicy=p;syncPolicyFields()}).catch(e=>toast(e.message))
}
function watchDispatches(){
  if(!devicePath)return;
  dispatchEvents?.close();dispatchEvents=null;
  const revision=++dispatchRefresh;
  if(document.hidden)return;
  const snapshot=data=>{
    if(revision!==dispatchRefresh||!Array.isArray(data.records))return;
    dispatches.clear();for(const r of data.records)dispatches.set(r.id,r);
    dispatchPolicy=data.policy;syncPolicyFields();renderDispatchCards();renderActivity();
    for(const r of data.records)followVisibleDispatch(r)
  };
  let streamed=false;
  void orchestratorApi('list').then(data=>{if(!streamed)snapshot(data)}).catch(()=>{});
  if(typeof EventSource!=='function')return;
  const events=dispatchEvents=new EventSource(devicePath+'/api/orchestrator/events');
  events.addEventListener('snapshot',e=>{streamed=true;snapshot(JSON.parse(e.data))});
  events.addEventListener('dispatch.updated',e=>{if(revision===dispatchRefresh)receiveDispatch(JSON.parse(e.data))});
  events.addEventListener('policy.updated',e=>{if(revision===dispatchRefresh){dispatchPolicy=JSON.parse(e.data);syncPolicyFields()}})
}

let leavingRevokedDevice=false;
function leaveRevokedDevice(){
  if(!devicePath||leavingRevokedDevice)return;
  leavingRevokedDevice=true;save();location.replace('/devices')
}
async function deviceFetch(path,options){
  const response=await window.fetch(typeof path==='string'&&path.startsWith('/api/')?devicePath+path:path,options);
  if(response.status===403&&response.headers.get('X-Receiver-Device-Access')==='revoked')leaveRevokedDevice();
  return response
}
let receiverName=document.querySelector('meta[name="receiver-name"]')?.content||'远程主机';
function renderReceiverName(){
  for(const label of document.querySelectorAll('[data-receiver-name]'))label.textContent=receiverName;
  const trigger=$('device-switch');
  if(devicePath){
    document.querySelector('.sidehead > .product-brand:not(.host-brand)').hidden=true;
    trigger.hidden=false;
    const offline=trigger.hasAttribute('data-offline')?'，离线':'';
    trigger.title=receiverName+offline;
    trigger.setAttribute('aria-label','切换设备，当前为 '+receiverName+offline)
  }

}
renderReceiverName();
$('device-switch').onclick=async()=>{
  const trigger=$('device-switch'),body=modal('切换设备',trigger);
  positionSidebarMenu(trigger);enableMenuNavigation(body);
  const status=element('p','quiet','正在读取设备…');status.setAttribute('role','status');body.append(status);
  try{
    const response=await fetch('/api/devices',{method:'POST',signal:AbortSignal.timeout(22000)});
    const data=await response.json();
    if(!response.ok)throw Error(data.error||'无法读取设备');
    if(!status.isConnected)return;
    const devices=Array.isArray(data.devices)?data.devices.filter(WorkbenchComponents.isRemoteDevice):[];
    devices.sort((a,b)=>Number(b.scope===deviceScope)-Number(a.scope===deviceScope));
    const names=new Map();
    for(const device of devices)names.set(device.name,(names.get(device.name)||0)+1);
    for(const device of devices){
      const selected=device.scope===deviceScope;
      const detail=selected?'当前设备':device.online===false?'离线':device.online===true?'在线':'状态待确认';
      const choice=row(device.name||'未命名设备',selected?'check':'monitor',()=>{
        if(selected){closeDialog();return}
        save();
        try{localStorage.setItem('codex-receiver-selected-device',device.deviceId)}catch{}
        location.assign('/devices/'+device.scope+'/')
      },names.get(device.name)>1?device.deviceId.slice(-8)+' · '+detail:detail);
      choice.classList.add('device-option');
      choice.title=device.name||device.deviceId;
      choice.setAttribute('aria-label',(device.name||'未命名设备')+'，'+
        (names.get(device.name)>1?device.deviceId+'，':'')+detail);
      choice.disabled=!selected&&device.online===false;
      if(selected)choice.setAttribute('aria-current','true');
      body.append(choice)
    }
    if(!devices.length){status.textContent='没有可用设备';return}
    status.remove();(body.querySelector('[aria-current=true]')||body.querySelector('button:not(:disabled)'))?.focus()
  }catch(error){
    if(!status.isConnected)return;
    status.textContent=error.message;
    const retry=row('重试','refresh',()=>trigger.onclick());body.append(retry);retry.focus()
  }
};
let permissionCapability,permissionCheckedAt=0,nativePermissionMode;
function nativePermissions(){
  if(!devicePath)return Promise.resolve(false);
  if(!permissionCapability||Date.now()-permissionCheckedAt>60000){
    permissionCheckedAt=Date.now();
    const request=deviceFetch('/api/native-capability').then(async r=>{
      const data=await r.json();
      if(!r.ok||typeof data.native!=='boolean')throw Error(data.error||'无法读取主机任务权限');
      nativePermissionMode=data.native;
      updatePermissionLabel(current());
      return data.native
    }).catch(error=>{if(permissionCapability===request)permissionCapability=null;throw error});
    permissionCapability=request
  }
  return permissionCapability
}
if(devicePath)void nativePermissions().catch(()=>{});
function scopedStorage(storage,scope=deviceScope){
  const prefix=scope?'receiver:'+scope+':':'';
  return {
    getItem:name=>{try{return storage.getItem(prefix+name)}catch{return null}},
    setItem:(name,value)=>storage.setItem(prefix+name,value),
    removeItem:name=>{try{storage.removeItem(prefix+name)}catch{}},
    keys:()=>{try{return Object.keys(storage).filter(name=>name.startsWith(prefix)).map(name=>name.slice(prefix.length))}catch{return []}}
  }
}
function browserStorage(name){try{return window[name]}catch{return null}}
const chatStorage=scopedStorage(browserStorage('localStorage')),pageStorage=scopedStorage(browserStorage('sessionStorage'));
const nativeDraftId=id=>deviceScope?deviceScope+':'+id:id;
const key='tim-ser-chats-v2',legacy='tim-ser-local-chat-v1',mobile=matchMedia('(max-width:800px)'),dark=matchMedia('(prefers-color-scheme:dark)');
const effortNames={none:'无',minimal:'极低',low:'轻度',medium:'中',high:'高',xhigh:'极高',max:'Max',ultra:'Ultra',persistent:'持续'};
const newChat=()=>({id:crypto.randomUUID(),title:'新聊天',messages:[],parent:null,pending:null,draft:'',files:[],updated:Date.now()});
const composingFields=new WeakSet();
document.addEventListener('compositionstart',event=>composingFields.add(event.target),true);
document.addEventListener('compositionend',event=>composingFields.delete(event.target),true);
document.addEventListener('blur',event=>composingFields.delete(event.target),true);
function isCompositionKey(event){
  return event.isComposing||event.keyCode===229||composingFields.has(event.target)
}
function readStoredObject(raw){
  try{
    const value=JSON.parse(raw);
    return value&&typeof value==='object'&&!Array.isArray(value)?value:null
  }catch{return null}
}
function isLargeInlineImage(value){
  return typeof value==='string'&&value.length>256*1024&&/^data:image\/(png|jpeg|webp);base64,/.test(value)
}
// Read the old inline-image references before removing legacy records.
function readChatRecord(raw){
  const images=[];
  try{
    return JSON.parse(raw,(_,value)=>{
      if(isLargeInlineImage(value))images.push(value);
      else if(Number.isInteger(value?.inlineImageIndex)&&Object.keys(value).length===1&&images[value.inlineImageIndex])
        return images[value.inlineImageIndex];
      return value
    })
  }catch{return null}
}
let db=readStoredObject(chatStorage.getItem(key));
const chatPrefix='tim-ser-chat-record:';
const draftPrefix='tim-ser-chat-draft:',savedDrafts=new Map();
const resumeCursorKey='tim-ser-resume-cursor';
const savedAttachmentLists=new WeakMap();
const storedChatKeys=chatStorage.keys().filter(name=>name.startsWith(chatPrefix));
if(db?.chatStorage===1||Array.isArray(db?.chats)||storedChatKeys.length){
  db??={theme:'system',collapsed:false};
  const chats=new Map((Array.isArray(db.chats)?db.chats:[]).filter(chat=>chat?.id&&Array.isArray(chat.messages)).map(chat=>[chat.id,chat]));
  for(const name of storedChatKeys){
    const raw=chatStorage.getItem(name);
    const chat=readChatRecord(raw);
    if(!chat?.id||name!==chatPrefix+chat.id||!Array.isArray(chat.messages))continue;
    chats.set(chat.id,chat)
  }
  db.chats=[...chats.values()];
  if(!chats.has(db.active))db.active=db.chats[0]?.id;
  if(!db.chats.length)db=null
}
if(!Array.isArray(db?.chats)){
  const c=newChat(),old=readStoredObject(chatStorage.getItem(legacy));
  if(old&&Array.isArray(old.messages)){Object.assign(c,old,{id:'legacy-local',files:old.files||[]});c.title=c.messages.find(m=>m?.role==='user')?.text?.slice(0,45)||c.title}
  if(db?.chatStorage===2&&db.active)c.id=db.active;
  db={theme:'system',collapsed:false,...db,active:c.id,chats:[c]}
}
function restoreChatDraft(c){
  if(c.pending)c.activeTurn=null;
  const draft=window.ReceiverDrafts?.read(nativeDraftId(c.id))??chatStorage.getItem(draftPrefix+c.id);
  if(draft!==null){c.draft=draft;savedDrafts.set(c.id,draft)}
  else c.draft??=c.migrationDraft||'';
  delete c.migrationDraft;
  if(!Array.isArray(c.files))c.files=c.file?[c.file]:[];
  const attachments=readStoredObject(window.ReceiverDrafts?.readAttachments?.(nativeDraftId(c.id)));
  if(Array.isArray(attachments?.files)&&attachments.pending===(c.pending||null))c.files=attachments.files;
  if(attachments?.pending===(c.pending||null)||(!attachments&&!c.files.length))savedAttachmentLists.set(c,c.files);
  delete c.file;delete c.steering
  for(const side of c.sideChats||(c.sideChat?[c.sideChat]:[]))restoreChatDraft(side)
}
for(const c of db.chats)restoreChatDraft(c);
const readingFiles=new WeakMap();
const attachmentQueues=new WeakMap();
const uploadProgress=new WeakMap();
const savingGoals=new WeakSet();
const catalogRequests=new Map();
const projectCatalogs=new Map();
const catalogPrefix='tim-ser-project-models:';
const catalogRetryAfter=new Map();
const projectPages=new Map();
const uploadedPathPrefix='上传附件（主机文件）：';
function promptWithFiles(text,files){
  return [text,...files.filter(file=>file.uploadPath||!file.url).map(file=>file.uploadPath?uploadedPathPrefix+file.uploadPath:
    file.remotePath?'主机项目路径：'+file.remotePath:'文件：'+file.name+'\n'+file.text)].filter(Boolean).join('\n\n')
}
function submittedMessageText(text,files){
  return [text,...files.filter(file=>!file.url).map(file=>file.uploadPath?uploadedPathPrefix+file.uploadPath:'📎 '+file.name)].filter(Boolean).join('\n')
}
function imageOriginals(files){
  const paths=files.filter(file=>file.url).map(file=>file.uploadPath||null);
  return paths.some(Boolean)?{imagePaths:paths}:{}
}
function attachmentTitle(file){
  return file?.url?'图片附件':file?.name
}
function userDisplay({text,images,imagePaths}){
  if(imagePaths||!text||!images?.length)return {text,imagePaths};
  const lines=text.split('\n'),imageLines=[];
  // Older local messages included file labels. Host history still includes uploaded paths.
  for(let i=lines.length-1;i>=0;i--){
    const line=lines[i];
    if(!line.trim())continue;
    const prefix=[uploadedPathPrefix,'📎 '].find(prefix=>line.startsWith(prefix));
    if(!prefix)break;
    if(imageMimeType(line.slice(prefix.length)))imageLines.push(i)
  }
  if(imageLines.length!==images.length)return {text};
  const originals=[];
  for(const i of imageLines){
    const [line]=lines.splice(i,1);
    originals.unshift(line.startsWith(uploadedPathPrefix)?line.slice(uploadedPathPrefix.length):null)
  }
  return {text:lines.join('\n').trimEnd(),imagePaths:originals}
}
const isAntigravity=c=>c?.harness==='antigravity';
const agentName=c=>isAntigravity(c)?'Antigravity':'Codex';
const agentShortName=c=>isAntigravity(c)?'AGY':'Codex';
const hasStartedSession=c=>!!(c?.messages?.length||c?.thread||c?.pending||c?.activeTurn||(c?.agySession&&!c.agySessionPrecreated));
const agentNote=c=>devicePath?agentName(c):'';
const current=()=>db.chats.find(c=>c.id===db.active);
function persistDraft(chat){
  const text=chat.draft||'';
  if((savedDrafts.get(chat.id)||'')===text)return;
  pageStorage.removeItem(resumeCursorKey+':'+chat.id);
  const id=nativeDraftId(chat.id);
  try{window.ReceiverDrafts?.write(id,text)}catch{/* The browser can still save the draft. */}
  try{
    if(text)writeChatStorage(draftPrefix+chat.id,text);
    else chatStorage.removeItem(draftPrefix+chat.id)
  }catch(error){if(window.ReceiverDrafts?.read(id)!==text)throw error}
  savedDrafts.set(chat.id,text)
}
const chatStore=WorkbenchComponents.openChatStore(window.__codexRemoteStorageTest);
const cacheStubs=new WeakSet(),cacheReads=new WeakMap(),cacheSaves=new WeakMap(),accessedChats=new WeakMap();
let storageReady=false,storageAvailable=true,saveTail=Promise.resolve();
let saveQueued=false;
function storageWarning(text){
  $('notice').textContent=text;
  toast(text)
}
function writeChatStorage(name,value){chatStorage.setItem(name,value)}
function legacyAgyRecords(storage){
  let rows;
  try{rows=JSON.parse(storage.getItem('antigravity:chats')||'[]')}catch{return []}
  return Array.isArray(rows)?rows.filter(c=>c?.id&&Array.isArray(c.messages)).map(c=>{
    const messages=c.messages.slice();
    if(c.outbox)messages.push({role:'user',text:c.outbox.prompt,images:c.outbox.images,submissionId:c.outbox.id});
    return {...newChat(),id:c.id,harness:'antigravity',cwd:c.cwd,agySession:c.session,title:c.title,
      draft:c.outbox?'':c.draft,files:(c.outbox?[]:c.images||[]).map((url,i)=>({name:'图片 '+(i+1),url})),messages,
      agyOutbox:c.outbox,pending:c.pending,agyModel:c.model,agyMode:c.mode,error:c.error}
  }):[]
}
function storageScopes(){
  const scopes=new Set([deviceScope,'']);
  try{for(const name of Object.keys(window.localStorage)){
    const scope=/^receiver:([a-f0-9]{64}):/.exec(name)?.[1];
    if(scope)scopes.add(scope)
  }}catch{}
  return scopes
}
async function migrateChatStorage(scope,storage){
  const metadataRaw=storage.getItem(key),metadata=readStoredObject(metadataRaw);
  const agyRaw=storage.getItem('antigravity:chats'),legacyRaw=storage.getItem(legacy);
  const drafts=new Map(),indexed=await chatStore.list(scope),known=new Map(indexed.map(row=>[row.id,row]));
  const records=new Map(legacyAgyRecords(storage).map(chat=>[chat.id,chat]));
  const old=readStoredObject(legacyRaw);
  if(Array.isArray(old?.messages))records.set('legacy-local',{...newChat(),...old,id:'legacy-local',
    title:old.messages.find(row=>row.role==='user')?.text?.slice(0,45)||'新聊天'});
  for(const chat of Array.isArray(metadata?.chats)?metadata.chats:[])if(chat?.id&&Array.isArray(chat.messages))records.set(chat.id,chat);
  const oldKeys=new Map();
  for(const name of storage.keys())if(name.startsWith(chatPrefix)){
    const raw=storage.getItem(name),chat=readChatRecord(raw);
    if(chat?.id&&Array.isArray(chat.messages)){
      records.set(chat.id,chat);oldKeys.set(name,raw)
    }
  }
  for(const [id,chat] of records){
    const draft=storage.getItem(draftPrefix+id)??chat.draft;
    if(draft&&storage.getItem(draftPrefix+id)===null)drafts.set(id,draft);
    const data=WorkbenchComponents.splitChat({...chat,draft},false,true);
    if(known.has(id)&&(known.get(id).sizeBytes||!data.cacheEligible||!(chat.messages.length||chat.sideChats?.length||chat.sideChat||chat.workView)))continue;
    const pinned=!!metadata?.pinnedThreads?.some(item=>item.thread===chat.thread);
    if(!await chatStore.write(scope,id,data,chat.updated||0,pinned))throw Error('历史缓存迁移未完成')
  }
  // Erase each source only while it still contains the data this migration read.
  for(const [name,raw] of oldKeys)if(storage.getItem(name)===raw)storage.removeItem(name);
  if(Array.isArray(old?.messages)&&storage.getItem(legacy)===legacyRaw)storage.removeItem(legacy);
  if(agyRaw&&legacyAgyRecords(storage).length&&storage.getItem('antigravity:chats')===agyRaw){
    storage.removeItem('antigravity:chats');storage.removeItem('antigravity:migrated')
  }
  if(metadata&&storage.getItem(key)===metadataRaw){
    const {chats,modelCatalog,...light}=metadata;
    storage.setItem(key,JSON.stringify({...light,chatStorage:2}));
    if(modelCatalog?.models?.some(model=>typeof model?.id==='string')&&!storage.getItem(catalogPrefix+(modelCatalog.cwd||'')))
      persistProjectCatalog({...modelCatalog,cwd:modelCatalog.cwd||''},scope)
  }
  for(const [id,draft] of drafts)if(storage.getItem(draftPrefix+id)===null)storage.setItem(draftPrefix+id,draft)
}
function protectCachedChats(){
  const protectedIds=new Map();
  for(const scope of storageScopes()){
    const storage=scopedStorage(browserStorage('localStorage'),scope);
    const ids=new Set(storage.keys().filter(name=>name.startsWith(draftPrefix)).map(name=>name.slice(draftPrefix.length)));
    const active=readStoredObject(storage.getItem(key))?.active;if(active)ids.add(active);
    protectedIds.set(scope,ids)
  }
  const ids=protectedIds.get(deviceScope);
  if(db.active)ids.add(db.active);
  if(visibleSideChat?.chat?.id)ids.add(visibleSideChat.chat.id);
  return protectedIds
}
async function hydrateChat(chat){
  if(!cacheStubs.has(chat))return;
  if(cacheReads.has(chat))return cacheReads.get(chat);
  const before={...chat},length=chat.messages.length;
  const pending=chatStore.read(deviceScope,chat.id).then(record=>{
    if(!record)return;
    const fallback=before.messages.length?{messages:before.messages}:undefined;
    const data=WorkbenchComponents.joinChat(record.index.value,record.body||fallback,record.local);
    const drafts=chat.draft,files=chat.files;
    const sameMessages=chat.messages===before.messages&&chat.messages.length===length;
    for(const [field,value] of Object.entries(data)){
      if(field==='draft'||field==='files'||field==='messages'||field==='migrationDraft')continue;
      if(chat[field]===before[field])chat[field]=value
    }
    if(sameMessages)chat.messages=data.messages;
    if(files===before.files)chat.files=data.files||[];
    restoreChatDraft(chat);
    chat.draft=drafts||(!savedDrafts.has(chat.id)?data.migrationDraft||'':'');
    if(files!==before.files)chat.files=files;
    if(!record.body&&!chat.messages.length&&(chat.thread||chat.agySession&&!chat.agySessionPrecreated))chat.historyMissing=true;
    cacheStubs.delete(chat)
  }).catch(()=>{}).finally(()=>cacheReads.delete(chat));
  cacheReads.set(chat,pending);
  return pending
}
async function initializeChatStorage(){
  const initial=new Map(db.chats.map(chat=>[chat,{messages:chat.messages,length:chat.messages.length,pending:chat.pending}]));
  try{
    const scopeStore=scopedStorage(browserStorage('localStorage'),deviceScope);
    await migrateChatStorage(deviceScope,scopeStore).catch(()=>{});
    const indexes=await chatStore.list(deviceScope);
    const local=new Map(db.chats.map(chat=>[chat.id,chat]));
    for(const row of indexes){
      const existing=local.get(row.id);
      const before=initial.get(existing);
      if(existing&&(!before||existing.messages!==before.messages||existing.messages.length!==before.length||existing.pending!==before.pending))continue;
      const chat=existing||{...newChat(),...row.value};
      if(existing)for(const [field,value] of Object.entries(row.value))if(chat[field]==null||field==='title'&&chat.title==='新聊天')chat[field]=value;
      if(!existing){restoreChatDraft(chat);db.chats.push(chat)}
      cacheStubs.add(chat);accessedChats.set(chat,row.lastAccessedAt)
    }
    await Promise.all(db.chats.filter(chat=>chat.id===db.active||indexes.some(row=>row.id===chat.id&&row.hasLocalUnsent)).map(hydrateChat));
    await Promise.all([...storageScopes()].filter(scope=>scope!==deviceScope).map(scope=>
      migrateChatStorage(scope,scopedStorage(browserStorage('localStorage'),scope)).catch(()=>{})));
  }catch{
    storageAvailable=false;
    for(const chat of legacyAgyRecords(chatStorage))if(!db.chats.some(existing=>existing.id===chat.id))db.chats.push(chat)
  }
  storageReady=true
}
function save(){
  for(const chat of db.chats.flatMap(chat=>[chat,...(chat.sideChats||(chat.sideChat?[chat.sideChat]:[]))])){
    try{persistDraft(chat)}catch{storageWarning('草稿暂时无法保存，请保留当前页面。')}
    const previousFiles=savedAttachmentLists.get(chat);
    if(window.ReceiverDrafts?.writeAttachments&&previousFiles!==chat.files){
      try{
        const state=JSON.stringify({pending:chat.pending||null,files:chat.files});
        if(window.ReceiverDrafts.writeAttachments(nativeDraftId(chat.id),state))savedAttachmentLists.set(chat,chat.files)
      }catch{/* IndexedDB still saves attachments. */}
    }
  }
  if(!storageReady)return;
  try{
    const {chats,modelCatalog,...metadata}=db;
    const old=readStoredObject(chatStorage.getItem(key));
    if(!Array.isArray(old?.chats))writeChatStorage(key,JSON.stringify({...metadata,chatStorage:2}))
  }catch{/* View metadata can be rebuilt without interrupting the composer. */}
  if(saveQueued)return;
  saveQueued=true;
  saveTail=saveTail.then(async()=>{
    saveQueued=false;
    let wrote=false;
    for(const chat of db.chats){
      if(cacheStubs.has(chat))continue;
      const parts=WorkbenchComponents.splitChat(chat,true),cache=JSON.stringify(parts.cache);
      const lastAccessedAt=accessedChats.get(chat)||chat.updated||0,pinned=!!db.pinnedThreads?.some(item=>item.thread===chat.thread);
      const fingerprint=JSON.stringify([parts.index,parts.local,parts.protectedChat,lastAccessedAt,pinned]);
      const previous=cacheSaves.get(chat);
      if(previous?.fingerprint===fingerprint&&previous.cache===cache)continue;
      try{
        if(!storageAvailable){
          if(parts.local){const {draft,...details}=chat;writeChatStorage(chatPrefix+chat.id,JSON.stringify(details))}
          cacheSaves.set(chat,{fingerprint,cache});continue
        }
        const saved=await chatStore.write(deviceScope,chat.id,parts,lastAccessedAt,pinned,previous?.cache!==cache);
        if(saved){cacheSaves.set(chat,{fingerprint,cache});wrote=true}
        else cacheSaves.set(chat,{fingerprint,cache:previous?.cache})
      }catch{
        if(parts.protectedChat)storageWarning('未发送的消息或附件暂时无法保存，请保留当前页面。')
      }
    }
    if(wrote)await chatStore.evict(protectCachedChats()).catch(()=>{})
  }).catch(()=>{})
}
const separator=$('side-resize');
function setSidebarWidth(value){
  const max=Math.max(240,Math.min(520,innerWidth-240));
  const width=Math.min(max,Math.max(240,Number.isFinite(value)?value:252));
  document.documentElement.style.setProperty('--rail',width+'px');
  separator.setAttribute('aria-valuemin','240');separator.setAttribute('aria-valuemax',String(max));
  separator.setAttribute('aria-valuenow',String(width));
  return width
}
setSidebarWidth(db.sidebarWidth);
window.addEventListener('resize',()=>setSidebarWidth(db.sidebarWidth));
function enablePaneDrag(handle,direction,resize,commit,cancel){
  let drag=null;
  function widthAt(e){
    if(e.pointerType==='mouse')return direction===1?e.clientX-$('side').getBoundingClientRect().left:innerWidth-e.clientX;
    return drag.width+direction*(e.clientX-drag.x)
  }
  handle.onpointerdown=e=>{
    if(e.button!==0||drag)return;
    drag={pointer:e.pointerId,x:e.clientX,width:Number(handle.getAttribute('aria-valuenow'))};
    handle.setPointerCapture(e.pointerId);
    if(handle===separator)$('layout').classList.add('resizing-side')
  };
  handle.onpointermove=e=>{
    if(e.pointerId===drag?.pointer)resize(widthAt(e))
  };
  handle.onpointerup=e=>{
    if(e.pointerId!==drag?.pointer)return;
    const width=resize(widthAt(e));
    drag=null;commit(width);handle.releasePointerCapture(e.pointerId)
  };
  handle.onlostpointercapture=()=>{
    if(drag){drag=null;cancel()}
    if(handle===separator)$('layout').classList.remove('resizing-side')
  }
}
enablePaneDrag(separator,1,setSidebarWidth,width=>{db.sidebarWidth=width;save()},()=>setSidebarWidth(db.sidebarWidth));
separator.onkeydown=e=>{
  const current=Number(separator.getAttribute('aria-valuenow'));
  const widths={Home:240,End:520,ArrowLeft:current-8,ArrowRight:current+8};
  if(!(e.key in widths))return;e.preventDefault();db.sidebarWidth=setSidebarWidth(widths[e.key]);save()
};
function element(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e}
function icon(name){const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),use=document.createElementNS(ns,'use');use.setAttribute('href','/icons.svg#'+name);svg.setAttribute('aria-hidden','true');svg.append(use);return svg}
for(const e of document.querySelectorAll('[data-icon]'))e.prepend(icon(e.dataset.icon));
function btn(label,name,run,cls='icon'){const b=element('button',cls);b.type='button';b.title=label;b.setAttribute('aria-label',label);b.append(icon(name));b.onclick=run;return b}
function row(label,name,run,note){const b=btn(label,name,run,'modal-row');b.append(element('span','',label));if(note)b.append(element('small','',note));return b}
let timer;function toast(text){$('toast').textContent=text;$('toast').hidden=false;clearTimeout(timer);timer=setTimeout(()=>$('toast').hidden=true,1900)}
function theme(){
  const selected=db.theme==='system'?(dark.matches?'dark':'light'):db.theme;
  document.documentElement.dataset.theme=selected;
  document.querySelector('meta[name="theme-color"]').content=selected==='dark'?'#1f1a1e':'#f9f9f9'
}
dark.addEventListener('change',theme);
function projectDirectoryKey(path){
  const canonical=isWindowsRoot(path)||path.startsWith('//')?path.replaceAll('\\','/').toLowerCase():path;
  return canonical.replace(/\/+$/,'')||'/'
}
function hostProject(path,id){
  const projects=db.hostProjects||[];
  if(id)return projects.find(p=>p.id===id);
  if(!path)return null;
  const key=projectDirectoryKey(path);
  const matches=projects.filter(p=>p.roots.some(root=>projectDirectoryKey(root)===key));
  return matches.length===1?matches[0]:null
}
function isProjectPath(value){return /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(value)}
function projectFolder(path){return path?.split(/[\\/]/).filter(Boolean).at(-1)}
function wslDistribution(roots){
  let name=null;
  for(const root of roots){
    const match=/^[/\\]{2}(?:wsl\$|wsl\.localhost)[/\\]([^/\\]+)(?:[/\\]|$)/i.exec(root);
    if(!match||name&&name.toLowerCase()!==match[1].toLowerCase())return null;
    name??=match[1]
  }
  return name
}
function projectName(path,id){
  const project=hostProject(path,id);
  const folder=projectFolder(path)||'default-workspace';
  return project?.name?(project.roots.length>1?project.name+' · '+folder:project.name):folder
}
async function fetchProjectPage(projectId,page){
  const byPath=isProjectPath(projectId),field=byPath?'projectCwd':'projectId';
  const result=await threadApi(page.global?{cursor:page.cursor}:{[field]:projectId,cursor:page.cursor});
  const belongs=item=>byPath?item.cwd===projectId&&!item.projectId:item.projectId===projectId;
  if(!Array.isArray(result.items))throw Error('主机会话目录格式无效');
  const global=!Object.hasOwn(result,field);
  if(!global&&(result[field]!==projectId||!result.items.every(belongs)))throw Error('主机返回的项目不匹配');
  if(result.cursor&&result.cursor===page.cursor)throw Error('主机返回了重复的目录游标');
  return {items:result.items.filter(belongs),global,cursor:result.cursor,more:!!result.cursor}
}
const pendingProjectLoads=new Set();
async function loadProjectPage(projectId){
  if(firstDirectoryRequest)try{await firstDirectoryRequest}catch{return}
  const page=projectPages.get(projectId)||{cursor:null,more:true,busy:false,count:0};
  if(page.busy||!page.more)return;
  page.busy=true;projectPages.set(projectId,page);renderSidebarHistory();
  const load=fetchProjectPage(projectId,page);pendingProjectLoads.add(load);
  try{
    const {items,...state}=await load;
    if(projectPages.get(projectId)!==page)return;
    const index=new Map((db.hostIndex||[]).map(item=>[item.thread,item]));
    for(const item of items)index.set(item.thread,item);
    Object.assign(page,state);page.count++;
    (db.projectPageCounts??={})[projectId]=page.count;
    db.hostIndex=[...index.values()];syncSideTitles(items);save()
  }catch(e){toast(e.message)}
  finally{pendingProjectLoads.delete(load);page.busy=false;renderSidebarHistory()}
}
const sidebarHistory=document.querySelector('#side .history');
const sidebarScrollKey='codex-sidebar-scroll';
let restoreSidebarScroll=true;
function restoreSidebarPosition(){
  if(!restoreSidebarScroll||!sidebarHistory.clientHeight||!$('list').childElementCount)return;
  sidebarHistory.scrollTop=Number(pageStorage.getItem(sidebarScrollKey))||0;
  restoreSidebarScroll=false
}
window.addEventListener('pagehide',()=>{
  if(sidebarHistory.clientHeight)pageStorage.setItem(sidebarScrollKey,String(sidebarHistory.scrollTop))
});
sidebarHistory.addEventListener('scroll',()=>{
  if(!restoreSidebarScroll&&sidebarHistory.clientHeight)
    pageStorage.setItem(sidebarScrollKey,String(sidebarHistory.scrollTop))
},{passive:true});
new ResizeObserver(restoreSidebarPosition).observe(sidebarHistory);
function localWaitLabel(chat){
  if(chat?.pending){
    const questions=Object.values(chat.inputRequests||{}).flat();
    if(questions.some(q=>q?.commandReview||q?.fileReview))return '等待审批';
    if(questions.length)return '等待回复';
    return null
  }
  return chat?.activeTurn?chat.externalWait:null
}
const turnSyncClock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
function markTurnSync(chat,state){
  chat.connectionSync=state;
  if(state==='synced')chat.lastSyncAt=Date.now()
}
function turnStatusText(chat,detail=''){
  const wait=localWaitLabel(chat);
  const label=!navigator.onLine||chat.connectionSync==='offline'?'离线待恢复':
    wait==='等待审批'?'等待审批':wait||((chat.connectionSync==='catchup'||chat.pending&&!chat.turn)?'正在补齐事件':'主机运行中');
  const time=chat.lastSyncAt?'最后同步 '+turnSyncClock.format(chat.lastSyncAt):'等待首次同步';
  return [label,label==='主机运行中'&&detail,time].filter(Boolean).join(' · ')
}
function sessionStatus(local,item){
  const activity=sessionActivityLabel(local,item);
  if(activity==='等待审批'||activity==='需要用户输入')return ['waiting',activity];
  if(activity==='进行中')return ['running',activity];
  const last=local?.messages?.findLast(row=>['assistant','status','user'].includes(row.role));
  const unread=activity==='未读',suffix=unread?'，未读':'';
  if(local?.receiptUnknown)return ['idle','提交状态待确认'];
  if(local?.error||last?.status==='failed')return ['failed','执行失败'+suffix];
  if(last?.interrupted||last?.status==='interrupted')return ['stopped','已停止'+suffix];
  if(unread)return ['unread','已完成，未读'];
  if(last?.role==='assistant')return ['done','已完成，已读'];
  return ['idle','空闲']
}
function sessionStatusDot(state,label,className){
  const dot=element('span','session-status-dot '+className);
  dot.dataset.status=state;dot.title=label;dot.setAttribute('aria-hidden','true');
  return dot
}
let suppressedSidebarClick;
function bindSidebarMenu(button,chat){
  let press;
  function cancel(){
    clearTimeout(press?.timer);press=null
  }
  function open(){
    if(!button.isConnected||menuAnchor===button)return;
    button.focus({preventScroll:true});options(chat,button);
    const dot=button.querySelector('.sidebar-session-dot'),status=element('p','sidebar-menu-status');
    status.append(dot.cloneNode(),document.createTextNode(dot.title));
    $('dialog-body').prepend(status)
  }
  button.oncontextmenu=event=>{
    event.preventDefault();
    if(press||event.pointerType==='touch')suppressedSidebarClick=button;
    cancel();open()
  };
  button.onkeydown=event=>{
    if(event.key!=='ContextMenu'&&!(event.shiftKey&&event.key==='F10'))return;
    event.preventDefault();open()
  };
  button.onpointerdown=event=>{
    suppressedSidebarClick=null;
    if(event.pointerType!=='touch'||!event.isPrimary)return;
    cancel();
    press={id:event.pointerId,x:event.clientX,y:event.clientY,timer:setTimeout(()=>{
      if(!button.isConnected)return;
      suppressedSidebarClick=button;open()
    },500)}
  };
  button.onpointermove=event=>{
    if(press?.id===event.pointerId&&Math.hypot(event.clientX-press.x,event.clientY-press.y)>10)cancel()
  };
  button.onpointerup=button.onpointercancel=button.onlostpointercapture=cancel
}
function sidebarChatButton(title,local,item,activate){
  const chat=local||item,button=element('button','agent-session');
  const [state,label]=sessionStatus(local,item),dot=sessionStatusDot(state,label,'sidebar-session-dot');
  const name=[title,devicePath?sessionAgentIdentity(chat).name:null,label].filter(Boolean).join('，');
  button.title=name;button.setAttribute('aria-label',name);
  button.setAttribute('aria-description','长按、右键或按 Shift+F10 打开聊天选项');
  button.append(element('span','sidebar-chat-title',title));
  if(devicePath)button.append(sessionAgentBadge(chat));
  button.append(dot);button.onclick=activate;bindSidebarMenu(button,chat);
  return button
}
let sidebarAgentFilter='all';
const sidebarFilter=$('sidebar-agent-filter');
for(const button of sidebarFilter.querySelectorAll('button')){
  button.onclick=()=>{
    sidebarAgentFilter=button.dataset.agent;
    renderSidebarHistory()
  }
}
const expandedProjects=new Set();
const projectPreviewSize=5;
function renderSidebarHistory(){
  const list=$('list'),focused=document.activeElement;
  sidebarFilter.hidden=!devicePath||agyAvailable!==true;
  const filter=sidebarFilter.hidden?'all':sidebarAgentFilter;
  for(const button of sidebarFilter.querySelectorAll('button'))
    button.setAttribute('aria-pressed',String(button.dataset.agent===filter));
  $('directory-next').hidden=filter==='antigravity'||!db.directoryCursor;
  const focusedGroup=list.contains(focused)?focused.closest('.group-head')?.dataset.groupKey:null;
  const focusNew=focused.classList.contains('group-new');
  list.replaceChildren();
  const pins=$('pins'),pinned=filter==='antigravity'?[]:db.pinnedThreads||[],pinIds=new Set(pinned.map(item=>item.thread));
  pins.hidden=!pinned.length;pins.replaceChildren();
  if(pinned.length)pins.append(element('div','section-label','已置顶'));
  for(const item of pinned){
    const local=db.chats.find(c=>c.thread===item.thread),wrap=element('div','history-row'+(local===current()?' active':''));
    wrap.append(sidebarChatButton(local?.title||item.title,local,item,()=>loadRemoteChat(item)));pins.append(wrap)
  }
  const groups=new Map(),seen=new Set(),agySeen=new Set(),folded=new Set(db.foldedProjects||[]);
  const add=(path,item)=>{if(!groups.has(path))groups.set(path,[]);groups.get(path).push(item)};
  const projectsByKey=new Map();
  for(const project of db.hostProjects||[]){
    if(!project.id){for(const path of project.roots)groups.set(path,[]);continue}
    projectsByKey.set(project.id,project);groups.set(project.id,[])
  }
  const paths=new Map();
  function groupKey(c){
    const project=hostProject(c.cwd,c.projectId);
    if(project?.id)return project.id;
    if(!c.cwd)return '';
    const key=projectDirectoryKey(c.cwd);
    if(!paths.has(key))paths.set(key,project?.roots.find(root=>projectDirectoryKey(root)===key)||c.cwd);
    return paths.get(key)
  }
  for(const cwd of db.agyWorkspacePaths||[]){
    const key=groupKey({cwd});
    if(!groups.has(key))groups.set(key,[])
  }
  for(const c of db.chats){
    if(c.thread)seen.add(c.thread);
    if(c.agySession)agySeen.add(c.agySession);
    for(const side of c.sideChats||(c.sideChat?[c.sideChat]:[]))if(side.thread)seen.add(side.thread);
    if(c.archived||pinIds.has(c.thread)||(filter!=='all'&&isAntigravity(c)!==(filter==='antigravity')))continue;
    if(hasStartedSession(c))add(groupKey(c),{local:c,title:c.title,updated:c.updated});
    else if(c!==current()&&(c.draft?.trim()||c.files?.length)){
      const preview=c.draft.trim().split('\n')[0].slice(0,60)||attachmentTitle(c.files[0]);
      add(groupKey(c),{local:c,title:'草稿 · '+preview,updated:c.updated})
    }
  }
  if(filter!=='antigravity')for(const item of db.hostIndex||[])if(!seen.has(item.thread)&&!pinIds.has(item.thread))add(groupKey(item),{remote:item,title:item.title,updated:item.updated*1000});
  if(filter!=='codex')for(const item of agyHostActivity){
    if(item.session&&!agySeen.has(item.session))add(groupKey(item),{remote:item,title:item.title,updated:Date.now()})
  }
  const directoryItems=new Map((db.hostIndex||[]).map(item=>[item.thread,item]));
  const activeGroup=current()&&groupKey(current());
  if(activeGroup&&!groups.has(activeGroup))groups.set(activeGroup,[]);
  const recent=groups.get('');
  groups.delete('');
  if(recent?.length)groups.set('',recent);
  for(const [path,items] of groups){
    const group=element('div','project-group'),project=projectsByKey.get(path);
    if(path){
      const head=element('div','group-head'),toggle=element('button','project-row');
      head.dataset.groupKey=path;
      const title=project?.name||projectName(path);
      toggle.append(icon(folded.has(path)?'folder-closed':'folder-open'),element('span','',title));
      const distribution=wslDistribution(project?.roots||[path]);
      if(distribution){
        const label=element('small','project-environment',distribution);
        label.title='WSL · '+distribution;toggle.append(label)
      }
      toggle.title=project?.roots.join('\n')||path||title;toggle.setAttribute('aria-expanded',String(!folded.has(path)));
      toggle.onclick=()=>{
        if(folded.has(path)){
          folded.delete(path);
          if(agyAvailable)for(const cwd of project?.roots||[path])void discoverAgyChats(cwd)
        }else{
          folded.add(path);expandedProjects.delete(path)
        }
        db.foldedProjects=[...folded];save();renderSidebarHistory()
      };
      head.append(toggle);
      if(!project||project.roots.length)head.append(btn('在 '+title+' 中新建任务','square-pen',()=>{
        const cwd=current()?.cwd;
        const root=project?(projectRootFor(cwd,project.roots)||project.roots[0]):path;
        start(root||null,project?.id||null)
      },'icon group-new'));
      group.append(head)
    }else{
      group.classList.add('recent-chats');group.append(element('div','section-label','最近'))
    }
    list.append(group);
    if(path&&folded.has(path))continue;
    items.sort((a,b)=>b.updated-a.updated);
    const all=expandedProjects.has(path);
    const visible=all?items:items.slice(0,projectPreviewSize);
    if(!all){
      const active=items.find(item=>item.local===current());
      if(active&&!visible.includes(active))visible[projectPreviewSize-1]=active;
    }
    for(const item of visible){
      const wrap=element('div','history-row'+(item.local===current()?' active':''));
      const pick=sidebarChatButton(item.title,item.local,item.remote||directoryItems.get(item.local?.thread),
        ()=>item.local?openCachedChat(item.local):openActivityChat(item.remote));
      pick.dataset.thread=item.local?.thread||item.remote?.thread||'';
      wrap.append(pick);group.append(wrap)
    }
    const sources=project?[path,...project.roots.filter(root=>hostProject(root)?.id===project.id)]:isProjectPath(path)?[path]:[];
    const remaining=filter==='antigravity'?[]:sources.filter(source=>projectPages.get(source)?.more??!!db.directoryCursor);
    const canLoad=remaining.length>0,loading=remaining.some(source=>projectPages.get(source)?.busy);
    const loadRemaining=async sources=>{for(const source of sources)await loadProjectPage(source)};
    if(items.length>projectPreviewSize||canLoad||(all&&filter!=='antigravity')){
      const more=element('button','project-more',all?'收起':'展开显示');
      more.setAttribute('aria-expanded',String(all));
      more.onclick=()=>{if(all)expandedProjects.delete(path);else expandedProjects.add(path);renderSidebarHistory();if(!all)void loadRemaining(remaining.filter(source=>!projectPages.has(source)))};
      group.append(more);
      if(all&&canLoad){
        const next=element('button','project-more',loading?'正在读取…':'加载更早的项目聊天');
        next.disabled=loading;next.onclick=()=>loadRemaining(remaining);group.append(next)
      }
    }
  }
  restoreSidebarPosition();
  renderWorkspaceSwitcher();
  if(focusedGroup){
    const head=list.querySelector('.group-head[data-group-key="'+CSS.escape(focusedGroup)+'"]');
    const button=head?.querySelector(focusNew?'.group-new':'.project-row');
    button?.focus({preventScroll:true})
  }
}
async function loadRemoteChat(item){
  await openCachedChat(materializeWorkspaceChat(item))
}
function materializeWorkspaceChat(item){
  const existing=db.chats.find(c=>c===item||matchesActivityChat(c,item));
  if(existing){
    if(item.shared)existing.shared=true;
    if(item.archived)existing.archived=true;
    return existing
  }
  const chat={...newChat(),title:item.title||'聊天',cwd:item.cwd,projectId:item.projectId,
    updated:item.updated*1000||Date.now(),shared:item.shared===true,archived:item.archived===true,
    ...(isAntigravity(item)?{harness:'antigravity',agySession:item.session,historyMissing:!!(item.session||item.id)}:
      {thread:item.thread,historyMissing:true})};
  db.chats.push(chat);
  return chat
}
let selectionRevision=0;
const historyRefreshes=new WeakMap(),historyLoadErrors=new WeakMap();
const runningAgyHistory=new WeakSet();
const agyHistoryTimers=new WeakMap(),agyQueueRequests=new WeakMap(),agyQueueViews=new WeakMap();
function showHistoryLoad(c){
  const box=$('history-load');box.hidden=!c.historyMissing;
  if(box.hidden)return;
  const error=historyLoadErrors.get(c);
  box.firstElementChild.textContent=error?'读取失败：'+error:('正在读取 '+receiverName+' 上的聊天记录…');
  box.lastElementChild.hidden=!error
}
$('history-load').lastElementChild.onclick=()=>retryChatHistory(current());
function retryChatHistory(c){return isAntigravity(c)?refreshAgyHistory(c):refreshCurrentHistory(c)}
function retryVisibleHistory(){
  const c=current();
  if(!document.hidden&&c&&historyLoadErrors.has(c))void retryChatHistory(c)
}
window.addEventListener('online',retryVisibleHistory);
document.addEventListener('visibilitychange',retryVisibleHistory);
let cachedOpenSequence=0;
async function openCachedChat(c,restore=false){
  const request=++cachedOpenSequence,revision=selectionRevision;
  accessedChats.set(c,Date.now());
  if(cacheStubs.has(c))await hydrateChat(c);
  if(request!==cachedOpenSequence||revision!==selectionRevision)return;
  resumeAgyActivity(c);
  select(c,restore);
  if(await retryChatHistory(c)&&current()===c&&chatViewVisible($('scroller')))markSessionViewed(c)
}
async function refreshAgyHistory(c,quiet=false){
  if(!c.agySession||c.agySessionPrecreated||c.pending||historyRefreshes.has(c))return;
  const rows=c.messages;
  historyRefreshes.set(c,true);historyLoadErrors.delete(c);
  c.historyMissing=!c.messages.length;
  if(current()===c)showHistoryLoad(c);
  if(visibleSideChat?.chat===c)visibleSideChat.sync();
  try{
    const result=await agyRequest('history',{session:c.agySession});
    markTurnSync(c,'synced');
    let advance=false;
    if(!c.pending&&c.messages===rows){
      if(result.messages.length)c.messages=mergeAgyHistory(c.messages,result.messages.map(row=>
        row.role==='user'&&row.images?.some(isLargeInlineImage)?{...row,hostImageCache:true}:row));
      if(result.running===true)runningAgyHistory.add(c);
      else{
        runningAgyHistory.delete(c);
        advance=result.running===false&&c.agyQueueWaitingForHost;
        if(advance)delete c.agyQueueWaitingForHost
      }
    }
    delete c.historyMissing;save();
    if(current()===c)messages(false)
    if(advance)startNextAgyQueued(c);
  }catch(error){
    if(c.historyMissing)historyLoadErrors.set(c,error.message);
    else if(!quiet&&current()===c)toast(error.message)
  }finally{
    historyRefreshes.delete(c);
    if(current()===c){showHistoryLoad(c);updateSendControls()}
    if(visibleSideChat?.chat===c){visibleSideChat.sync();renderWorkbench()}
    renderSidebarHistory();renderActivity()
  }
}
function applyHostTurn(c,data){
  markTurnSync(c,'synced');
  if(Object.hasOwn(data,'usage'))c.usage=data.usage;
  if(Object.hasOwn(data,'goal'))c.goal=data.goal;
  if(Object.hasOwn(data,'threadServiceTier'))c.threadServiceTier=data.threadServiceTier;
  c.pending=data.pending||null;
  c.turn=data.turn||null;
  c.activeTurn=c.pending?null:data.activeTurn||null;
  c.externalWait=c.activeTurn?hostWaitLabel(data.activeFlags):null;
  if(c.pending&&c.selectedForNext)c.selectionDuringTurn=c.pending
}
async function checkHostReceipt(c){
  const body=modal('主机上的最近一轮'),status=element('p','quiet','正在读取主机记录…');
  body.append(status);
  try{
    const data=await threadApi({thread:c.thread,shared:true},AbortSignal.timeout(30000));
    if(!body.contains(status)||c!==current()||!$('dialog').open)return;
    const input=data.messages.findLast(m=>m.role==='user');
    status.textContent=input?'主机记录的最近一条用户消息':'主机尚未返回用户消息';
    if(input){
      body.append(element('p','',input.text||'（附件消息）'));
      const replies=data.messages.slice(data.messages.indexOf(input)+1).filter(m=>m.role==='assistant'&&m.text);
      if(replies.length){
        body.append(element('p','quiet','主机回复'));
        for(const reply of replies)body.append(element('p','',reply.text))
      }else body.append(element('p','quiet',data.activeTurn?'主机正在处理这一轮。':'主机尚未返回这一轮的回复。'))
      if(input.turn)body.append(row('在聊天中打开主机记录','message-circle',()=>{
        if(c!==current()||!c.receiptUnknown||c.pending||c.thread!==data.thread)return;
        closeDialog();applyHistorySnapshot(c,data,true);void refreshCurrentHistory(c,true)
      }))
    }
  }catch{status.textContent='暂时无法读取主机记录。'}
  if(body.contains(status)&&c===current())body.append(row('重新读取','refresh-cw',()=>checkHostReceipt(c)))
}
function applyHistorySnapshot(c,data,reviewed=false){
  const loadedMessages=withKnownSteps(c,data.messages);
  const pane=$('scroller'),reading=loadedMessages!==c.messages&&!isAtLatestMessage(pane)&&firstVisibleMessage(pane);
  const oldRows=historyRender?.chat===c?historyRender.rows:[];
  const anchor=oldRows[reading?.index];
  delete c.historyMissing;historyLoadErrors.delete(c);showHistoryLoad(c);
  if(Object.hasOwn(data,'readState'))c.readState=data.readState;
  if(data.threadConfig)c.threadConfig=data.threadConfig;
  if(Object.hasOwn(data,'sectionId'))c.sectionId=data.sectionId;
  applyHostTurn(c,data);c.messages=loadedMessages;c.title=data.name||c.title;c.cwd=data.cwd;if(Object.hasOwn(data,'projectId'))c.projectId=data.projectId;
  if(reviewed){delete c.receiptUnknown;c.error=null}
  c.parent=data.parent||(reviewed?null:c.parent);
  save();renderSidebarHistory();renderProjectName(c);renderGoal(c);modelLabel(c);messages(false);
  if(anchor){
    const sameGroup=m=>m.role===anchor.role&&(!anchor.turn||m.turn===anchor.turn);
    const indices=[];
    historyRender.rows.forEach((m,i)=>{if(sameGroup(m))indices.push(i)});
    const exact=indices.filter(i=>anchor.text&&historyRender.rows[i].text===anchor.text);
    let index=indices.find(i=>anchor.id&&historyRender.rows[i].id===anchor.id)
      ??(exact.length===1?exact[0]:undefined);
    if(index===undefined&&anchor.turn){
      const ordinal=oldRows.slice(0,reading.index).filter(sameGroup).length;
      index=indices[ordinal]
    }
    const node=$('messages').children[index];
    if(node)pane.scrollTop+=node.getBoundingClientRect().top-pane.getBoundingClientRect().top-reading.inset
  }
  if(c.pending)void poll(c);else if(c.activeTurn)void followExternalTurn(c,selectionRevision)
}
async function refreshCurrentHistory(c,shared=c.shared===true){
  if(!c.thread||c.pending||c.activeTurn)return;
  const revision=selectionRevision,previousParent=c.parent,previousUpdated=c.updated,previousReceipt=c.receiptUnknown;
  if(historyRefreshes.get(c)?.revision===revision)return;
  const read={revision};
  historyRefreshes.set(c,read);
  const controller=new AbortController();
  const cancelRead=()=>controller.abort();
  const timeout=setTimeout(cancelRead,30000);
  document.addEventListener('chat-selected',cancelRead,{once:true});
  if(c.historyMissing){historyLoadErrors.delete(c);showHistoryLoad(c)}
  try{
    const data=await threadApi({thread:c.thread,shared,opening:c.historyMissing||undefined},controller.signal);
    if(historyRefreshes.get(c)!==read||revision!==selectionRevision||current()!==c||c.pending||c.parent!==previousParent||c.updated!==previousUpdated||c.receiptUnknown!==previousReceipt)return;
    applyHistorySnapshot(c,data);
    return true
  }catch(error){
    if(historyRefreshes.get(c)===read&&revision===selectionRevision&&current()===c){
      historyLoadErrors.set(c,controller.signal.aborted?'等待主机超时，请重试。':error.message);
      if(c.historyMissing)showHistoryLoad(c)
      else toast('主机刷新失败，显示上次读取的对话')
    }
    return false
  }
  finally{
    clearTimeout(timeout);document.removeEventListener('chat-selected',cancelRead);
    if(historyRefreshes.get(c)===read)historyRefreshes.delete(c)
  }
}
let threadWatch;
function syncThreadWatch(){
  const c=current();
  const thread=document.visibilityState==='visible'&&c&&!c.pending&&!c.historyMissing&&c.thread;
  if(threadWatch?.thread===thread)return;
  if(threadWatch){threadWatch.source.close();threadWatch=null}
  if(!thread||typeof EventSource!=='function')return;
  const source=new EventSource(devicePath+'/api/thread-events/'+thread);
  const watch=threadWatch={thread,source,ready:false};
  let queued=null,loading=false;
  source.addEventListener?.('text',event=>{
    if(threadWatch!==watch||current()!==c||c.pending)return;
    let packet;
    try{packet=JSON.parse(event.data)}catch{return}
    if(!Array.isArray(packet))return;
    const [turn,id,delta]=packet;
    if(typeof turn!=='string'||typeof id!=='string')return;
    if(delta===null)watch.preview={turn,id,text:''};
    else if(typeof delta==='string'&&watch.preview?.id===id&&!watch.preview.disconnected&&watch.preview.turn===turn){
      watch.preview.text+=delta
    }else return;
    if(!watch.frame)watch.frame=requestAnimationFrame(()=>{
      watch.frame=null;if(threadWatch===watch&&current()===c)messages(false)
    })
  });
  source.onerror=()=>{watch.ready=false;watch.lastChange=0;if(watch.preview)watch.preview.disconnected=true};
  source.onmessage=async e=>{
    if(threadWatch!==watch||!['READY','CHANGED'].includes(e.data))return;
    watch.ready=true;
    if(e.data==='CHANGED')watch.lastChange=Date.now();
    if(c.activeTurn){void followExternalTurn(c,selectionRevision,true);return}
    if(e.data==='READY'){
      // An activity probe on reconnect can take longer than a new change notice.
      while(threadWatch===watch&&!watch.lastChange&&historyRefreshes.has(c))await sleep(100);
      if(threadWatch!==watch||watch.lastChange)return;
      try{await inspectForegroundTurn()}catch{if(!watch.lastChange)watch.ready=false}
      return
    }
    queued=true;
    if(loading)return;
    loading=true;
    try{
      while(queued&&threadWatch===watch){
        if(historyRefreshes.has(c)){await new Promise(resolve=>setTimeout(resolve,100));continue}
        queued=false;
        if(await refreshCurrentHistory(c,true)===false)watch.ready=false
      }
    }catch{watch.ready=false}
    finally{loading=false}
  }
}
async function inspectForegroundTurn(){
  const c=current(),revision=selectionRevision;
    if(document.visibilityState!=='visible'||!c?.thread||c.pending||c.activeTurn||historyRefreshes.has(c))return;
    const response=await deviceFetch('/api/thread-activity/'+c.thread,{method:'POST'});
    if(!response.ok)throw Error();
    const snapshot=await response.json();
    if(document.visibilityState!=='visible'||current()!==c||selectionRevision!==revision||c.pending||c.activeTurn)return;
    const latest=c.messages.findLast(message=>message.turn)?.turn;
    const running=snapshot.turnStatus==='inProgress'&&!['idle','notLoaded','systemError'].includes(snapshot.state);
    if(snapshot.turn&&(snapshot.turn!==latest||running)){
      if(await refreshCurrentHistory(c,true)===false)throw Error('未能刷新会话')
    }
}
async function checkForegroundTurn(){
  let delay=12000;
  try{if(!threadWatch?.ready)await inspectForegroundTurn()}
  catch{delay=30000}
  finally{setTimeout(checkForegroundTurn,delay)}
}
const externalFollowers=new WeakMap();
async function followExternalTurn(c,revision,notify=false){
  const active=()=>current()===c&&selectionRevision===revision&&c.activeTurn&&!c.pending&&document.visibilityState==='visible';
  if(!active())return;
  const existing=externalFollowers.get(c);
  if(existing?.revision===revision){
    if(notify){existing.changed=true;existing.wake?.()}
    return
  }
  const follower={revision,changed:notify};
  externalFollowers.set(c,follower);
  let retry=0;
  try{
    while(active()){
      if(!follower.changed){
        const pushed=threadWatch?.ready&&Date.now()-threadWatch.lastChange<8000;
        const wait=retry||(pushed?8000:1200);
        await new Promise(resolve=>{
          const timer=setTimeout(resolve,wait);
          follower.wake=()=>{clearTimeout(timer);resolve()}
        });
        follower.wake=null
      }
      if(!active())break;
      follower.changed=false;
      try{
        const observedTurn=c.activeTurn;
        const data=await threadApi({thread:c.thread,shared:true});
        if(!active())break;
        if(c.activeTurn!==observedTurn)continue;
        c.messages=withKnownSteps(c,data.messages);applyHostTurn(c,data);c.parent=data.parent||c.parent;
        if(data.threadConfig)c.threadConfig=data.threadConfig;
        save();renderGoal(c);modelLabel(c);messages(false);retry=0;
        if(c.pending)void poll(c)
      }catch{
        if(active()){markTurnSync(c,'offline');messages(false)}
        if(!retry&&active()&&!recoveryPending)void recoverWorkbenchConnection();
        retry=Math.min((retry||1200)*2,15000)
      }
    }
  }finally{if(externalFollowers.get(c)===follower)externalFollowers.delete(c)}
}
function fitEditor(box){
  box.style.height='auto';box.style.height=Math.min(180,box.scrollHeight)+'px'
}
function fitPrompt(){fitEditor($('prompt'))}
let promptWidth;
new ResizeObserver(([entry])=>{
  if(entry.contentRect.width===promptWidth)return;
  promptWidth=entry.contentRect.width;fitPrompt()
}).observe($('prompt'));
document.fonts?.addEventListener('loadingdone',fitPrompt);
function resize(){fitPrompt();updateSendControls()}
function composerAction(chat,hasInput,externalTurn=chat.activeTurn){
  const agy=isAntigravity(chat),turn=chat.pending?chat.turn:externalTurn;
  const running=agy?agyRunning(chat):!!(chat.pending||turn);
  const ready=!!turn&&chat.stopping!==turn&&(!agy||!!chat.pending);
  if(!running)return {running,label:'发送消息',enabled:hasInput};
  if(!hasInput)return {running,stop:true,label:'停止当前任务',enabled:ready};
  if(agy)return {running,queue:true,label:'排队发送',enabled:true};
  return {running,label:'插话',enabled:ready}
}
function updateSendControls(){const box=$('prompt'),send=$('send'),c=current();
  const action=composerAction(c,!!(box.value.trim()||c.files.length));
  const {running,stop,queue}=action;
  updatePermissionLabel(c);
  const savingGoal=savingGoals.has(c);
  $('plan-mode').disabled=running||savingGoal;
  for(const control of [$('attach-menu'),$('model-picker'),$('sandbox-label').parentElement])control.disabled=savingGoal;
  send.disabled=c.historyMissing||savingGoal||!$('receiver-setup').hidden||
    !action.enabled||(!stop&&(readingFiles.has(c)||!!c.steering));
  send.title=c.historyMissing?'读取聊天记录后可发送':queue?'当前轮结束后发送下一条消息':!$('receiver-setup').hidden?'请先完成设备授权':action.label;
  send.setAttribute('aria-label',action.label);
  renderAgyQueue(c,$('agy-queue'),box);
  send.classList.toggle('is-stop',stop);
  send.type=stop?'button':'submit';window.updateVoiceControl?.()}
function goalLabel(status){
  return ({active:'进行中的目标',paused:'已暂停的目标',blocked:'目标已停滞',usageLimited:'目标使用受限',budgetLimited:'目标受限',complete:'已达成目标'})[status]||'目标'
}
let goalClock;
const goalTokenFormat=new Intl.NumberFormat('zh-CN',{notation:'compact',maximumFractionDigits:1});
function updateGoalCounter(goal){
  if(!goal?.objective)return;
  if(['active','budgetLimited'].includes(goal.status)&&Number.isFinite(goal.tokenBudget)&&Number.isFinite(goal.tokensUsed)){
    $('goal-time').textContent=goalTokenFormat.format(goal.tokensUsed)+' / '+goalTokenFormat.format(goal.tokenBudget);
    return
  }
  const elapsed=goal.status==='active'&&Number.isFinite(goal.updatedAt)?Date.now()/1000-goal.updatedAt:0;
  const seconds=Math.max(0,Math.floor(goal.timeUsedSeconds+elapsed)),hours=Math.floor(seconds/3600),minutes=Math.floor(seconds/60)%60;
  $('goal-time').textContent=Number.isFinite(seconds)?[hours?hours+'h':'',hours||minutes?minutes+'m':'',seconds%60||!seconds?seconds%60+'s':''].filter(Boolean).join(' '):''
}
function renderGoal(c){
  const goal=c.goal,card=$('goal-card');card.hidden=!goal?.objective;
  clearInterval(goalClock);
  if(card.hidden)return;
  $('goal-status').textContent=goalLabel(goal.status);$('goal-objective').textContent=goal.objective;
  updateGoalCounter(goal);
  if(goal.status==='active'&&!Number.isFinite(goal.tokenBudget)&&Number.isFinite(goal.updatedAt)&&!document.hidden){
    goalClock=setInterval(()=>updateGoalCounter(current().goal),1000)
  }
  $('goal-actions').hidden=c.archived||!c.thread||!Number.isFinite(goal.createdAt);
  const toggle=$('goal-toggle'),paused=goal.status==='paused';
  toggle.hidden=!paused&&goal.status!=='active';toggle.title=paused?'继续目标':'暂停目标';
  toggle.setAttribute('aria-label',toggle.title);toggle.replaceChildren(icon(paused?'play':'pause'))
}
document.addEventListener('visibilitychange',()=>renderGoal(current()));
function goalDialog(action){
  const c=current(),g=c.goal;if(!g)return;
  const body=modal(goalLabel(g.status));body.append(element('p','goal-full',g.objective));
  if(Number.isFinite(g.tokensUsed))body.append(element('p','quiet','已用 '+g.tokensUsed.toLocaleString()+' tokens'));
  if(Number.isFinite(g.tokenBudget))body.append(element('p','quiet','预算 '+g.tokenBudget.toLocaleString()+' tokens'));
  if(c.archived||!c.thread||!Number.isFinite(g.createdAt))return;
  const feedback=element('p','quiet');feedback.setAttribute('role','status');
  const submit=async update=>{
    const controls=[...body.querySelectorAll('button,textarea')];
    controls.forEach(control=>control.disabled=true);feedback.textContent='正在保存到主机…';
    try{
      const res=await deviceFetch('/api/thread-goal',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
        thread:c.thread,expected:{objective:g.objective,status:g.status,createdAt:g.createdAt},...update})});
      const data=await res.json();
      if(Object.hasOwn(data,'goal')){c.goal=data.goal;save();if(current()===c)renderGoal(c)}
      if(!res.ok)throw Error(data.error||'主机未确认修改');
      if(body.contains(feedback))closeDialog()
    }catch(e){feedback.textContent=e.message;controls.forEach(control=>control.disabled=false)}
  };
  function edit(){
    const field=element('textarea','field');field.value=g.objective;field.setAttribute('aria-label','目标内容');
    body.replaceChildren(field,row('保存目标','square-pen',()=>{if(field.value.trim())void submit({objective:field.value})}),feedback);field.focus()
  }
  if(action==='edit'){edit();return}
  if(action==='clear'){
    body.append(row('确认清除目标','x',()=>submit({clear:true})),row('取消','corner-down-left',closeDialog),feedback);return
  }
  if(action==='toggle'){
    body.append(feedback);if(g.status==='active'||g.status==='paused')void submit({status:g.status==='active'?'paused':'active'});return
  }
  body.append(row('编辑目标','square-pen',edit));
  if(g.status==='active')body.append(row('暂停目标','pause',()=>submit({status:'paused'})));
  if(g.status==='paused')body.append(row('继续目标','play',()=>submit({status:'active'})));
  body.append(feedback)
};
$('goal-details').onclick=()=>goalDialog();
$('goal-edit').onclick=()=>goalDialog('edit');
$('goal-clear').onclick=()=>goalDialog('clear');
$('goal-toggle').onclick=()=>goalDialog('toggle');
function enableGoalComposer(c=current(),field=promptBox){
  if(isAntigravity(c)){toast('当前助手未提供持续目标');return false}
  if(c.archived||c.pending||c.activeTurn||savingGoals.has(c)){toast('请在当前任务结束后设置目标');return false}
  c.goalMode=true;c.collaborationMode='default';
  closeDialog();save();syncChatComposer(c);field.focus();return true
}
function exitGoalComposer(c=current(),field=promptBox){
  if(savingGoals.has(c))return;
  delete c.goalMode;closeDialog();save();syncChatComposer(c);field.focus()
}
$('goal-mode').onclick=()=>exitGoalComposer();
function submitGoal(c,objective,permissionTrigger){
  const draft=c.draft,previous=c.goal;
  if(!objective||savingGoals.has(c))return;
  if(c.pending||c.activeTurn){toast('请在当前任务结束后设置目标');return}
  if(c.files.length||readingFiles.has(c)){toast('请先移除附件，再设置目标');return}
  const expected=previous?{objective:previous.objective,status:previous.status,createdAt:previous.createdAt}:null;
  const options={thread:c.thread||null,cwd:c.cwd||null,projectId:c.projectId||null,
    sandbox:chatPermissionMode(c),approvalPolicy:c.approvalPolicy||'never',...turnModelOptions(c),expected,objective,activate:true};
  const signature=JSON.stringify(options);
  const valid=()=>composerChatVisible(c)&&c.draft===draft&&c.goalMode&&!c.archived&&!c.pending&&!c.activeTurn&&!c.files.length;
  async function activate(){
    if(!valid()||savingGoals.has(c))return;
    savingGoals.add(c);syncChatComposer(c);
    try{
      const response=await deviceFetch('/api/capabilities');
      if(!response.ok)throw Error('无法读取主机支持的聊天模式');
      if(!(await response.json()).goalMode)throw Error('当前主机连接不支持设置目标。草稿已保留。');
      if(!valid())return;
      if(await nativePermissions()&&!supportsNativePermission(c)){if(valid())void permissionView(true,c,permissionTrigger);return}
      if(!valid())return;
      if(c.goalRequest?.signature!==signature)c.goalRequest={id:crypto.randomUUID(),signature};
      save();
      const result=await deviceFetch('/api/thread-goal',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...options,id:c.goalRequest.id}),signal:AbortSignal.timeout(30000)});
      const data=await result.json();
      if(!result.ok){
        if(Object.hasOwn(data,'goal')){c.goal=data.goal;delete c.goalRequest;save()}
        throw Error(data.error||'无法设置目标')
      }
      if(!data.thread||!data.goal?.objective)throw Error('主机未确认目标。请重试。');
      if(!c.thread&&!c.messages.length)c.title=objective.slice(0,45);
      c.thread=data.thread;c.cwd=data.cwd||c.cwd;c.shared=true;c.goal=data.goal;c.updated=Date.now();
      if(c.draft===draft)c.draft='';
      delete c.goalMode;
      delete c.goalRequest;save();renderSidebarHistory();
      if(current()===c){composer();messages(false);syncThreadWatch();void refreshCurrentHistory(c,true)}
      else if(composerChatVisible(c)){renderWorkbench();void visibleSideChat.refreshHistory()}
    }catch(error){if(composerChatVisible(c))toast(error.message||'无法设置目标')}
    finally{savingGoals.delete(c);syncChatComposer(c)}
  }
  if(previous&&previous.status!=='complete'){
    const body=modal('替换当前目标吗？');
    body.append(element('p','','这会保留聊天，但会用你当前在输入框中的文本替换已保存的目标'),
      element('p','goal-full',objective),
      row('替换目标','goal-target',()=>{closeDialog();void activate()}),row('取消','x',closeDialog))
  }else void activate()
}
function appendUserImages(container,images,imagePaths,chat=current(),owner=chat){
  for(const [i,url] of (images||[]).entries()){
    const path=imagePaths?.[i];
    container.append(attachmentImage(url,'图片附件',path?()=>openUploadedFile(chat,owner,path):undefined))
  }
}
function attachmentImage(url,name='图片附件',openOriginal?:()=>void){
  const img=element('img','attachment-image');img.src=url;img.alt=name;
  const trigger=element('button','attachment-preview');trigger.type='button';
  trigger.setAttribute('aria-label','查看'+name);trigger.setAttribute('aria-haspopup','dialog');trigger.append(img);
  trigger.onclick=()=>openAttachmentPreview(url,name,openOriginal);
  return trigger
}
function openAttachmentPreview(url: string,name: string,openOriginal?:()=>void){
    const body=modal(name),dialog=$('dialog');dialog.classList.add('image-viewer');
    const viewport=element('div','image-viewport'),full=element('img');
    full.alt=name;full.src=url;viewport.append(full);
    const zoom=element('button','image-zoom','原始尺寸');zoom.type='button';zoom.setAttribute('aria-pressed','false');
    function toggleSize(event){
      const before=full.getBoundingClientRect();
      const pointed=event.currentTarget===full;
      const x=pointed?event.clientX-before.left:before.width/2;
      const y=pointed?event.clientY-before.top:before.height/2;
      const original=viewport.classList.toggle('original-size');
      zoom.setAttribute('aria-pressed',String(original));zoom.textContent=original?'适应窗口':'原始尺寸';
      if(!original||!before.width||!before.height){viewport.scrollTo(0,0);return}
      const after=full.getBoundingClientRect(),frame=viewport.getBoundingClientRect();
      const targetX=pointed?event.clientX:frame.left+viewport.clientWidth/2;
      const targetY=pointed?event.clientY:frame.top+viewport.clientHeight/2;
      viewport.scrollBy(after.left+x*after.width/before.width-targetX,
        after.top+y*after.height/before.height-targetY)
    }
    zoom.onclick=toggleSize;full.onclick=toggleSize;
    body.append(viewport,zoom);
    if(openOriginal)body.append(row('打开主机上的原图','folder-open',()=>{closeDialog();openOriginal()}));
    return body
}
function renderProjectName(c){
  for(const name of document.querySelectorAll('.project-name')){name.textContent=!c.cwd&&!c.projectId&&name.closest(".hostline")?"选择项目":projectName(c.cwd,c.projectId);name.title=c.cwd||name.textContent}
  const title=$('home-title'),project=hostProject(c.cwd,c.projectId);
  const label=c.projectId&&(project?.name?.trim()||projectFolder(c.cwd));
  WorkbenchComponents.renderWelcome(title,{project:label,cwd:c.cwd,hasGitRoot:project?.hasGitRoot})
}
function archiveComposer(c){
  $('composer').hidden=!!c.archived;$('archive-notice').hidden=!c.archived;
}
function questionDraftKey(c,token){return 'codex-question:'+JSON.stringify([c.id,c.pending,c.turn,token])}
function pendingQuestions(c,box=$('pending-questions')){
  const requests=c.pending?Object.entries(c.inputRequests||{}):[];
  const owner=JSON.stringify([c.id,c.pending,c.turn]);
  const key=JSON.stringify([owner,...requests.map(([token])=>token)]);
  if(box.dataset.owner!==owner){box.replaceChildren();box.dataset.owner=owner}
  if(box.dataset.key===key)return;box.dataset.key=key;box.hidden=!requests.length;
  const tokens=new Set(requests.map(([token])=>token));
  for(const form of [...box.children])if(!tokens.has(form.dataset.token))form.remove();
  const rendered=new Set([...box.children].map(form=>form.dataset.token));
  for(const [token,questions] of requests){
    if(rendered.has(token))continue;
    const form=element('form','question-form'),fields=[];form.dataset.token=token;
    const draftKey=questionDraftKey(c,token);
    const canSave=questions.every(q=>!q.commandReview&&!q.fileReview&&!q.isSecret);
    let saved={};
    if(canSave)try{saved=JSON.parse(pageStorage.getItem(draftKey))||{}}catch{}
    const draftFields=[];
    const forget=()=>{try{pageStorage.removeItem(draftKey)}catch{}};
    for(const q of questions){
      const field=element('fieldset'),legend=element('legend','',q.question);
      field.append(legend);
      if(q.commandReview){
        const review=q.commandReview;
        field.append(element('pre','approval-command',review.command));
        if(review.cwd)field.append(element('p','quiet','工作目录 · '+review.cwd));
        if(review.reason)field.append(element('p','',review.reason));
        const details=element('details');details.append(element('summary','','请求详情'),element('pre','approval-command',JSON.stringify(review,null,2)));field.append(details)
      }
      if(q.fileReview){
        if(q.fileReview.reason)field.append(element('p','',q.fileReview.reason));
        if(q.fileReview.grantRoot)field.append(element('p','quiet','申请的目录范围 · '+q.fileReview.grantRoot));
        for(const change of Array.isArray(q.changes)?q.changes:[]){
          if(typeof change?.path!=='string'||typeof change.diff!=='string')continue;
          const operation={add:'新增',delete:'删除',update:change.kind?.move_path?'移动':'修改'}[change.kind?.type]||'文件';
          const file=element('details','work-file'),title=element('summary','',operation+' · '+change.path);
          if(change.kind?.move_path)title.append(document.createTextNode(' → '+change.kind.move_path));
          file.open=true;file.append(title);renderFileDiff(file,title,change);field.append(file)
        }
        if(q.complete===false||!q.changes?.length)field.append(element('p','quiet','尚未收到本次修改的完整补丁。'))
      }
      const options=q.options||[];
      for(const option of options){
        const label=element('label','question-option'),input=element('input');input.type='radio';input.name=q.id;input.value=option.label;
        const content=element('span','',option.label);if(option.description)content.append(element('small','quiet',option.description));
        label.append(input,content);field.append(label)
      }
      let text;
      if(!options.length||q.isOther){
        text=element('input','field');text.placeholder=options.length?'其他回答':'填写回答';text.setAttribute('aria-label',text.placeholder);
        text.oninput=()=>{if(text.value)for(const r of field.querySelectorAll('input[type=radio]'))r.checked=false};
        field.addEventListener('change',e=>{if(e.target.type==='radio')text.value=''});field.append(text)
      }
      if(canSave){
        const value=saved[q.id];
        const radio=[...field.querySelectorAll('input[type=radio]')].find(input=>input.value===value?.choice);
        if(radio)radio.checked=true;
        else if(text&&typeof value?.text==='string')text.value=value.text;
        draftFields.push(()=>[q.id,{choice:field.querySelector('input:checked')?.value,text:text?.value}])
      }
      fields.push(()=>[q.id,field.querySelector('input:checked')?.value||text?.value.trim()||'']);form.append(field)
    }
    if(canSave){
      const storeDraft=()=>{try{pageStorage.setItem(draftKey,JSON.stringify(Object.fromEntries(draftFields.map(read=>read()))))}catch{}};
      form.addEventListener('input',storeDraft);form.addEventListener('change',storeDraft)
    }
    const approval=questions.length===1&&!!(questions[0].commandReview||questions[0].fileReview);
    const submit=element('button','submit-answers',approval?'提交审批决定':'提交回答'),status=element('span','quiet');submit.type='submit';status.setAttribute('role','status');
    form.append(submit,status);box.append(form);
    let candidateEnter=false;
    form.onkeydown=event=>{
      candidateEnter=event.key==='Enter'&&isCompositionKey(event);
      if(candidateEnter)setTimeout(()=>{candidateEnter=false},0)
    };
    form.onsubmit=async e=>{
      e.preventDefault();if(submit.disabled||candidateEnter||composingFields.has(document.activeElement))return;
      const entries=fields.map(read=>read()),missing=entries.findIndex(([,value])=>!value);
      if(missing>=0){
        status.textContent=approval?'请选择审批决定':'请回答每个问题';
        form.querySelectorAll('fieldset')[missing].querySelector('input')?.focus();
        return
      }
      const lock=disabled=>{submit.disabled=disabled;for(const field of form.querySelectorAll('fieldset'))field.disabled=disabled};
      lock(true);status.textContent='正在发送…';
      try{
        if(isAntigravity(c)){
          await agyRequest('answer',{id:c.pending,token,decision:entries[0][1]==='允许一次'?'allow-once':'reject-once'});
          forget();status.textContent='已发送，等待主机继续';return
        }
        const res=await deviceFetch('/api/answer/'+c.pending,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
          turn:c.turn,token,answers:Object.fromEntries(entries.map(([id,value])=>[id,{answers:[value]}]))})});
        const data=await res.json();
        if(res.status===409){forget();status.textContent=data.error||'此问题已关闭';return}
        if(!res.ok)throw Error(data.error||'提交失败');
        forget();status.textContent='已发送，等待主机继续'
      }catch(err){
        lock(false);status.textContent=err.message;
        if(form.isConnected&&document.activeElement===document.body)submit.focus({preventScroll:true})
      }
    }
  }
}
let renderedDraftChat;
function renderDraft(chat){
  const input=$('prompt'),value=chat.draft||'';
  // A same-value assignment leaves the previous chat's native undo history intact.
  if(renderedDraftChat!==undefined&&renderedDraftChat!==chat.id&&input.value===value)
    input.value=value?'':' ';
  if(input.value!==value)input.value=value;
  renderedDraftChat=chat.id
}
function composerPlaceholder(chat,followUp){
  if(chat.goalMode)return '描述你的目标，并设定可衡量的预期成果，以取得最佳效果';
  if(chat.collaborationMode==='plan')return '描述你的任务以生成计划…';
  return followUp?(isAntigravity(chat)?'和 Antigravity 一起工作':'和 Codex 一起工作'):'随心输入'
}
function composer(){const c=current();promptBox.placeholder=composerPlaceholder(c,hasStartedSession(c));archiveComposer(c);pendingQuestions(c);$('plan-mode').hidden=isAntigravity(c)||c.collaborationMode!=='plan';$('goal-mode').hidden=isAntigravity(c)||!c.goalMode;$('goal-mode').disabled=savingGoals.has(c);renderGoal(c);renderAgentPicker(c);modelLabel(c);renderProjectName(c);renderDraft(c);updateEnterHint();WorkbenchComponents.renderAttachments($('attachment'),{
    files:c.files,host:receiverName,preview:openAttachmentPreview,progress:uploadProgress.get(c),
    openFile:file=>openUploadedFile(c,c,file.uploadPath,file.uploadRoot),
    remove(file){c.files=c.files.filter(item=>item!==file);save();composer()}
  });resize()}
let readingReply=null;
function stopReadingReply(){
  const active=readingReply;
  if(!active)return;
  readingReply=null;window.speechSynthesis.cancel();active.update()
}
function readReplyButton(message,body){
  const button=btn('朗读','speaker',toggle);
  function update(){
    const active=readingReply?.message===message,label=active?'停止朗读':'朗读';
    button.setAttribute('aria-pressed',String(active));button.setAttribute('aria-label',label);
    button.title=label;button.replaceChildren(icon(active?'stop-reading':'speaker'))
  }
  function toggle(){
    const wasReading=readingReply?.message===message;
    stopReadingReply();if(wasReading)return;
    const synth=window.speechSynthesis;
    if(!synth||!window.SpeechSynthesisUtterance){toast('此浏览器暂不支持朗读');return}
    const plain=body.cloneNode(true);
    plain.querySelectorAll('button,.code-toolbar').forEach(e=>e.remove());
    for(const el of plain.querySelectorAll('p,li,pre,h1,h2,h3,h4,h5,h6,blockquote,tr,br'))el.append('\n');
    const text=plain.textContent.trim();
    if(!text)return;
    const lang=/[\u3400-\u9fff]/u.test(text)?'zh-CN':navigator.language;
    const active={message,update,utterance:null};readingReply=active;update();
    // Send short utterances sequentially so a long answer can be stopped between chunks.
    const chunks=Array.from(text.matchAll(/[^。！？.!?\n]{1,200}[。！？.!?\n]*|[。！？.!?\n]+/gu),m=>m[0]);
    let index=0;
    function next(){
      if(readingReply!==active)return;
      if(index===chunks.length){readingReply=null;active.update();return}
      const utterance=new SpeechSynthesisUtterance(chunks[index++]);active.utterance=utterance;
      utterance.lang=lang;
      utterance.onend=next;
      utterance.onerror=()=>{if(readingReply===active){readingReply=null;active.update();toast('朗读失败，请检查设备语音设置')}};
      try{synth.speak(utterance)}catch{utterance.onerror()}
    }
    next()
  }
  if(readingReply?.message===message)readingReply.update=update;
  update();return button
}
document.addEventListener('chat-selected',e=>{if(e.detail!==current()?.id)stopReadingReply()});
window.addEventListener('pagehide',stopReadingReply);
async function copyText(value){
  if(window.ReceiverKeyboard){
    // Android WebView can deny the async clipboard even during a user tap.
    let written=false;
    const copy=event=>{
      if(!event.clipboardData)return;
      event.clipboardData.setData('text/plain',value);event.preventDefault();written=true
    };
    document.addEventListener('copy',copy);
    try{if(document.execCommand('copy')&&written)return}
    finally{document.removeEventListener('copy',copy)}
  }
  await navigator.clipboard.writeText(value)
}
function copyButton(label,getText){
  const button=btn(label,'copy',async()=>{
    try{await copyText(getText())}
    catch{toast('浏览器未允许复制');return}
    button.replaceChildren(icon('check'));button.setAttribute('aria-label','已复制');button.title='已复制';
    clearTimeout(timer);timer=setTimeout(()=>{
      button.replaceChildren(icon('copy'));button.setAttribute('aria-label',label);button.title=label
    },1500)
  });
  let timer;return button
}
const workItems=new WeakMap();
const workScrollKey=(chatId,recordId)=>'codex-work-scroll:'+JSON.stringify([chatId,recordId]);
let displayedWorkView;
function rememberWorkScroll(detail){
  if(previousDetail&&displayedWorkView?.ids.includes(previousDetail.id)&&detail.clientHeight){
    const key=workScrollKey(workChat,previousDetail.id);
    if(detail.scrollTop)pageStorage.setItem(key,String(detail.scrollTop));
    else pageStorage.removeItem(key)
  }
}
window.addEventListener('pagehide',()=>rememberWorkScroll($('work-detail')));
let workChat=null,previousDetail=null,previousTabs='';
const changeLabels={add:'新增',update:'修改',delete:'删除'};
function relativeChangeLabel(path,cwd){
  if(!cwd)return path;
  const windows=/^[a-z]:[\\/]/i.test(cwd);
  const root=windows?cwd.replace(/\\/g,'/'):cwd;
  const name=windows?path.replace(/\\/g,'/'):path;
  const prefix=root.replace(/\/+$/,'')+'/';
  const inside=windows?name.toLowerCase().startsWith(prefix.toLowerCase()):name.startsWith(prefix);
  return inside?name.slice(prefix.length):path
}
function turnFileLists(rows,activeTurn){
  const turns=new Map(),lists=new Map();
  for(const row of rows){
    const key=row.turn||row;
    if(row.role==='user'||(activeTurn&&key===activeTurn))continue;
    if(!turns.has(key))turns.set(key,{paths:new Set()});
    const group=turns.get(key);
    for(const path of row.changedFiles||[])group.paths.add(path);
    for(const item of row.items||[])for(const change of item.changes||[])group.paths.add(change.path);
    if(row.role==='assistant'||row.role==='status')group.last=row;
  }
  for(const {paths,last} of turns.values())if(paths.size&&last)lists.set(last,[...paths]);
  return lists
}
function changedFilesCard(paths,cwd,owner){
  if(!paths?.length)return;
  const groups=new Map(),seen=new Set(),windows=isWindowsRoot(cwd||'');
  for(const path of paths){
    if(typeof path!=='string'||!path.trim())continue;
    const normalized=cwd?resolveChatFile(path,cwd):path;
    const key=windows?normalized.toLowerCase():normalized;
    if(seen.has(key))continue;seen.add(key);
    const label=relativeChangeLabel(normalized,cwd),slash=label.lastIndexOf('/');
    const dir=label.slice(0,slash+1)||'项目根目录';
    if(!groups.has(dir))groups.set(dir,[]);
    groups.get(dir).push({path,name:label.slice(slash+1)});
  }
  if(!seen.size)return;
  const card=element('details','changed-files-card');
  card.append(element('summary','','改动文件 · '+seen.size));
  for(const [dir,files] of groups){
    const group=element('div','changed-files-group');
    group.append(element('small','quiet',dir));
    for(const {path,name} of files){
      const button=row(name,'file-text',()=>{
        if(!openFileAtPath(owner,cwd,path))toast('无法在当前项目中预览此文件')
      });
      button.title=path;group.append(button)
    }
    card.append(group)
  }
  return card
}
function recordTitle(record){
  if(record.type!=='fileChange')return record.title||record.type;
  const changes=record.changes||[];
  if(changes.length===1){
    const change=changes[0];
    const windows=/^[a-z]:[\\/]/i.test(current()?.cwd||change.path);
    const name=change.path?.split(windows?/[\\/]/:'/').pop();
    if(name)return (changeLabels[change.kind?.type]||'变更')+' '+name
  }
  return changes.length?'文件变更（'+changes.length+'）':'文件变更'
}
function chatWorkRecords(chat){
  const rows=[...chat.messages,...(orderedSnapshots.get(chat)||[])];
  const items=[...rows.flatMap(row=>row.items||[]),...(chat.items||[])];
  return new Map(items.filter(item=>item.id).map(item=>[item.id,item]))
}
const projectFilesTab={id:'receiver:project-files',type:'projectFiles',title:'文件资源管理器'};
const browserTab={id:'receiver:browser',type:'browser',title:'浏览器'};
const sideChatTab={id:'receiver:side-chat',type:'sideChat',title:'侧边聊天'};
function attachedSideChats(owner){
  if(!owner.sideChats)owner.sideChats=owner.sideChat?[owner.sideChat]:[];
  delete owner.sideChat;
  return owner.sideChats
}
function syncSideTitles(records){
  const names=new Map(records.filter(item=>Object.hasOwn(item,'threadName')).map(item=>[item.thread,item.threadName]));
  let changed=false;
  for(const owner of db.chats){
    for(const side of owner.sideChats||(owner.sideChat?[owner.sideChat]:[])){
      if(!side.thread||!names.has(side.thread))continue;
      const title=names.get(side.thread)||null;
      if((side.hostTitle||null)===title)continue;
      side.hostTitle=title;changed=true
    }
  }
  if(changed)renderWorkbench();
  return changed
}
function sideRecord(chat,index){
  const number=chat.sideChatNumber??(index+1);
  const fallback=number>1?sideChatTab.title+' '+number:sideChatTab.title;
  return {id:index?'receiver:side-chat:'+chat.id:sideChatTab.id,type:'sideChat',title:chat.hostTitle||chat.messages[0]?.text?.slice(0,36)||fallback,unread:!!chat.unreadReply}
}
const splitSessionPrefix='receiver:session:';
function workspaceSessionRecord(chat){
  const [status,statusLabel]=sessionStatus(chat);
  return {id:splitSessionPrefix+chat.id,type:'workspaceSession',chatId:chat.id,title:chat.title,
    harness:chat.harness||'codex',status,statusLabel};
}
function openWorkspaceSessionTab(targetChat){
  const owner=current();
  if(targetChat===owner||targetChat.archived)return;
  accessedChats.set(targetChat,Date.now());
  if(cacheStubs.has(targetChat)){
    void hydrateChat(targetChat).then(()=>{if(current()===owner&&!cacheStubs.has(targetChat))openWorkspaceSessionTab(targetChat)});
    return
  }
  if(targetChat.thread)targetChat.shared=true;
  resumeAgyActivity(targetChat);
  const view=owner.workView??={ids:[],active:null},id=splitSessionPrefix+targetChat.id;
  if(!view.ids.includes(id))view.ids.push(id);
  view.active=id;owner.summaryOpen=false;delete owner.workHidden;
  save();renderWorkbench()
}
function createParallelSession(owner){
  const harness=devicePath&&agyAvailable===true&&!isAntigravity(owner)?'antigravity':'codex';
  const chat={...newChat(),harness,cwd:owner.cwd||null,projectId:owner.projectId||null};
  db.chats.push(chat);openWorkspaceSessionTab(chat);
  $('work-detail').querySelector('.split-session textarea')?.focus()
}
function sameProjectKey(chat){
  return hostProject(chat.cwd,chat.projectId)?.id||chat.projectId||(chat.cwd&&projectDirectoryKey(chat.cwd))||''
}
function markUnreadSideControl(button,title){
  button.classList.add('side-unread');
  button.setAttribute('aria-label',title+'，未读回复')
}
function createSideChat(owner){
  const list=attachedSideChats(owner);
  const openTabs=owner.workView?.ids||[];
  const sideChatNumber=1+list.filter((side,index)=>openTabs.includes(sideRecord(side,index).id)).length;
  const {model,effort}=composerModel(owner);
  const chat=Object.assign(newChat(),{
    cwd:owner.cwd,projectId:owner.projectId,sideChatNumber,collaborationMode:owner.collaborationMode||'default',
    model,effort,selectedForNext:!!model,speedChoice:owner.speedChoice?.model===model?owner.speedChoice:undefined
  });
  list.push(chat);return sideRecord(chat,list.length-1)
}
const openingSideThreads=new WeakSet();
let visibleSideChat;
let sidePanelWidth;
new ResizeObserver(([entry])=>{
  if(entry.contentRect.width===sidePanelWidth)return;
  sidePanelWidth=entry.contentRect.width;
  const field=entry.target.querySelector('.side-chat textarea');
  if(field&&sidePanelWidth)fitEditor(field)
}).observe($('work-detail'));
function mountWorkspaceSession(container,owner,chat){
  mountSideChat(container,owner,chat,true)
}
function mountSideChat(container,owner,chat,workspace=false){
  chat.files??=[];
  const transcript=element('div','side-chat-history'),status=element('p','quiet');
  const form=document.createElement('form'),field=document.createElement('textarea'),send=element('button','','发送');
  const queueBar=element('div','agy-queue split-agy-queue');
  queueBar.hidden=true;queueBar.setAttribute('aria-label','待发送消息');
  const empty=element('div','side-chat-empty');
  if(!workspace)empty.append(icon('side-chat-new'),element('strong','','侧边聊天'),element('span','','这里继续提问，不会打断主聊天'));
  field.placeholder=composerPlaceholder(chat,!workspace||hasStartedSession(chat));
  field.setAttribute('aria-label',workspace?'在并行会话中提问':'在侧边聊天中提问');
  field.addEventListener('paste',event=>pasteComposerFiles(event,chat));
  attachDropTarget(form,()=>chat);
  field.value=chat.draft;field.oninput=()=>{chat.draft=field.value;fitEditor(field);save();sync()};
  field.onkeydown=event=>{
    if(event.key==='Enter'&&!event.shiftKey&&!isCompositionKey(event)&&(event.ctrlKey||event.metaKey||sendsWithEnter(field.value))){
      event.preventDefault();if(!event.repeat&&(field.value.trim()||chat.files?.length))form.requestSubmit()
    }
  };
  transcript.setAttribute('aria-label',workspace?'并行会话记录':'侧边聊天记录');status.setAttribute('role','status');
  transcript.addEventListener('click',event=>handleAnswerLink(event,chat,owner));
  const questions=element('div','side-chat-questions');
  const dispatchCards=workspace?element('section','split-dispatches'):null;
  const attachments=element('div','side-attachments');
  let renderedFiles,renderedProgress;
  const picker=$('file').cloneNode(false);picker.removeAttribute('id');
  picker.onchange=()=>{
    const batch=Array.from(picker.files);picker.value='';
    void addLocalFiles(batch,chat)
  };
  const actions=element('div','side-chat-actions');
  send.type='submit';
  const attach=btn('添加文件等内容','plus',()=>attachmentMenu(attach,picker,chat,field));
  attach.setAttribute('aria-haspopup','menu');attach.setAttribute('aria-expanded','false');
  const modelTrigger=$('model-picker').cloneNode(true);
  modelTrigger.removeAttribute('id');modelTrigger.removeAttribute('data-action');
  modelTrigger.querySelector('#model-label').removeAttribute('id');
  modelTrigger.classList.add('side-model-picker');modelTrigger.setAttribute('aria-expanded','false');
  modelTrigger.onclick=()=>modelPicker(false,false,chat,modelTrigger);
  actions.append(attach);
  let badge,title,permission,permissionLabel,agent;
  if(workspace){
    container.classList.add('split-session');
    const head=element('div','split-session-head');
    badge=sessionAgentBadge(chat);title=element('strong','split-session-title');
    const promote=btn('切到主视图','panel-left',()=>openCachedChat(chat),'split-promote');
    promote.append(element('span','','切到主视图'));head.append(badge,title);head.append(delegateButton(chat),promote);container.append(head);
    permission=btn('任务权限','shield',()=>permissionView(false,chat,permission),'mode side-permission-picker');
    permissionLabel=element('span');permission.append(permissionLabel);
    agent=$('agent-picker').cloneNode(true);agent.removeAttribute('id');agent.removeAttribute('data-action');
    agent.querySelector('#agent-label').removeAttribute('id');agent.classList.add('side-agent-picker');
    agent.onclick=()=>agentPicker(chat,agent);
    actions.append(permission,agent)
  }
  actions.append(modelTrigger,send);
  form.append(attachments,field,picker,actions);container.classList.add('side-chat');container.append(empty,transcript,status,questions);
  if(workspace){
    dispatchCards.setAttribute('aria-label','委派状态');dispatchCards.hidden=true;
    container.append(dispatchCards,queueBar)
  }
  container.append(form);
  const retry=element('button','split-history-retry','重试');
  if(workspace){retry.type='button';retry.hidden=true;retry.onclick=()=>refreshHistory();status.after(retry)}
  fitEditor(field);
  const entries=[];
  let externalRows=[],externalPreview=null,sideEvents=null,previewFrame=0;
  let externalTurn=workspace?chat.activeTurn:null,streamRevision=0;
  function sync(revealSubmission?:string){
    if(!container.isConnected)return;
    syncSubscription();
    modelLabel(chat,modelTrigger);
    if(workspace){
      if(badge.dataset.agent!==sessionAgentIdentity(chat).id){
        const nextBadge=sessionAgentBadge(chat);
        badge.replaceWith(nextBadge);
        badge=nextBadge;
      }
      title.textContent=chat.title;title.title=chat.title;
      permissionLabel.textContent=chatPermissionLabel(chat);
      permission.title='下一轮权限 · '+permissionLabel.textContent;
      permission.disabled=savingGoals.has(chat)||isAntigravity(chat)&&!!chat.pending;
      attach.disabled=modelTrigger.disabled=savingGoals.has(chat);
      renderAgentPicker(chat,agent);
      field.placeholder=composerPlaceholder(chat,hasStartedSession(chat));
      form.hidden=!!chat.archived
    }
    const ordered=chat.pending&&orderedSnapshots.get(chat);
    const rows=[];
    const appendRow=m=>{
      if(m.items?.length)rows.push({role:'activity',turn:m.turn,id:m.items[0].id,items:m.items});
      if(m.role!=='activity'&&(m.text||m.images?.length||m.role==='steps'||m.role==='plan'||m.role==='status'))rows.push(m);
      if(m.role==='assistant'&&m.interrupted)rows.push({role:'status',turn:m.turn,status:'interrupted',turnDurationMs:m.turnDurationMs})
    };
    const history=ordered?.length?chat.messages.filter(m=>!ordered.includes(m)):chat.messages;
    for(const m of groupAgyActivityHistory(chat,history))appendRow(m);
    for(const m of ordered||[])appendRow(m);
    if(!chat.pending){
      const live=externalRows.slice();
      if(externalPreview){
        const index=live.findIndex(m=>m.role==='assistant'&&m.turn===externalPreview.turn&&m.id===externalPreview.id);
        if(index<0)live.push(externalPreview);
        else if(externalPreview.text.startsWith(live[index].text))live[index]=externalPreview
      }
      for(const row of live)appendRow(row)
    }
    if(!ordered?.length&&chat.pending)appendRow({role:'assistant',turn:chat.turn,text:chat.preview,items:chat.items});
    const endings=endedActivityTurns(chat);
    const turnFiles=turnFileLists(rows,chat.pending?chat.turn:externalTurn);
    empty.hidden=rows.length>0;transcript.hidden=!empty.hidden;
    const stored=new Set(chat.messages);
    for(const row of ordered||[])stored.delete(row);
    const canCopy=row=>!!row.text&&(row.role==='user'||(row.role==='assistant'&&stored.has(row)));
    const atEnd=transcript.scrollHeight-transcript.scrollTop-transcript.clientHeight<36;
    for(const [index,row] of rows.entries()){
      const {role,text,images}=row;
      const key=JSON.stringify([role,row.turn,row.id||row.submissionId]);
      const display=role==='user'?userDisplay(row):null;
      let entry=entries[index];
      if(entry?.key!==key){
        for(const obsolete of entries.splice(index)){obsolete.message.remove();obsolete.actions?.remove();obsolete.filesCard?.remove()}
        entry={key,message:element('div',role==='user'?'side-question':'answer'),wrapped:new Set()};
        entries.push(entry);transcript.append(entry.message)
      }
      if(role==='activity'){
        const ending=endings.get(row.turn),snapshot=JSON.stringify([ending,row.items]);
        if(entry.activitySnapshot!==snapshot){
          const details=entry.message.firstElementChild||entry.message.appendChild(element('details','timeline'));
          activity(row.items,ending,row.turn,details,chat);
          entry.activitySnapshot=snapshot
        }
        continue
      }
      const fileKey=JSON.stringify(turnFiles.get(row));
      if(fileKey!==entry.fileKey){
        entry.filesCard?.remove();
        entry.filesCard=changedFilesCard(turnFiles.get(row),chat.cwd,owner);
        if(entry.filesCard)entry.message.after(entry.filesCard);
        entry.fileKey=fileKey
      }
      if(role==='status'){
        entry.message.className='quiet';
        entry.message.textContent=turnStatusLabel(row);
        continue
      }
      if(role==='steps'||role==='plan'){
        const plan=JSON.stringify([text,row.steps,row.explanation]);
        if(entry.plan!==plan){
          const card=planCard(row);entry.message.replaceWith(card);entry.message=card;entry.plan=plan
        }
        continue
      }
      const streaming=role==='assistant'&&!stored.has(row);
      if(entry.text!==text||entry.images!==images||entry.streaming!==streaming){
        if(role==='user'){
          entry.message.replaceChildren();
          if(display.text)entry.message.append(userMessageText(display.text,chat,owner));
          appendUserImages(entry.message,images,display.imagePaths,chat,owner)
          if(row.cachedImagesOmitted)entry.message.append(element('small','quiet','图片将在同步主机记录后显示'))
        }else{
          entry.message.dataset.turn=row.turn||'';
          renderLiveAnswer(entry.message,text,entry.wrapped,streaming)
        }
        entry.text=text;entry.images=images;entry.streaming=streaming
      }
      if(canCopy(row)&&!entry.actions){
        entry.actions=element('div',role==='user'?'actions user-actions':'actions');
        entry.actions.append(copyButton(role==='user'?'复制消息':'复制回复',()=>entry.text));
        (entry.filesCard||entry.message).after(entry.actions)
      }else if(!canCopy(row)&&entry.actions){entry.actions.remove();entry.actions=null}
    }
    for(const obsolete of entries.splice(rows.length)){obsolete.message.remove();obsolete.actions?.remove();obsolete.filesCard?.remove()}
    if(atEnd)transcript.scrollTop=transcript.scrollHeight;
    if(field.value!==chat.draft){field.value=chat.draft;fitEditor(field)}
    if(renderedFiles!==chat.files||renderedProgress!==uploadProgress.get(chat)){
      renderedFiles=chat.files;
      renderedProgress=uploadProgress.get(chat);
      WorkbenchComponents.renderAttachments(attachments,{files:chat.files||[],host:receiverName,preview:openAttachmentPreview,
        progress:renderedProgress,openFile:file=>openUploadedFile(chat,owner,file.uploadPath,file.uploadRoot),
        remove(file){chat.files=chat.files.filter(item=>item!==file);save();sync()}
      });
      attachments.hidden=!chat.files?.length&&!renderedProgress
    }
    const historyError=workspace&&chat.historyMissing&&historyLoadErrors.get(chat);
    if(workspace)retry.hidden=!historyError;
    status.textContent=chat.error||(workspace&&chat.historyMissing&&!chat.pending?
      (historyError?'读取失败：'+historyError:'正在读取聊天记录…'):
      openingSideThreads.has(chat)?'正在关联主聊天…':chat.pending||externalTurn||runningAgyHistory.has(chat)?
        turnStatusText(chat,chat.pending?chat.phase:''):workspace?sessionActivityLabel(chat):'');
    const action=composerAction(chat,!!(field.value.trim()||chat.files?.length),externalTurn);
    const {stop,queue}=action;
    send.setAttribute('aria-label',action.running?action.label:'发送');send.title=queue?'当前轮结束后发送下一条消息':action.label;
    send.replaceChildren(stop?element('span','side-chat-stop'):icon('arrow-up'));
    send.disabled=(workspace&&(chat.archived||chat.historyMissing&&(isAntigravity(chat)||!chat.pending)||savingGoals.has(chat)||!$('receiver-setup').hidden))||
      openingSideThreads.has(chat)||!action.enabled||(!stop&&(readingFiles.has(chat)||!!chat.steering));
    if(workspace)renderAgyQueue(chat,queueBar,field);
    if(revealSubmission){
      const question=entries[rows.findIndex(row=>row.submissionId===revealSubmission)]?.message;
      if(question){
        const bubble=question.getBoundingClientRect(),viewport=transcript.getBoundingClientRect();
        transcript.scrollTop+=Math.max(0,Math.min(bubble.bottom-viewport.bottom,bubble.top-viewport.top))
      }
    }
  }
  pendingQuestions(chat,questions);
  let readingHistory=false,refreshAgain=false,openingWorkspace=workspace;
  let inheritedTurns,inheritedFrom;
  async function refreshHistory(){
    if(chat.pending||!form.getClientRects().length||document.hidden)return;
    if(workspace&&isAntigravity(chat))return refreshAgyHistory(chat);
    if(!chat.thread||!workspace&&!owner.thread)return;
    if(readingHistory){refreshAgain=true;return}
    const thread=chat.thread,sourceThread=owner.thread,parent=chat.parent,updated=chat.updated;
    const revision=streamRevision;
    readingHistory=true;
    if(workspace){
      if(!chat.messages.length)chat.historyMissing=true;
      historyLoadErrors.delete(chat);sync()
    }
    try{
      const signal=AbortSignal.timeout(30000);
      const [source,branch]=await Promise.all([
        workspace||inheritedFrom===sourceThread?null:threadApi({thread:sourceThread,shared:true},signal),
        threadApi({thread,shared:true},signal)
      ]);
      if(!form.isConnected||chat.thread!==thread||owner.thread!==sourceThread||chat.pending||chat.parent!==parent||chat.updated!==updated)return;
      markTurnSync(chat,'synced');
      if(workspace){
        if(revision===streamRevision)externalTurn=branch.activeTurn||null;
        const recent=withKnownSteps(chat,branch.messages);
        externalRows=branch.activeTurn?recent.filter(row=>row.turn===branch.activeTurn):[];
        if(externalPreview&&revision===streamRevision&&branch.activeTurn!==externalPreview.turn)externalPreview=null;
        chat.messages=branch.activeTurn?recent.filter(row=>row.turn!==branch.activeTurn):recent;
        chat.pending=branch.pending||null;
        chat.turn=branch.turn||null;
        if(chat.pending)externalTurn=null;
        chat.activeTurn=externalTurn;
        chat.externalWait=hostWaitLabel(branch.activeFlags);
        chat.parent=branch.parent||chat.parent;chat.title=branch.name||chat.title;
        chat.cwd=branch.cwd||chat.cwd;chat.projectId=branch.projectId||chat.projectId;
        if(branch.threadConfig)chat.threadConfig=branch.threadConfig;
        if(Object.hasOwn(branch,'readState'))chat.readState=branch.readState;
        if(branch.usage)chat.usage=branch.usage;
        if(Object.hasOwn(branch,'goal'))chat.goal=branch.goal;
        delete chat.historyMissing;save();sync();renderSidebarHistory();renderActivity();renderWorkbench();
        if(chat.pending)void poll(chat);
        if(openingWorkspace&&chatViewVisible(form)){
          openingWorkspace=false;markSessionViewed(chat)
        }
        return
      }
      if(source){
        inheritedTurns=new Set(source.messages.map(row=>row.turn));
        inheritedFrom=sourceThread
      }
      if(revision===streamRevision)externalTurn=branch.activeTurn||null;
      externalRows=branch.activeTurn?branch.messages.filter(row=>row.turn===branch.activeTurn&&!inheritedTurns.has(row.turn)):[];
      if(externalPreview&&branch.messages.some(row=>row.turn===externalPreview.turn)&&branch.activeTurn!==externalPreview.turn)externalPreview=null;
      const cachedTurns=new Map();
      for(const [index,row] of chat.messages.entries()){
        if(!cachedTurns.has(row.turn))cachedTurns.set(row.turn,{indices:[],matched:0});
        cachedTurns.get(row.turn).indices.push(index)
      }
      const insertions=new Map(),replacements=new Map();
      let after=0;
      for(const row of branch.messages){
        if(!row.turn||inheritedTurns.has(row.turn)||branch.activeTurn===row.turn)continue;
        const cached=cachedTurns.get(row.turn);
        if(cached){
          after=cached.indices.at(-1)+1;
          if(cached.matched<0)continue;
          if(cached.matched<cached.indices.length){
            const index=cached.indices[cached.matched],local=chat.messages[index];
            const same=local.role===row.role&&(!local.id||local.id===row.id);
            if(same&&row.role==='assistant'&&!local.items?.length&&!local.interrupted&&row.text?.startsWith(local.text)){
              if(row.text!==local.text)replacements.set(index,{...local,...row})
            }else if(!same||(row.role!=='user'&&JSON.stringify(local)!==JSON.stringify(row))){
              cached.matched=-1;continue
            }
            cached.matched++;continue
          }
        }
        if(!insertions.has(after))insertions.set(after,[]);
        insertions.get(after).push(row)
      }
      if(insertions.size||replacements.size){
        const history=(insertions.get(0)||[]).slice();
        for(const [index,row] of chat.messages.entries()){
          history.push(replacements.get(index)||row);
          for(const added of insertions.get(index+1)||[])history.push(added)
        }
        chat.messages=history;save()
      }
      sync()
    }catch(error){
      if(form.isConnected&&externalTurn){markTurnSync(chat,'offline');sync()}
      if(workspace&&form.isConnected&&chat.historyMissing){historyLoadErrors.set(chat,error.message);sync()}
    }
    finally{readingHistory=false;if(refreshAgain){refreshAgain=false;void refreshHistory()}}
  }
  function syncSubscription(replace=false){
    if(replace===true&&sideEvents){
      sideEvents.close();sideEvents=null;
      if(externalPreview)externalPreview.disconnected=true
    }
    const visible=form.isConnected&&form.getClientRects().length&&!document.hidden;
    if(!visible||chat.pending||!chat.thread||workspace&&isAntigravity(chat)){
      sideEvents?.close();sideEvents=null;externalPreview=null;externalRows=[];
      if(!form.isConnected)sizeObserver.disconnect();
      return
    }
    if(sideEvents||typeof EventSource!=='function')return;
    const source=sideEvents=new EventSource(devicePath+'/api/thread-events/'+chat.thread);
    source.onmessage=e=>{
      if(source===sideEvents&&(e.data==='READY'||e.data==='CHANGED'))void refreshHistory()
    };
    source.onerror=()=>{if(source===sideEvents&&externalPreview)externalPreview.disconnected=true};
    source.addEventListener?.('text',event=>{
      if(source!==sideEvents||chat.pending)return;
      let packet;try{packet=JSON.parse(event.data)}catch{return}
      if(!Array.isArray(packet))return;
      const [turn,id,delta]=packet;
      if(typeof turn!=='string'||typeof id!=='string')return;
      if(delta===null){
        streamRevision++;externalTurn=turn;externalPreview={role:'assistant',turn,id,text:''}
        if(workspace){chat.activeTurn=turn;renderSidebarHistory();renderWorkbench()}
      }
      else if(typeof delta==='string'&&externalPreview?.id===id&&externalPreview.turn===turn&&!externalPreview.disconnected)externalPreview.text+=delta;
      else return;
      if(!previewFrame)previewFrame=requestAnimationFrame(()=>{previewFrame=0;if(source===sideEvents)sync()})
    })
  }
  const sizeObserver=new ResizeObserver(syncSubscription);
  sizeObserver.observe(form);
  visibleSideChat={chat,sync,questions,form,refreshHistory,syncSubscription,workspace,dispatchCards,ready:null};sync();
  if(workspace)renderSessionDispatches(dispatchCards,chat);
  void refreshHistory();
  async function prepareThread(){
    if(openingSideThreads.has(chat))return false;
    openingSideThreads.add(chat);chat.error=null;sync();
    try{
      if(!owner.thread)throw Error('主聊天尚未关联主机会话');
      chat.forkRequest??=crypto.randomUUID();save();
      const res=await deviceFetch('/api/thread-fork',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({thread:owner.thread,request:chat.forkRequest,sideChat:true})});
      const result=await res.json();
      if(!res.ok||!result.thread||result.thread===owner.thread)throw Error(result.error||'无法创建侧边聊天');
      chat.thread=result.thread;save();syncSubscription();return true
    }catch(error){chat.error=error.message;save();return false}
    finally{
      openingSideThreads.delete(chat);
      if(visibleSideChat?.chat===chat)visibleSideChat.sync()
    }
  }
  const ready=workspace?Promise.resolve(true):!chat.thread&&!chat.pending?prepareThread():Promise.resolve(!!chat.thread);
  visibleSideChat.ready=ready;
  form.onsubmit=async event=>{
    event.preventDefault();if(send.disabled)return;
    if(workspace&&isAntigravity(chat)){
      if(chat.pending&&!field.value.trim()&&!chat.files?.length){
        const id=chat.pending;chat.stopping=chat.turn;sync();
        try{await agyRequest('stop',{id})}
        catch(error){chat.stopping=false;toast(error.message);sync()}
      }else await submitAgyTurn(chat,modelTrigger);
      return
    }
    if(chat.pending||externalTurn){
      const local=!!chat.pending,turn=local?chat.turn:externalTurn;
      if(field.value.trim()||chat.files?.length){
        if(await steer(chat,local?null:turn)&&!local)void refreshHistory();
        return
      }
      const path=local?'/api/interrupt/'+chat.pending:'/api/thread-interrupt/'+chat.thread+'/'+turn;
      chat.stopping=turn;sync();
      try{
        const res=await deviceFetch(path,{method:'POST'});
        if(!local&&(res.ok||res.status===409))await refreshHistory();
        if(!local&&res.status===409&&externalTurn!==turn)return;
        if(!res.ok)throw Error((await res.json()).error||'停止失败')
      }catch(error){chat.stopping=false;toast(error.message);sync()}
      return
    }
    const draft=field.value.trim();
    if(/^\/side(?:\s|$)/.test(draft)){
      toast('侧边聊天中无法使用 /side。请先返回主聊天');
      return
    }
    const originalFiles=chat.files;
    let files=originalFiles;
    if(new TextEncoder().encode(promptWithFiles(draft,files)).length>16000){toast('单条消息最多 16 KB');return}
    if(workspace&&chat.goalMode){submitGoal(chat,draft,permission);return}
    if(draftImagesNeedFit(files)){
      files=await fitComposerImages(chat,originalFiles);
      if(!files||readingFiles.has(chat)||chat.pending||externalTurn||chat.goalMode)return
    }
    if(workspace){
      const submittedDraft=chat.draft;
      let native;
      try{native=await nativePermissions()}catch(error){toast(error.message);return}
      if(!form.getClientRects().length||isAntigravity(chat)||chat.pending||externalTurn||chat.goalMode||chat.draft!==submittedDraft||
        chat.files!==files||chat.archived||readingFiles.has(chat))return;
      if(native&&!supportsNativePermission(chat)){void permissionView(true,chat,permission);return}
      if(native&&(chat.collaborationMode==='plan'||turnModelOptions(chat).serviceTier&&projectCatalog(chat.cwd||'')?.canSetServiceTier!==true)){
        toast('当前主机仅支持普通聊天和主机速度，请调整会话设置');return
      }
      const id=queueCodexTurn(chat,submittedDraft,files);
      sync(id);await poll(chat,true);return
    }
    let submittedId:string|undefined;
    try{
      if(!chat.thread&&!await prepareThread())return;
      if(chat.draft.trim()!==draft||chat.files!==files||readingFiles.has(chat)||chat.pending||externalTurn||chat.archived)return;
      chat.error=null;
      const id=crypto.randomUUID();chat.pending=id;chat.preview='';chat.phase='正在发送…';
      chat.outbox={id,draft,files,options:{expectedThread:chat.thread||null,parent:chat.parent,cwd:chat.cwd||null,projectId:chat.projectId||null,
        collaborationMode:chat.collaborationMode||null,approvalPolicy:owner.approvalPolicy||'never',sandbox:chatPermissionMode(owner),...turnModelOptions(chat)}};
      chat.messages.push({role:'user',text:submittedMessageText(draft,files),
        images:files.filter(file=>file.url).map(file=>file.url),...imageOriginals(files),submissionId:id});
      submittedId=id;
      chat.files=[];
      if(chat.draft.trim()===draft){chat.draft='';field.value=''}
      save();void poll(chat,true)
    }catch(error){chat.error=error.message;save()}
    finally{sync(submittedId)}
  };
  if(chat.pending)void poll(chat)
}
const hostBrowserAddress=WorkbenchComponents.hostBrowserAddress;
function mountHostBrowser(container,chat){
  container.classList.add('host-browser');
  WorkbenchComponents.mountHostBrowser(container,{
    address:chat.browserAddress||'',fetch:deviceFetch,
    remember(address){chat.browserAddress=address;save()}
  })
}
const panelTools=new Map([projectFilesTab,browserTab,sideChatTab].map(tool=>[tool.id,tool]));
function workIcon(record){
  if(record.type==='sideChat')return 'square-pen';
  return record.type==='projectFiles'?'folder-open':record.type==='browser'?'monitor':record.type==='commandExecution'?'terminal':'file-text'
}
function mountWorkSearch(panel,chat){
  const cache=new Map();
  return WorkbenchComponents.mountNewTabSearch(panel,{
    tools:[],
    address:hostBrowserAddress,
    openFile(path){
      closeDialog();chat.projectFile={cwd:chat.cwd,path};
      $('workbench').querySelector(':scope > .project-files-panel')?.remove();
      openRecord(projectFilesTab)
    },
    openAddress(url){
      closeDialog();chat.browserAddress=url;
      $('workbench').querySelector(':scope > .host-browser')?.remove();
      openRecord(browserTab)
    },
    async *files(query,signal){
      if(!chat.cwd)throw Error('请先为当前聊天选择项目');
      const projects=db.hostProjects?.length?db.hostProjects:(await directoryPage(null)).projects||[];
      const root=projectRootFor(chat.cwd,projects.flatMap(project=>project.roots));
      if(!root)throw Error('当前聊天目录不在主机的项目列表中');
      const trim=path=>(isWindowsRoot(root)?path.replaceAll('\\','/'):path).replace(/\/+$/,'');
      const base=trim(chat.cwd).slice(trim(root).length).replace(/^\/+/, '');
      const prefix=base?base+'/':'';
      const native=await nativePermissions();if(signal.aborted)return;
      if(!native){
        const entries=await searchProjectFiles(root,query,signal);
        yield {files:entries.filter(entry=>!entry.directory&&entry.path.startsWith(prefix)).map(entry=>entry.path.slice(prefix.length))};
        return
      }
      yield* WorkbenchComponents.searchDirectoryFiles(query,signal,async dir=>{
        if(cache.has(dir))return cache.get(dir);
        const listing=await projectDirectory(root,dir?prefix+dir:base,chat.thread,chat.cwd,signal);
        if(signal.aborted)return listing;
        if(cache.size>=128)cache.delete(cache.keys().next().value);
        cache.set(dir,listing);return listing
      })
    }
  })
}
let disposeWorkSearch;
function openWorkSearch(){
  const body=modal('搜索文件或输入 URL'),panel=element('div','work-search');
  body.append(panel);disposeWorkSearch=mountWorkSearch(panel,current());
  panel.querySelector('input')?.focus()
}
function fixedWorkTab(tool,chat){
  const button=element('button','work-tab fixed-work-tab');
  button.type='button';
  button.append(icon(workIcon(tool)),element('span','',tool.title));
  button.setAttribute('aria-pressed','false');
  button.disabled=tool===sideChatTab&&(!chat.thread||chat.archived);
  if(button.disabled)button.title='主聊天开始后可使用侧边聊天';
  button.onclick=()=>{
    const sides=tool===sideChatTab?attachedSideChats(chat):[];
    const index=sides.length-1;
    openRecord(index>=0?sideRecord(sides[index],index):tool);
    $('work-tabs').querySelector('[aria-pressed=true]')?.focus({preventScroll:true})
  };
  return button
}
function openRecord(item){
  const creatingSideChat=item===sideChatTab;
  if(creatingSideChat)item=createSideChat(current());
  const chat=current(),view=chat.workView??={ids:[],active:null};chat.summaryOpen=false;delete chat.workHidden;
  if(!workItems.has(chat))workItems.set(chat,new Map());
  workItems.get(chat).set(item.id,item);
  if(!view.ids.includes(item.id))view.ids.push(item.id);
  view.active=item.id;save();renderWorkbench();
  if(creatingSideChat)document.querySelector('.side-chat textarea')?.focus()
}
function renderFileDiff(file,summary,change){
  if(change.diffTruncated)file.append(element('p','quiet','本地仅缓存了部分差异，重新同步会话后可查看完整内容。'));
  if(!change.diff)return;
  const pre=element('pre','file-diff'),kind=change.kind?.type;
  const lines=change.diff.split('\n');
  if(lines.at(-1)==='')lines.pop();
  let before=1,after=1,inHunk=false,added=0,removed=0;
  for(const line of lines){
    let cls='',left='',right='';
    const hunk=kind==='update'&&/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if(hunk){
      before=Number(hunk[1]);after=Number(hunk[2]);inHunk=true;cls='diff-hunk'
    }else if(kind==='add'||inHunk&&line.startsWith('+')){
      cls='diff-add';right=after++;added++
    }else if(kind==='delete'||inHunk&&line.startsWith('-')){
      cls='diff-delete';left=before++;removed++
    }else if(inHunk&&line.startsWith(' ')){
      left=before++;right=after++
    }else if(inHunk&&!line.startsWith('\\')){
      inHunk=false
    }
    const row=element('span',cls,line);
    row.dataset.gutter=String(left).padStart(4)+' '+String(right).padStart(4);
    const fileLine=kind==='delete'?left:right;
    if(fileLine)row.dataset.fileLine=String(fileLine);
    pre.append(row)
  }
  if(added)summary.append(element('small','change-added','+'+added));
  if(removed)summary.append(element('small','change-removed','−'+removed));
  file.append(pre)
}
let summarySnapshot;
function openChangedFile(item,path,line){
  openRecord(item);
  const section=[...$('work-detail').querySelectorAll('.work-file')].find(file=>file.dataset.path===path);
  if(section){
    section.open=true;
    const target=line&&section.querySelector('[data-file-line="'+line+'"]');
    if(target){
      target.tabIndex=-1;target.focus({preventScroll:true});target.scrollIntoView({block:'center',inline:'nearest'})
    }else{
      section.querySelector('summary').focus();section.scrollIntoView({block:'nearest'});
      if(line)toast('此轮差异未包含第 '+line+' 行')
    }
  }
}
function renderThreadSummary(chat){
  const rows=[...chat.messages,...(orderedSnapshots.get(chat)||[])];
  const plan=rows.findLast(row=>row.role==='steps'||row.role==='plan');
  const files=new Map();
  for(const item of [...rows.flatMap(row=>row.items||[]),...(chat.items||[])]){
    for(const change of item.changes||[])files.set(change.path,item)
  }
  const sideRecords=attachedSideChats(chat).map(sideRecord);
  const snapshot=JSON.stringify([chat.id,chat.goal,plan,sideRecords,[...files].map(([path,item])=>[path,item.id,item.status])]);
  if(summarySnapshot===snapshot)return;
  summarySnapshot=snapshot;
  $('work-tabs').replaceChildren(element('strong','summary-title','摘要'));
  const detail=$('work-detail');detail.replaceChildren();
  if(chat.goal?.objective){
    detail.append(element('h3','summary-heading','目标'),element('p','',chat.goal.objective),element('small','quiet',goalLabel(chat.goal.status)))
  }
  if(plan)detail.append(planCard(plan));
  if(sideRecords.length){
    detail.append(element('h3','summary-heading','侧边聊天'));
    for(const record of sideRecords){
      const button=row(record.title,'message-circle',()=>openRecord(record));
      if(record.unread)markUnreadSideControl(button,record.title);
      detail.append(button)
    }
  }
  if(files.size){
    detail.append(element('h3','summary-heading','文件变更'));
    for(const [path,item] of files){
      const label=relativeChangeLabel(path,chat.cwd);
      const button=row(label,'file-text',()=>openChangedFile(item,path));
      button.title=path;detail.append(button)
    }
  }
  if(!detail.childElementCount)detail.append(element('p','quiet','此对话暂无目标、计划或文件变更。'))
}
$('header-summary').onclick=()=>{const c=current();c.summaryOpen=c.workHidden||!c.summaryOpen;delete c.workHidden;save();renderWorkbench()};
function endedActivityTurns(chat){
  const turns=new Map();
  for(const message of chat.messages){
    if(message.turn&&(message.interrupted||message.role==='status'&&['interrupted','failed'].includes(message.status))){
      turns.set(message.turn,message.interrupted?'interrupted':message.status)
    }
  }
  return turns
}
function renderWorkbench(){
  renderWorkPanel();
  const chat=current();
  if(chat?.unreadReply&&chatViewVisible($('scroller'))){
    delete chat.unreadReply;save();renderSidebarHistory()
  }
  visibleSideChat?.syncSubscription();
  renderWorkspaceSwitcher()
}
function renderWorkPanel(){
  const pane=$('workbench'),chat=current(),view=chat.workView;
  function showPanel(visible){
    pane.hidden=!visible;
    $('layout').classList.toggle('work-panel-open',visible)
  }
  const detail=$('work-detail');
  if(workChat!==chat.id){rememberWorkScroll(detail);previousDetail=null;previousTabs='';workChat=chat.id}
  const summary=!!chat.summaryOpen&&chat.messages.length>0;
  const home=!hasStartedSession(chat);
  const emptyPanel=!!chat.emptyPanelOpen&&!chat.workHidden&&!summary&&!view?.ids.length;
  const hidden=!!chat.workHidden;
  if(summary||emptyPanel)detail.classList.remove('side-chat-detail');
  const projectContext=JSON.stringify([chat.projectId,chat.cwd]);
  for(const panel of pane.querySelectorAll(':scope > [data-panel-tab]')){
    if(panel.dataset.owner!==chat.id||!view?.ids.includes(panel.dataset.panelTab)||
       (panel.dataset.panelTab===projectFilesTab.id&&panel.dataset.project!==projectContext))panel.remove();
    else panel.hidden=summary||hidden||view.active!==panel.dataset.panelTab
  }
  detail.hidden=false;
  $('header-options').hidden=home;
  WorkbenchComponents.renderPanelToggle($('home-panel-toggle'),home,emptyPanel||!hidden&&!summary&&!!view?.ids.length,toggleWorkPanel);
  if(emptyPanel){
    showPanel(true);detail.replaceChildren();
    $('work-tabs').replaceChildren(...[projectFilesTab,sideChatTab].map(tool=>fixedWorkTab(tool,chat)));
    $('work-tab-list').hidden=true;
    $('header-summary').setAttribute('aria-pressed','false');
    previousDetail=null;previousTabs='';
    return
  }
  $('work-tab-list').hidden=summary||!view?.ids.length;
  $('header-summary').setAttribute('aria-pressed',String(summary&&!hidden));
  if(hidden){showPanel(false);return}
  if(summary){rememberWorkScroll(detail);showPanel(true);previousTabs='';previousDetail=null;renderThreadSummary(chat);return}
  summarySnapshot=null;
  showPanel(!!view?.ids.length);
  if(pane.hidden){if(detail.querySelector('.panel-tool'))detail.replaceChildren();previousDetail=null;previousTabs='';return}
  const latest=chatWorkRecords(chat);
  const sideChats=attachedSideChats(chat);
  if(view.ids.includes(sideChatTab.id)&&!sideChats.length)createSideChat(chat);
  const sideRecords=new Map(sideChats.map((side,index)=>[sideRecord(side,index).id,sideRecord(side,index)]));
  const splitChats=new Map(db.chats.filter(target=>target!==chat&&!target.archived).map(target=>[splitSessionPrefix+target.id,target]));
  const openRecords=view.ids.map(id=>id.startsWith(splitSessionPrefix)?
    splitChats.has(id)&&workspaceSessionRecord(splitChats.get(id)):
    sideRecords.get(id)||panelTools.get(id)||latest.get(id)||workItems.get(chat)?.get(id)).filter(Boolean);
  if(!openRecords.length){delete chat.workView;chat.emptyPanelOpen=true;renderWorkPanel();return}
  const activeRecord=openRecords.some(r=>r.id===view.active)?view.active:openRecords.at(-1).id;
  const tabs=$('work-tabs');
  const activeSide=sideRecords.get(activeRecord);
  if(activeSide?.unread&&!document.hidden&&pane.getClientRects().length){
    const side=sideChats.find((side,index)=>sideRecord(side,index).id===activeRecord);
    delete side.unreadReply;activeSide.unread=false;save()
  }
  const activeSplit=splitChats.get(activeRecord);
  if(activeSplit?.unreadReply&&chatViewVisible(pane)){
    delete activeSplit.unreadReply;save();
    Object.assign(openRecords.find(record=>record.id===activeRecord),workspaceSessionRecord(activeSplit));
    renderSidebarHistory()
  }
  const tabState=JSON.stringify([activeRecord,chat.thread,chat.archived,openRecords.map(r=>[r.id,recordTitle(r),!!r.unread,r.harness,r.status,r.statusLabel])]);
  if(tabState!==previousTabs){
  previousTabs=tabState;tabs.replaceChildren();
  const filesRecord=openRecords.find(record=>record.id===projectFilesTab.id)||projectFilesTab;
  const primarySide=openRecords.find(record=>record.id===sideChatTab.id)||
    openRecords.find(record=>record.type==='sideChat')||sideChatTab;
  const fixed=[filesRecord,primarySide];
  const tabOrder=[...fixed,...openRecords.filter(record=>!fixed.includes(record))];
  $('work-tab-list').hidden=tabOrder.length===fixed.length;
  for(const record of tabOrder){
    const index=openRecords.indexOf(record);
    if(index<0){tabs.append(fixedWorkTab(record,chat));continue}
    const tab=element('button','work-tab');
    tab.dataset.record=record.id;
    tab.append(record.type==='workspaceSession'?sessionAgentBadge(record):icon(workIcon(record)),element('span','',record===primarySide?sideChatTab.title:recordTitle(record)));
    tab.title=recordTitle(record);tab.setAttribute('aria-pressed',String(record.id===activeRecord));
    if(record.type==='sideChat'&&record.unread)markUnreadSideControl(tab,tab.title);
    if(record.type==='workspaceSession'){
      tab.setAttribute('aria-label',[tab.title,sessionAgentIdentity(record).name,record.statusLabel].join('，'));
      if(record.status==='waiting')tab.dataset.waiting='true';
      tab.append(sessionStatusDot(record.status,record.statusLabel,'switcher-dot'))
    }
    function activate(id){
      view.active=id;save();renderWorkbench();
      const selected=tabs.querySelector('.work-tab[aria-pressed="true"]');
      selected?.focus({preventScroll:true});
      selected?.parentElement.scrollIntoView({block:'nearest',inline:'nearest'})
    }
    tab.onclick=()=>activate(record.id);
    function closeTabs(ids,fallback){
      view.ids=view.ids.filter(id=>!ids.has(id));
      for(const id of ids){
        workItems.get(chat)?.delete(id);pageStorage.removeItem(workScrollKey(chat.id,id));
        if(view.folded)delete view.folded[id]
      }
      if(!view.ids.includes(view.active))view.active=view.ids.includes(fallback)?fallback:view.ids.at(-1);
      if(!view.ids.length)chat.emptyPanelOpen=true;
      save();renderWorkbench();
      const target=pane.hidden?$('header-summary'):tabs.querySelector('.work-tab[aria-pressed="true"]');
      target?.focus({preventScroll:true})
    }
    const close=btn('关闭 '+tab.title,'x',()=>closeTabs(new Set([record.id]),openRecords[index+1]?.id||openRecords[index-1]?.id));
    function tabMenu(){
      tab.focus({preventScroll:true});
      const body=modal('标签页操作',tab);
      if(record.type==='workspaceSession')body.append(row('在主视图打开','panel-left',()=>{
        closeDialog();void openCachedChat(splitChats.get(record.id))
      }));
      if(record.type==='sideChat')body.append(row('在侧边聊天中查找','search',()=>{
        closeDialog();activate(record.id);openThreadFind()
      }));
      const others=openRecords.filter(r=>r.id!==record.id),right=openRecords.slice(index+1);
      for(const [label,targets,fallback] of [['关闭',[record],openRecords[index+1]?.id||openRecords[index-1]?.id],['关闭其他标签页',others,record.id],['关闭右侧标签页',right,record.id]]){
        const option=row(label,'x',()=>{
          closeDialog();
          closeTabs(new Set(targets.map(r=>r.id)),fallback)
        });
        option.disabled=!targets.length;body.append(option)
      }
      anchorHeaderMenu(tab)
    }
    tab.oncontextmenu=event=>{event.preventDefault();tabMenu()};
    tab.onkeydown=event=>{
      if(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10')){event.preventDefault();tabMenu();return}
      if(event.ctrlKey||event.altKey||event.metaKey||event.shiftKey)return;
      if(event.key==='Delete'&&!event.repeat){event.preventDefault();close.click()}
    };
    const isFixed=fixed.includes(record);
    const wrap=element('div','work-tab-wrap'+(isFixed?' fixed-work-tab':''));
    wrap.append(tab,close);
    tabs.append(wrap)
  }
  tabs.querySelector('.work-tab[aria-pressed="true"]')?.parentElement.scrollIntoView({block:'nearest',inline:'nearest'});
  }
  const record=openRecords.find(x=>x.id===activeRecord);
  detail.classList.toggle('side-chat-detail',record.type==='sideChat'||record.type==='workspaceSession');
  if(record===browserTab||record===projectFilesTab){
    detail.hidden=true;
    let panel=pane.querySelector(':scope > [data-panel-tab="'+record.id+'"]');
    if(!panel){
      panel=element('section',record===browserTab?'panel-tool host-browser':'panel-tool project-files-panel');
      panel.dataset.owner=chat.id;panel.dataset.panelTab=record.id;panel.dataset.project=projectContext;
      pane.append(panel);
      if(record===browserTab)mountHostBrowser(panel,chat);else mountProjectFiles(panel,chat)
    }
    panel.hidden=false;return
  }
  if(record.type==='sideChat'||record.type==='workspaceSession'){
    const identity=JSON.stringify([chat.id,chat.projectId,chat.cwd,record.id]);
    if(detail.firstElementChild?.dataset.toolIdentity!==identity){
      rememberWorkScroll(detail);previousDetail=null;
      const container=element('section','panel-tool');container.dataset.toolIdentity=identity;
      detail.replaceChildren(container);
      if(record.type==='workspaceSession'){
        resumeAgyActivity(activeSplit);mountWorkspaceSession(container,chat,activeSplit)
      }else mountSideChat(container,chat,sideChats.find((side,index)=>sideRecord(side,index).id===record.id));
    }
    return
  }
  const owner=chat.messages.findLast(m=>m.items?.some(item=>item.id===record.id));
  const ending=owner&&endedActivityTurns(chat).get(owner.turn);
  if(previousDetail&&previousDetail.ending===ending&&['id','title','type','status','output','exitCode','truncated','source','durationMs'].every(key=>record[key]===previousDetail[key])
    &&JSON.stringify(record.changes)===JSON.stringify(previousDetail.changes))return;
  const folded=new Set(previousDetail?.id===record.id?
    [...detail.querySelectorAll('.work-file:not([open])')].map(file=>file.dataset.path):view.folded?.[record.id]||[]);
  rememberWorkScroll(detail);previousDetail={...record,ending};detail.replaceChildren();
  detail.append(element('pre','work-command',recordTitle(record)));
  if(record.source)detail.append(element('p','quiet','工具来源 · '+record.source));
  if(Number.isFinite(record.durationMs))detail.append(element('p','quiet','用时 '+record.durationMs+' 毫秒'));
  if(record.truncated)detail.append(element('p','quiet',truncationLabel(record)));
  if(record.status)detail.append(element('p','quiet',activityStatus(record.status,ending)));
  if(record.changes?.length){
    for(const change of record.changes){
      const file=element('details','work-file'),summary=element('summary'),kind=change.kind?.type;
      file.dataset.path=change.path;file.open=!folded.has(change.path);
      file.ontoggle=()=>{
        if(!file.isConnected||!view.ids.includes(record.id))return;
        const paths=view.folded?.[record.id]||[];
        if(file.open===!paths.includes(change.path))return;
        (view.folded??={})[record.id]=file.open?paths.filter(path=>path!==change.path):[...paths,change.path];save()
      };
      const label=element('span','',relativeChangeLabel(change.path,chat.cwd));
      label.title=change.path;summary.append(label,element('small','quiet',changeLabels[kind]||''));
      file.append(summary);
      if(change.kind?.move_path)file.append(element('p','quiet','移动到 '+change.kind.move_path));
      renderFileDiff(file,summary,change);
      detail.append(file)
    }
  }else if(record.output)detail.append(element('pre','command-output',record.output));
  if(Number.isInteger(record.exitCode))detail.append(element('p','quiet','退出码 '+record.exitCode));
  displayedWorkView=view;
  detail.scrollTop=Number(pageStorage.getItem(workScrollKey(chat.id,record.id)))||0
}
$('work-tabs').onkeydown=event=>{
  if(event.ctrlKey||event.altKey||event.metaKey||event.shiftKey)return;
  const tabs=Array.from($('work-tabs').querySelectorAll('.work-tab:not(:disabled)'));
  const index=tabs.indexOf(event.target);
  if(index<0)return;
  const count=tabs.length;
  const next={ArrowLeft:(index+count-1)%count,ArrowRight:(index+1)%count,Home:0,End:count-1}[event.key];
  if(next!==undefined){event.preventDefault();tabs[next].click();tabs[next].focus({preventScroll:true})}
};
$('work-tab-list').onclick=()=>{
  const trigger=$('work-tab-list'),body=modal('已打开的标签页',trigger),tabs=$('work-tabs');
  for(const tab of tabs.querySelectorAll('.work-tab')){
    const id=tab.dataset.record,active=tab.getAttribute('aria-pressed')==='true';
    const choice=row(tab.title,active?'check':'file-text',()=>{
      closeDialog();
      Array.from(tabs.querySelectorAll('.work-tab')).find(item=>item.dataset.record===id)?.click()
    });
    choice.title=tab.title;choice.setAttribute('aria-current',String(active));body.append(choice)
  }
  anchorHeaderMenu(trigger);body.querySelector('[aria-current=true]')?.focus();
  body.onkeydown=e=>{
    const choices=Array.from(body.children),i=choices.indexOf(document.activeElement);
    const index={Home:0,End:choices.length-1,ArrowDown:(i+1)%choices.length,ArrowUp:(i+choices.length-1)%choices.length}[e.key];
    if(index!==undefined){e.preventDefault();choices[index]?.focus()}
  }
};
function toggleWorkPanel(){
  const chat=current();
  const showingTabs=!$('workbench').hidden&&!chat.summaryOpen;
  chat.summaryOpen=false;
  chat.workHidden=showingTabs;
  chat.emptyPanelOpen=!showingTabs&&!chat.workView?.ids.length;
  save();renderWorkbench()
}
$('work-hide').onclick=()=>{
  rememberWorkScroll($('work-detail'));current().workHidden=true;save();renderWorkbench();$('home-panel-toggle').firstElementChild?.focus()
};
$('work-close').onclick=()=>{
  const chat=current();
  if(chat.summaryOpen)chat.summaryOpen=false;
  else{
    for(const id of chat.workView?.ids||[])pageStorage.removeItem(workScrollKey(chat.id,id));
    delete chat.workView;delete chat.emptyPanelOpen;delete chat.workHidden;workItems.delete(chat)
  }
  save();renderWorkbench()
};
const workResize=$('work-resize');
let preferredWorkWidth=db.workWidth;
function workWidth(width){
  preferredWorkWidth=width;
  const layout=$('layout'),pane=$('workbench');
  const rail=$('app-rail').getBoundingClientRect().width;
  const sidebar=db.collapsed?(document.body.classList.contains('android-receiver')?0:60):parseFloat(document.documentElement.style.getPropertyValue('--rail'))||252;
  const requested=Math.max(250,width||380);
  const splitVisible=!pane.hidden&&!layout.classList.contains('plugins-open');
  const compact=!mobile.matches&&splitVisible&&!db.collapsed&&innerWidth-rail-sidebar<360+Math.min(requested,380);
  layout.classList.toggle('compact-review',compact);
  if(!compact&&!mobile.matches)layout.classList.remove('drawer');
  const max=Math.max(250,innerWidth-rail-(compact?0:sidebar)-360);
  const value=Math.min(max,requested);
  $('workbench').style.setProperty('--work-width',value+'px');
  workResize.setAttribute('aria-valuemin',250);workResize.setAttribute('aria-valuemax',max);
  workResize.setAttribute('aria-valuenow',value);return value
}
const syncWorkWidth=()=>workWidth(preferredWorkWidth);
new MutationObserver(syncWorkWidth).observe($('workbench'),{attributes:true,attributeFilter:['hidden']});
new ResizeObserver(syncWorkWidth).observe($('side'));
syncWorkWidth();window.addEventListener('resize',syncWorkWidth);
enablePaneDrag(workResize,-1,workWidth,width=>{db.workWidth=width;save()},()=>workWidth(db.workWidth));
workResize.onkeydown=e=>{if(!['ArrowLeft','ArrowRight'].includes(e.key))return;e.preventDefault();db.workWidth=workWidth(Number(workResize.getAttribute('aria-valuenow'))+(e.key==='ArrowLeft'?8:-8));save()};
function activityStatus(status,ending){
  if(status==='inProgress'&&ending)return (ending==='interrupted'?'本轮已停止':'本轮失败')+'，操作结果未确认';
  return ({pending:'等待执行',inProgress:'执行中',completed:'已完成',failed:'失败',declined:'已拒绝',interrupted:'已停止'})[status]||status||''}
const activityIcons={commandExecution:'terminal',fileChange:'file-text',webSearch:'search',mcpToolCall:'server',dynamicToolCall:'server'};
function groupAgyActivityHistory(chat,rows){
  if(!isAntigravity(chat))return rows;
  const grouped=[];
  for(const row of rows){
    const last=grouped.at(-1);
    if(row.role==='activity'&&last?.role==='activity'&&row.turn===last.turn){
      if(!last.groupedAgyActivity){
        grouped[grouped.length-1]={...last,groupedAgyActivity:true,items:[...last.items]};
      }
      grouped.at(-1).items.push(...row.items);
    }else grouped.push(row)
  }
  return grouped
}
function truncationLabel(record){
  return record.type==='commandExecution'?'此处显示最近的命令输出':'此处显示工具输出的最后 16384 个字符'
}
function activityHeading(items,ending){
  if(items.length>1&&items.every(item=>item.source==='antigravity'))return '执行记录 · '+items.length+' 条';
  if(items.length===1&&items[0].source==='antigravity'){
    const item=items[0];
    if(item.type==='agyThought')return ['思考过程',(item.output||'').trim().split('\n').at(-1)?.slice(0,100)].filter(Boolean).join(' · ');
    const state=activityStatus(item.status,ending);
    return (state?state+' · ':'')+item.title
  }
  const names=[];
  for(const type of new Set(items.map(item=>item.type))){
    const group=items.filter(item=>item.type===type);
    const running=!ending&&group.some(item=>item.status==='inProgress');
    const done=group.every(item=>item.status==='completed');
    let name;
    if(type==='commandExecution')name=running?'正在运行命令':done?'运行了命令':'命令执行记录';
    if(type==='webSearch')name=running?'正在搜索网页':'网页搜索';
    if(type==='mcpToolCall'||type==='dynamicToolCall')name=running?'正在调用工具':done?'调用了工具':'工具调用';
    if(type==='fileChange'){
      const paths=new Set(group.flatMap(item=>(item.changes||[]).map(change=>change.path).filter(Boolean)));
      name=running?'正在编辑文件':done&&paths.size?(paths.size===1?'编辑了一个文件':'编辑了 '+paths.size+' 个文件'):'文件变更'
    }
    if(!names.includes(name||'执行记录'))names.push(name||'执行记录')
  }
  return names.join('、')||'执行记录'
}
function disclosureKey(chat,turn,item){
  return 'codex-chat-disclosure:'+JSON.stringify([chat.id,turn,item])
}
function disclosureOpen(key){
  try{return pageStorage.getItem(key)==='1'}catch{return false}
}
function rememberDisclosure(key,open){
  try{if(open)pageStorage.setItem(key,'1');else pageStorage.removeItem(key)}catch{}
}
function activity(items,ending,turn,details=element('details','timeline'),chat=current()){
  details.classList.toggle('agy-timeline',items[0]?.source==='antigravity');
  if(turn&&items[0]?.id){
    const key=disclosureKey(chat,turn,items[0].id);
    if(details.dataset.disclosure!==key){
      details.dataset.disclosure=key;details.open=disclosureOpen(key);
      details.disclosureObserver?.disconnect();
      details.disclosureObserver=new MutationObserver(()=>rememberDisclosure(key,details.open));
      details.disclosureObserver.observe(details,{attributes:true,attributeFilter:['open']})
    }
  }
  let summary=details.querySelector('summary');
  if(!summary){summary=element('summary');summary.append(element('i'),element('span'));details.append(summary)}
  const kind=activityIcons[items[0]?.type]||'server';
  if(summary.dataset.kind!==kind){summary.firstChild.replaceChildren(icon(kind));summary.dataset.kind=kind}
  const heading=activityHeading(items,ending);
  if(summary.lastChild.textContent!==heading)summary.lastChild.textContent=heading;
  const existing=new Map([...details.querySelectorAll('.timeline-record')].map(node=>[node.dataset.key,node]));
  let previous=summary;
  for(const [index,item] of items.entries()){
    const key=String(item.id??index);
    let record=existing.get(key);existing.delete(key);
    if(!record){
      record=element('div','timeline-record');record.dataset.key=key;
      const line=element('div','timeline-line');
      line.append(icon(activityIcons[item.type]||'server'),element('code'),element('small','quiet'));
      if(chat===current()&&item.type!=='agyThought')line.append(btn('在工作区打开执行记录','panel-left',()=>openRecord(record.item)));
      record.append(line,element('small','quiet',truncationLabel(item)),element('pre','command-output'),element('small','quiet'))
    }
    record.item=item;
    const [line,truncation,output,exit]=record.children,title=recordTitle(item),state=activityStatus(item.status,ending);
    if(line.children[1].textContent!==title)line.children[1].textContent=title;
    if(line.children[2].textContent!==state)line.children[2].textContent=state;
    truncation.hidden=!item.truncated;output.hidden=!item.output;
    let inputs=record.querySelector('.agy-tool-input');
    if(item.input||item.locations?.length){
      if(!inputs){inputs=element('pre','command-output agy-tool-input');record.append(inputs)}
      const value=[...(item.locations||[]),item.input].filter(Boolean).join('\n');
      if(inputs.textContent!==value)inputs.textContent=value
    }
    const text=item.output||'',old=output.firstChild;
    if(old&&text.startsWith(old.data)){if(text.length>old.length)old.appendData(text.slice(old.length))}
    else if(old||text)output.textContent=text;
    exit.hidden=!Number.isInteger(item.exitCode);
    const code=exit.hidden?'':'退出码 '+item.exitCode;if(exit.textContent!==code)exit.textContent=code;
    if(previous.nextSibling!==record)details.insertBefore(record,previous.nextSibling);
    previous=record
  }
  for(const obsolete of existing.values())obsolete.remove();
  return details
}
function renderAnswer(body,text,wrapped=new Set()){
  body.innerHTML=window.renderMarkdown(text||'');
  decorateAnswer(body,wrapped,0)
}
function resolveChatFile(path,cwd){
  const drive=/^\/?([a-z]):[\\/]/i;
  const windows=drive.test(path)||drive.test(cwd||'');
  if(windows){
    path=path.replace(/\\/g,'/').replace(/^\/(?=[a-z]:\/)/i,'');
    cwd=(cwd||'').replace(/\\/g,'/').replace(/^\/(?=[a-z]:\/)/i,'')
  }
  let prefix='/';
  if(windows&&drive.test(path))prefix=path.slice(0,2)+'/';
  else if(windows)prefix=cwd.slice(0,2)+'/';
  else if(!path.startsWith('/')&&!cwd?.startsWith('/'))return path;
  const full=drive.test(path)?path.slice(2):path.startsWith('/')?path:(windows?cwd.slice(2):cwd)+'/'+path;
  const parts=[];
  for(const part of full.split('/')){
    if(part==='..')parts.pop();
    else if(part&&part!=='.')parts.push(part)
  }
  return prefix+parts.join('/')
}
function chatFileTarget(href){
  if(!href||href.startsWith('//')||href.startsWith('#')||href.startsWith('?'))return;
  const [rawPath,fragment]=href.split('#');
  const suffix=/:([1-9]\d*)(?::([1-9]\d*))?(?:-([1-9]\d*)(?::([1-9]\d*))?)?$/.exec(rawPath);
  const filename=suffix?rawPath.slice(0,suffix.index):rawPath;
  if(/^[a-z][a-z0-9+.-]*:/i.test(filename)&&!(/^[a-z]:(?:[\\/]|%5c)/i.test(filename)))return;
  const fragmentLines=/^L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(fragment||'');
  return {filename,line:suffix?.[1]??fragmentLines?.[1],column:suffix?.[2],
    endLine:suffix?.[3]??fragmentLines?.[2],endColumn:suffix?.[4]}
}
$('messages').addEventListener('click',event=>handleAnswerLink(event,current(),current()));
function openFileAtPath(owner,root,path,line=null){
  if(!root)return false;
  const prefix=resolveChatFile(root,root).replace(/\/+$/,'')+'/';
  const normalized=resolveChatFile(path,root);
  const windows=isWindowsRoot(root);
  if(!(windows?normalized.toLowerCase():normalized).startsWith(windows?prefix.toLowerCase():prefix)||normalized.length===prefix.length)return false;
  owner.projectFile={cwd:root,path:normalized.slice(prefix.length),line:Number(line)||null};
  $('workbench').querySelector(':scope > .project-files-panel')?.remove();
  openRecord(projectFilesTab);return true
}
function openUploadedFile(chat,owner,path,root=chat.cwd){
  if(!openFileAtPath(owner,root,path))toast('无法在当前项目中打开此附件')
}
const markdownFile=/\.(?:md|markdown)$/i;
let markdownReader;
function readMarkdownFile(request,line=null,openOther=null){
  if(markdownReader?.open){markdownReader.close();markdownReader.remove()}
  const dialog=element('dialog','markdown-reader');
  markdownReader=dialog;
  const controller=new AbortController();
  dialog.addEventListener('close',()=>{controller.abort();dialog.remove();if(markdownReader===dialog)markdownReader=null},{once:true});
  const header=element('header','markdown-reader-head'),title=element('h2','',request.path.split(/[\\/]/).pop());
  const close=btn('关闭阅读','x',()=>dialog.close(),'icon'),toggle=element('button','markdown-reader-toggle','查看 Markdown 源码');
  toggle.type='button';toggle.disabled=true;
  title.id='markdown-reader-title';dialog.setAttribute('aria-labelledby',title.id);
  const content=element('div','markdown-reader-content'),status=element('p','quiet','正在读取文件…');
  status.setAttribute('role','status');content.append(status);
  header.append(close,title,toggle);dialog.append(header,content);document.body.append(dialog);dialog.showModal();
  void (async()=>{
    try{
      const response=await deviceFetch('/api/project-file-snapshot',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(request),signal:controller.signal});
      const data=await response.json();
      if(!response.ok||typeof data.text!=='string')throw Error(data.error||'无法读取 Markdown 文件');
      if(!dialog.open)return;
      const preview=element('article','answer project-markdown'),pre=element('pre','snapshot-code',data.text);
      renderAnswer(preview,data.text);
      preview.onclick=event=>{
        const link=event.target.closest('a'),target=chatFileTarget(link?.getAttribute('href'));
        if(!target)return;
        event.preventDefault();
        let filename;
        try{filename=decodeURIComponent(target.filename)}catch{return}
        const directory=request.path.replace(/[\\/][^\\/]+$/,'');
        const path=resolveChatFile(filename,directory);
        if(!projectRootFor(path,[request.root])){toast('文件不在当前项目中');return}
        if(markdownFile.test(path))readMarkdownFile({...request,path},Number(target.line)||null,openOther);
        else if(openOther){dialog.close();openOther(path,Number(target.line)||null)}
      };
      function showSource(source){
        preview.hidden=source;pre.hidden=!source;
        toggle.textContent=source?'查看 Markdown 预览':'查看 Markdown 源码';
        content.scrollTop=0
      }
      if(line){
        const lines=data.text.split(/\r?\n/);
        if(lines[line-1]!==undefined)pre.replaceChildren(
          line>1?lines.slice(0,line-1).join('\n')+'\n':'',element('mark','',lines[line-1]||' '),
          line<lines.length?'\n'+lines.slice(line).join('\n'):'')
      }
      toggle.disabled=false;toggle.onclick=()=>showSource(pre.hidden);
      content.replaceChildren(preview,pre);showSource(!!line);
      pre.querySelector('mark')?.scrollIntoView({block:'nearest'})
    }catch(error){if(dialog.open)status.textContent=error.message}
  })()
}
function handleAnswerLink(event,chat,owner){
  const link=event.target.closest('.answer a,.live-answer a');
  const thumbnail=link?.querySelector('.reply-project-image');
  if(thumbnail){
    event.preventDefault();
    const body=openAttachmentPreview(thumbnail.src,thumbnail.alt);
    const source=projectImageSources.get(thumbnail);
    if(source)body.append(projectDownloadButton(source.request,source.data));
    return
  }
  const href=link?.getAttribute('href');
  if(hostBrowserAddress(href)){
    event.preventDefault();owner.browserAddress=href;
    $('workbench').querySelector(':scope > .host-browser')?.remove();
    openRecord(browserTab);return
  }
  const target=chatFileTarget(href);
  if(!target)return;
  event.preventDefault();
  const {filename,line}=target;
  let path;
  const turn=link.closest('.answer,.live-answer').dataset.turn;
  try{path=resolveChatFile(decodeURIComponent(filename),chat.cwd)}catch{toast('文件路径编码无效');return}
  if(chat.cwd&&markdownFile.test(path)){
    const root=projectRootFor(chat.cwd,(db.hostProjects||[]).flatMap(project=>project.roots))||chat.cwd;
    if(projectRootFor(path,[root])){
      readMarkdownFile({root,path,thread:chat.thread,workspace:chat.cwd,workingTree:true},Number(line)||null,
        (path,line)=>openFileAtPath(owner,chat.cwd,path,line));
      return
    }
  }
  if(!line && /\.(?:apk|zip|tgz|gz|7z|rar|pdf|docx?|xlsx?|pptx?|bin)$/i.test(path) && projectRootFor(path,[chat.cwd].filter(Boolean))){
    const body=modal(path.split('/').pop());
    const root=projectRootFor(chat.cwd,(db.hostProjects||[]).flatMap(project=>project.roots))||chat.cwd;
    body.append(projectDownloadButton({root,path,workspace:chat.cwd,thread:chat.thread,workingTree:true}));
    body.append(row('查看文件','file-text',()=>{closeDialog();openFileAtPath(owner,chat.cwd,path,line)}));
    return
  }
  const pathKey=name=>/^[a-z]:\//i.test(name)?name.toLowerCase():name;
  const rows=[...chat.messages,...(orderedSnapshots.get(chat)||[])];
  const items=rows.filter(row=>row.turn===turn).flatMap(row=>row.items||[]);
  if(chat.pending&&turn===chat.turn)items.push(...(chat.items||[]));
  for(const item of items.reverse()){
    const match=item.changes?.find(change=>[change.path,change.kind?.move_path].some(name=>name&&pathKey(resolveChatFile(name,chat.cwd))===pathKey(path)));
    if(match){openChangedFile(item,match.path,line);return}
  }
  if(openFileAtPath(owner,chat.cwd,path,line))return;
  const body=modal('主机文件');
  body.append(element('p','',path));
  const roots=(db.hostProjects||[]).flatMap(project=>project.roots);
  const cwd=chat.cwd&&pathKey(resolveChatFile(chat.cwd,chat.cwd));
  const root=roots.filter(dir=>{
    const base=pathKey(resolveChatFile(dir,dir)),prefix=base.endsWith('/')?base:base+'/';
    return pathKey(path).startsWith(prefix)&&(cwd===base||cwd?.startsWith(prefix))
  }).sort((a,b)=>b.length-a.length)[0];
  if(!root){body.append(element('p','quiet','本轮没有此文件的变更记录可预览。'));return}
  const preview=element('button','modal-row',nativePermissionMode?'查看工作区文件':nativePermissionMode===false?'查看 Git 暂存区版本':'查看主机文件');
  body.append(preview);
  preview.onclick=async()=>{
    preview.disabled=true;preview.textContent='正在读取主机文件…';
    try{
      const request={root,path,thread:chat.thread};
      const response=await deviceFetch('/api/project-file-snapshot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request)});
      const data=await response.json();
      if(!response.ok)throw Error(data.error||'无法读取文件');
      if(!preview.isConnected)return;
      if(typeof data.text!=='string'){
        const result=element('div');appendBinaryPreview(result,request,data);
        result.append(projectFileActions(request,data));preview.replaceWith(result);return
      }
      const pre=element('pre','snapshot-code'),lines=data.text.split(/\r?\n/);
      const version=data.source==='working-tree'?'工作区文件':'Git 暂存区版本';
      const selected=Number(line);
      const before=lines.slice(0,selected-1),after=lines.slice(selected);
      if(selected>=1&&selected<=lines.length){
        const mark=element('mark','',lines[selected-1]||' ');mark.tabIndex=-1;
        pre.append(before.length?before.join('\n')+'\n':'',mark,after.length?'\n'+after.join('\n'):'');
        preview.replaceWith(element('p','quiet',version+' · 第 '+selected+' 行'),pre);
        mark.focus({preventScroll:true});mark.scrollIntoView({block:'nearest'})
      }else{
        pre.textContent=data.text;preview.replaceWith(element('p','quiet',line?version+' · 指定行已超出文件范围':version),pre)
      }
      body.append(projectFileActions(request,data))
    }catch(error){preview.disabled=false;preview.textContent='重新读取主机文件';if(preview.isConnected)toast(error.message)}
  }

}
const projectImageSources=new WeakMap();
const imagePreviews=new IntersectionObserver(entries=>{
  for(const entry of entries){
    if(!entry.isIntersecting)continue;
    imagePreviews.unobserve(entry.target);
    void loadProjectImage(entry.target)
  }
});
const imageChanges=new MutationObserver(records=>{
  for(const record of records){
    for(const [nodes,added] of [[record.removedNodes,false],[record.addedNodes,true]]){
      for(const node of nodes){
        if(node.nodeType!==1)continue;
        const links=node.matches('a[data-project-image]')?[node]:node.querySelectorAll('a[data-project-image]');
        for(const link of links){
          if(added&&link.isConnected&&!link.querySelector('img'))imagePreviews.observe(link);
          else if(!link.isConnected)imagePreviews.unobserve(link)
        }
      }
    }
  }
});
for(const id of ['messages','workbench'])imageChanges.observe($(id),{childList:true,subtree:true});
async function loadProjectImage(link){
  if(!link.closest('.answer,.live-answer'))return;
  const chat=link.closest('.side-chat')?visibleSideChat?.chat:current();
  if(!chat?.cwd)return;
  try{
    const file=resolveChatFile(decodeURIComponent(link.getAttribute('href')),chat.cwd);
    const root=resolveChatFile(chat.cwd,chat.cwd).replace(/\/+$/,'')+'/';
    const normalize=value=>isWindowsRoot(root)?value.toLowerCase():value;
    if(!normalize(file).startsWith(normalize(root)))return;
    const projectRoot=projectRootFor(chat.cwd,(db.hostProjects||[]).flatMap(project=>project.roots))||chat.cwd;
    const request={root:projectRoot,workspace:chat.cwd,path:projectEntryPath(chat.cwd,file.slice(root.length)),thread:chat.thread,workingTree:true};
    const response=await deviceFetch('/api/project-file-snapshot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request)});
    if(!response.ok||!link.isConnected)return;
    const data=await response.json();
    if(!link.isConnected||!['image/png','image/jpeg','image/gif','image/webp','image/bmp','image/avif'].includes(data.mime)||typeof data.data!=='string')return;
    const img=element('img','reply-project-image');img.alt=link.textContent;
    projectImageSources.set(img,{request,data:{version:data.version,mime:data.mime}});
    img.onload=()=>{if(link.isConnected){link.replaceChildren(img);link.title=img.alt}};
    img.src='data:'+data.mime+';base64,'+data.data;
  }catch{/* The file link remains available when inline preview fails. */}
}
function decorateAnswer(body,wrapped,startIndex){
  for(const link of body.querySelectorAll('a')){
    link.rel='noopener noreferrer';link.target='_blank';
    const href=link.getAttribute('href'),file=chatFileTarget(href);
    if(file){
      const {filename,line,column,endLine,endColumn}=file;
      const location=[];
      if(line)location.push(endLine&&line!==endLine?`lines ${line}-${endLine}`:`line ${line}`);
      if(column)location.push(endColumn&&column!==endColumn?`columns ${column}-${endColumn}`:`column ${column}`);
      const suffix=location.length?' ('+location.join(', ')+')':'';
      const basename=filename.split(/[\\/]/).pop()||filename;
      const label=link.textContent.trim();
      if(!label||label===href||label===filename+suffix)link.textContent=basename+suffix;
      else if(suffix&&!label.endsWith(suffix)){
        const labelFile=chatFileTarget(label);
        if(labelFile?.line&&labelFile.filename.split(/[\\/]/).pop()===basename)link.textContent=labelFile.filename;
        link.append(suffix)
      }
      const name=/\.ts$/i.test(filename)?'file-typescript':/\.toml$/i.test(filename)?'file-config':
        /[\\/]$/.test(filename)?'folder-closed':'file-reference';
      link.title=filename+suffix;
      link.classList.add('chat-file-link');link.prepend(icon(name))
    }
  }
  let index=startIndex;
  for(const code of body.querySelectorAll('pre > code')){
    const blockIndex=index++;
    const pre=code.parentElement,block=element('div','code-block'),bar=element('div','code-toolbar');
    const language=Array.from(code.classList).find(name=>name.startsWith('language-'))?.slice(9);
    const wrap=element('button','wrap-code','换行');wrap.type='button';
    const update=()=>{
      const on=wrapped.has(blockIndex);pre.classList.toggle('wrapped',on);
      wrap.setAttribute('aria-pressed',String(on));wrap.title=on?'关闭自动换行':'开启自动换行'
    };
    wrap.onclick=()=>{if(wrapped.has(blockIndex))wrapped.delete(blockIndex);else wrapped.add(blockIndex);update()};
    update();bar.append(element('span','code-language',language||''),wrap,copyButton('复制代码',()=>code.textContent));
    pre.replaceWith(block);block.append(bar,pre)
  }
  return index
}
const liveMarkdown=new WeakMap();
function renderLiveAnswer(body,text,wrapped,streaming=true){
  const blocks=window.renderMarkdownBlocks(text||'',streaming),previous=liveMarkdown.get(body)||[];
  let start=0;
  while(start<blocks.length&&previous[start]?.html===blocks[start])start++;
  const template=document.createElement('template');
  if(start<blocks.length&&previous[start]){
    template.innerHTML=blocks[start];
    const old=previous[start].nodes.find(n=>n.nodeType===1),next=template.content.firstElementChild;
    const plain=node=>node?.matches('p')&&node.childNodes.length===1&&node.firstChild.nodeType===3;
    const oldCode=old?.matches('.code-block')?old.querySelector('pre>code'):null;
    const nextCode=next?.matches('pre')?next.querySelector(':scope>code'):null;
    if(plain(old)&&plain(next)&&next.textContent.startsWith(old.textContent)){
      old.firstChild.appendData(next.textContent.slice(old.textContent.length));
      previous[start].html=blocks[start];start++
    }else if(oldCode&&nextCode&&oldCode.className===nextCode.className){
      const before=oldCode.textContent,after=nextCode.textContent;
      let common=0;
      while(common<before.length&&common<after.length&&before[common]===after[common])common++;
      if(oldCode.firstChild)oldCode.firstChild.replaceData(common,before.length-common,after.slice(common));
      else oldCode.append(after);
      previous[start].html=blocks[start];start++
    }else if(old?.matches('table')&&next?.matches('table')&&old.tBodies[0]&&next.tBodies[0]){
      // Keep the scroll container and unchanged rows while a wide table is streaming.
      decorateAnswer(next,wrapped,0);
      if(!old.tHead?.isEqualNode(next.tHead)){
        if(old.tHead)old.tHead.remove();
        if(next.tHead)old.prepend(next.tHead)
      }
      const existing=old.tBodies[0],incoming=next.tBodies[0];
      let first=0;
      while(existing.childNodes[first]?.isEqualNode(incoming.childNodes[first]||null))first++;
      while(existing.childNodes.length>first)existing.lastChild.remove();
      while(incoming.childNodes.length>first)existing.append(incoming.childNodes[first]);
      previous[start].html=blocks[start];start++
    }
  }
  for(const block of previous.splice(start))for(const node of block.nodes)node.remove();
  let codeIndex=previous.at(-1)?.endIndex||0;
  for(const html of blocks.slice(start)){
    template.innerHTML=html;
    codeIndex=decorateAnswer(template.content,wrapped,codeIndex);
    previous.push({html,nodes:Array.from(template.content.childNodes),endIndex:codeIndex});
    body.append(template.content)
  }
  liveMarkdown.set(body,previous)
}
const messageWrap=new WeakMap();
const userTextObserver=new ResizeObserver(entries=>{
  for(const {target,contentRect} of entries){
    const container=target.parentElement?.parentElement;
    if(!target.isConnected){userTextObserver.unobserve(target);continue}
    if(!contentRect.width)continue;
    const line=parseFloat(getComputedStyle(target).lineHeight);
    const long=contentRect.height>20*line+1||target.textContent.length>10240;
    let toggle=container.querySelector('.user-text-toggle');
    if(!long){
      toggle?.remove();container.classList.remove('truncated');continue
    }
    container.style.setProperty('--collapsed-user-height',19*line+'px');
    if(toggle)continue;
    toggle=element('button','user-text-toggle');toggle.type='button';
    target.id='user-text-'+crypto.randomUUID();toggle.setAttribute('aria-controls',target.id);
    const update=open=>{
      container.classList.toggle('truncated',!open);toggle.setAttribute('aria-expanded',String(open));
      const label=open?'收起':'显示更多';toggle.setAttribute('aria-label',label);
      toggle.replaceChildren(document.createTextNode(label),icon('chevron-down'))
    };
    toggle.onclick=()=>update(toggle.getAttribute('aria-expanded')!=='true');
    update(false);container.append(toggle)
  }
});
function userMessageText(value,chat=current(),owner=current()){
  const body=element('div','user-text'),viewport=element('div','user-text-viewport'),text=element('div','',value);
  if(value.includes(uploadedPathPrefix)){
    text.replaceChildren();
    value.split('\n').forEach((line,i)=>{
      if(i)text.append('\n');
      if(!line.startsWith(uploadedPathPrefix)){text.append(line);return}
      const path=line.slice(uploadedPathPrefix.length),name=path.split(/[\\/]/).pop()||path;
      const file=element('button','history-attachment',name);file.type='button';
      file.prepend(icon('file-text'));file.title=path;file.setAttribute('aria-label','打开主机文件 '+name);
      file.onclick=()=>openUploadedFile(chat,owner,path);text.append(file)
    })
  }
  viewport.append(text);body.append(viewport);userTextObserver.observe(text);
  return body
}
function voiceHandoffTranscript(text){
  if(!text?.startsWith('<realtime_delegation>')||!text.trimEnd().endsWith('</realtime_delegation>'))return null;
  const xml=new DOMParser().parseFromString(text,'application/xml'),root=xml.documentElement;
  if(root.tagName!=='realtime_delegation'||root.children.length!==3)return null;
  const [source,input,delta]=root.children;
  if(source.tagName!=='source'||source.textContent!=='transcript_tail_flush'||input.tagName!=='input'||delta.tagName!=='transcript_delta'||delta.children.length)return null;
  return delta.textContent.trim()||null
}
function userBubble(m){
  const group=element('div','user-turn'),bubble=element('div','msg user-msg');
  const {text:display,imagePaths}=userDisplay(m);
  if(display){
    const transcript=voiceHandoffTranscript(display);
    if(transcript)bubble.append(element('strong','voice-transcript-label','语音对话记录'));
    bubble.append(userMessageText(transcript||display));
    if(transcript){
      const original=element('details','voice-original');
      original.append(element('summary','','查看原始记录'),element('pre','',m.text));bubble.append(original)
    }
  }
  appendUserImages(bubble,m.images,imagePaths);
  if(m.cachedImagesOmitted)bubble.append(element('small','quiet','图片将在同步主机记录后显示'));
  group.append(bubble);
  if(m.text){const actions=element('div','actions user-actions');actions.append(copyButton('复制消息',()=>m.text));if(devicePath&&current().cwd&&sessionRef(current()).sessionId)actions.append(delegateButton(current(),m.text));group.append(actions)}
  return group
}
const orderedSnapshots=new WeakMap();
function withKnownSteps(c,history){
  const rows=history.slice();
  for(const end of history.filter(m=>m.role==='status'&&m.status==='interrupted')){
    const inTurn=rows.filter(m=>m.turn===end.turn);
    const known=new Set(inTurn.flatMap(m=>(m.items||[]).map(item=>item.id)));
    const local=c.messages.filter(m=>m.turn===end.turn);
    for(const [index,message] of local.entries()){
      const missing=(message.items||[]).filter(item=>item.id&&item.type==='fileChange'&&!known.has(item.id));
      if(!missing.length)continue;
      const following=local.slice(index+1).find(m=>m.role==='assistant'&&m.text&&inTurn.some(row=>row.role==='assistant'&&row.text===m.text));
      const anchor=following?inTurn.find(m=>m.role==='assistant'&&m.text===following.text):end;
      rows.splice(rows.indexOf(anchor),0,{role:'activity',turn:end.turn,items:missing});
      for(const item of missing)known.add(item.id)
    }
  }
  for(const plan of c.messages.filter(m=>m.role==='steps')){
    if(rows.some(m=>m.turn===plan.turn&&m.role==='steps'))continue;
    const first=rows.findIndex(m=>m.turn===plan.turn);if(first<0)continue;
    const after=c.messages.slice(c.messages.indexOf(plan)+1).find(m=>m.turn===plan.turn&&m.role==='assistant');
    const next=after?rows.findIndex(m=>m.turn===plan.turn&&m.role==='assistant'&&m.text===after.text):-1;
    const end=rows.findLastIndex(m=>m.turn===plan.turn)+1;
    rows.splice(next<0?end:next,0,plan)
  }
  let prefix=0;
  while(prefix<rows.length&&prefix<c.messages.length&&
    JSON.stringify(rows[prefix])===JSON.stringify(c.messages[prefix])){
    rows[prefix]=c.messages[prefix];prefix++
  }
  return prefix===rows.length&&prefix===c.messages.length?c.messages:rows
}
function planCard(row){
  const card=element('section','turn-plan'),heading=element('strong','',row.role==='steps'?'步骤计划':'建议计划');
  card.setAttribute('aria-label',heading.textContent);card.append(heading);
  if(row.role==='plan'){
    const body=element('div','answer');renderAnswer(body,row.text);card.append(body);return card
  }
  if(row.explanation)card.append(element('p','',row.explanation));
  const list=element('ol','plan-steps'),labels={pending:'待处理',inProgress:'进行中',completed:'已完成'};
  for(const step of row.steps){
    const li=element('li'),status=element('span','plan-status',labels[step.status]||step.status);
    li.dataset.status=step.status;li.append(status,element('span','',step.step));list.append(li)
  }
  card.append(list);return card
}
function orderedMessages(c,j){
  const rows=[],tools=new Map((j.progress?.items||[]).map(item=>[item.id,item]));
  for(const {kind,id,part} of j.order){
    if(kind==='assistant'){
      const text=j.parts?.[part]??(j.progress?.activeItem===id?j.progress.message:'');
      if(text)rows.push({role:'assistant',turn:j.turn,id,text})
    }else if(kind==='steps'&&j.stepPlan){
      rows.push({role:'steps',turn:j.turn,id,...j.stepPlan})
    }else if(kind==='plan'&&j.proposedPlans?.[id]){
      rows.push({role:'plan',turn:j.turn,id,text:j.proposedPlans[id]})
    }else if(kind==='user'){
      const user=c.messages.find(m=>m.clientId===id);if(user)rows.push(user)
    }else if(kind==='activity'&&tools.has(id)){
      const last=rows.at(-1);
      if(last?.role==='activity')last.items.push(tools.get(id));
      else rows.push({role:'activity',turn:j.turn,id,items:[tools.get(id)]})
    }
  }
  return rows
}
function renderOrderedTurn(container,rows){
  const existing=new Map([...container.children].map(node=>[node.dataset.key,node]));
  let previous=null;
  for(const row of rows){
    const key=row.role+'-'+(row.clientId||row.id);
    const node=existing.get(key)||element('div','turn-entry');existing.delete(key);node.dataset.key=key;
    const content=row.role==='assistant'?row.text:JSON.stringify(row);
    if(node.rendered!==content){
      if(row.role==='assistant'){
        node.className='turn-entry msg live-answer';node.dataset.turn=row.turn||'';node.wraps??=new Set();renderLiveAnswer(node,row.text,node.wraps)
      }else if(row.role==='activity'){
        const details=activity(row.items,null,row.turn||current().turn,node.firstElementChild||undefined);
        if(!details.parentNode)node.append(details)
      }else if(row.role==='steps'||row.role==='plan')node.replaceChildren(planCard(row));
      else node.replaceChildren(userBubble(row));
      node.rendered=content
    }
    const next=previous?previous.nextSibling:container.firstChild;
    if(next!==node)container.insertBefore(node,next);previous=node
  }
  for(const node of existing.values())node.remove()
}
let historyRender,liveRender;
function syncTurnDetails(root,chat,rows){
  const workByTurn=new Map(),groups=new Map();
  for(const [index,row] of rows.entries()){
    if(!row.turn||row.role==='user')continue;
    if(row.role==='assistant'&&!row.interrupted&&Number.isSafeInteger(row.turnDurationMs)){
      const work=workByTurn.get(row.turn);
      if(work?.length)groups.set(work[0],{turn:row.turn,time:row.turnDurationMs,indices:work,final:index});
      continue
    }
    if(['activity','steps','plan','assistant'].includes(row.role)){
      if(!workByTurn.has(row.turn))workByTurn.set(row.turn,[]);
      workByTurn.get(row.turn).push(index)
    }
  }
  // A row still occupies one history slot when its disclosure is mounted.
  for(let i=0;i<rows.length;i++){
    const slot=root.children[i];
    if(slot.classList.contains('turn-disclosure')&&!groups.has(i)){
      const content=slot.lastElementChild;content.hidden=false;content.removeAttribute('data-turn-hidden');slot.replaceWith(content)
    }else if(slot.hasAttribute('data-turn-hidden')){
      slot.hidden=false;slot.removeAttribute('data-turn-hidden')
    }
    const time=root.children[i].querySelector('.turn-time');if(time)time.hidden=false
  }
  for(const [index,group] of groups){
    let slot=root.children[index];
    if(!slot.classList.contains('turn-disclosure')){
      const wrap=element('div','turn-disclosure'),button=element('button','turn-toggle');
      button.type='button';button.append(element('span'),icon('chevron-right'));
      slot.replaceWith(wrap);wrap.append(button,slot);slot=wrap
    }
    const button=slot.firstElementChild,nodes=group.indices.map(i=>i===index?slot.lastElementChild:root.children[i]);
    const time=root.children[group.final].querySelector('.turn-time');if(time)time.hidden=true;
    button.firstChild.textContent=turnTimeLabel(group.time);
    for(const node of nodes)if(!node.id)node.id='turn-detail-'+crypto.randomUUID();
    button.setAttribute('aria-controls',nodes.map(node=>node.id).join(' '));
    function show(open){
      button.setAttribute('aria-expanded',String(open));
      for(const node of nodes){node.hidden=!open;node.toggleAttribute('data-turn-hidden',!open)}
    }
    const key=disclosureKey(chat,group.turn,null);
    button.onclick=()=>{const open=button.getAttribute('aria-expanded')!=='true';rememberDisclosure(key,open);show(open)};
    show(disclosureOpen(key))
  }
}
function turnTimeLabel(ms,stopped=false){
  if(!Number.isSafeInteger(ms)||ms<0)return stopped?'任务已停止':'';
  const total=Math.floor(ms/1000),h=Math.floor(total/3600),m=Math.floor(total/60)%60,s=total%60;
  const time=[h&&h+'小时',m&&m+'分钟',(s||!total)?s+'秒':''].filter(Boolean).join(' ');
  return (stopped?'你已停止，已用时 ':'用时 ')+time
}
function turnStatusLabel(row){
  return row.status==='interrupted'?turnTimeLabel(row.turnDurationMs,true):row.text||'任务执行失败'
}
function updateJumpButton(){
  const pane=$('scroller'),button=$('jump-latest');
  const show=!!pane.clientHeight&&pane.scrollHeight-pane.scrollTop-pane.clientHeight>112;
  if(button.inert===show){button.inert=!show;button.tabIndex=show?0:-1;button.setAttribute('aria-hidden',String(!show))}
  button.classList.toggle('working',!!(current()?.pending||current()?.activeTurn))
}
$('scroller').addEventListener('scroll',updateJumpButton,{passive:true});
new ResizeObserver(updateJumpButton).observe($('scroller'));
$('jump-latest').onclick=()=>{const pane=$('scroller');pane.scrollTop=pane.scrollHeight;updateJumpButton()};
function isAtLatestMessage(pane){return pane.scrollHeight-pane.scrollTop-pane.clientHeight<4}
function renderChatTitle(c){
  const title=hasStartedSession(c)?c.title:'新聊天';
  document.title=title+' · '+(devicePath?receiverName:agentName(c))
}
function messages(jump=true){renderWorkbench();const c=current();if(readingReply&&!c.messages.includes(readingReply.message))stopReadingReply();const pane=$('scroller'),bottom=isAtLatestMessage(pane);const empty=!hasStartedSession(c);$('layout').classList.toggle('empty',empty);promptBox.placeholder=composerPlaceholder(c,!empty);renderAgentPicker(c);const root=$('messages');
  renderDispatchCards();syncThreadWatch();
  const ordered=c.pending&&orderedSnapshots.get(c);
  const orderedUsers=new Set(ordered?ordered.filter(m=>m.clientId).map(m=>m.clientId):[]);
  const ended=endedActivityTurns(c),endingKey=JSON.stringify([...ended]);
  const userKey=[...orderedUsers].join(',');
  const preview=!c.pending&&threadWatch?.thread===c.thread&&threadWatch?.preview;
  const previewText=preview?.text;
  if(historyRender?.chat!==c||historyRender.thread!==c.thread||historyRender.messages!==c.messages||historyRender.length!==c.messages.length||historyRender.pending!==c.pending||historyRender.activeTurn!==c.activeTurn||historyRender.error!==c.error||historyRender.userKey!==userKey||historyRender.endingKey!==endingKey||historyRender.previewText!==previewText||historyRender.previewId!==preview?.id){
    const rows=groupAgyActivityHistory(c,c.messages.filter(m=>m.role!=='user'||!orderedUsers.has(m.clientId)));
    if(previewText){
      const index=rows.findIndex(m=>m.turn===preview.turn&&m.id===preview.id&&m.role==='assistant');
      if(index>=0){
        if(previewText.length>rows[index].text.length&&previewText.startsWith(rows[index].text))
          rows[index]={...rows[index],text:previewText}
      }else if(!rows.some(m=>m.turn===preview.turn&&m.role==='assistant'&&!m.id)&&
        (c.activeTurn===preview.turn||!rows.some(m=>m.turn===preview.turn))){
        rows.push({role:'assistant',turn:preview.turn,id:preview.id,text:previewText})
      }
    }
    let retained=0;
    if(historyRender?.chat===c&&historyRender.thread===c.thread){
      while(retained<rows.length&&rows[retained]===historyRender.rows[retained]){
        const row=rows[retained];
        if(row.items?.length&&ended.get(row.turn)!==historyRender.ended.get(row.turn))break;
        retained++
      }
    }
    const keepLive=c.pending&&historyRender?.chat===c&&historyRender.pending===c.pending&&liveRender;
    const boundary=keepLive?liveRender.tools:null;
    const finished=new Map();
    const horizontalOffsets=[];
    let selection,focused;
    if(!c.pending&&liveRender&&historyRender?.chat===c){
      for(const node of liveRender.tools.querySelectorAll('.turn-entry.live-answer')){
        finished.set(node.dataset.key,{node,text:node.rendered,wrapped:node.wraps})
      }
      if(!liveRender.article.hidden&&liveRender.text)finished.set(null,{node:liveRender.answer,text:liveRender.text,wrapped:liveRender.wrapped});
      for(const {node} of finished.values()){
        for(const block of node.querySelectorAll('table,pre')){
          if(block.scrollLeft)horizontalOffsets.push([block,block.scrollLeft])
        }
      }
      const currentSelection=window.getSelection();
      if(currentSelection&&!currentSelection.isCollapsed&&[...finished.values()].some(({node})=>node.contains(currentSelection.anchorNode)&&node.contains(currentSelection.focusNode))){
        selection=[currentSelection.anchorNode,currentSelection.anchorOffset,currentSelection.focusNode,currentSelection.focusOffset]
      }
      focused=document.activeElement
    }
    while(root.children[retained]&&root.children[retained]!==boundary)root.children[retained].remove();
    if(!keepLive)liveRender=null;
    root.toggleAttribute('data-pending',!!c.pending);
    historyRender={userKey,endingKey,ended,rows,previewText,previewId:preview?.id,chat:c,thread:c.thread,messages:c.messages,length:c.messages.length,pending:c.pending,activeTurn:c.activeTurn,error:c.error};
    const added=document.createDocumentFragment();
    const turnFiles=turnFileLists(rows,c.pending?c.turn:c.activeTurn);
    const finalReply=finished.has(null)?rows.findLast(row=>row.role==='assistant'):null;
    for(const m of rows.slice(retained)){if(m.role==='user'){added.append(userBubble(m));continue}
      if(m.role==='activity'){added.append(activity(m.items,ended.get(m.turn),m.turn));continue}
      if(m.role==='steps'||m.role==='plan'){added.append(planCard(m));continue}
      if(m.role==='status'){
        const status=element('div');
        status.append(element('p','quiet',turnStatusLabel(m)));
        const files=changedFilesCard(turnFiles.get(m),c.cwd,c);if(files)status.append(files);
        added.append(status);continue
      }
      const outer=element('article','msg'),key=m.id?'assistant-'+m.id:null,last=(key||m===finalReply)?finished.get(key):null;
      const reuse=last&&m.text?.startsWith(last.text),body=reuse?last.node:element('div','answer');
      if(m.items?.length)outer.append(activity(m.items,ended.get(m.turn),m.turn));
      if(reuse){
        renderLiveAnswer(body,m.text,last.wrapped,false);
        body.className='answer';delete body.dataset.key;liveMarkdown.delete(body);finished.delete(key);messageWrap.set(m,last.wrapped)
      }
      else{if(!messageWrap.has(m))messageWrap.set(m,new Set());renderAnswer(body,m.text,messageWrap.get(m))}
      body.dataset.turn=m.turn||'';
      const time=turnTimeLabel(m.turnDurationMs);
      if(time&&!m.interrupted)outer.append(element('p','turn-time',time));
      outer.append(body);
      const files=changedFilesCard(turnFiles.get(m),c.cwd,c);if(files)outer.append(files);
      if(m.interrupted)outer.append(element('p','quiet',turnTimeLabel(m.turnDurationMs,true)));const actions=element('div','actions');actions.append(copyButton('复制回复',()=>m.text));if(m.text)actions.append(readReplyButton(m,body));
      if(devicePath&&c.cwd&&sessionRef(c).sessionId&&m.text)actions.append(delegateButton(c,m.text));
      if(c.thread&&m.turn)actions.append(btn('从此轮回复创建分支','square-pen',()=>forkChat(c,m.turn),'icon reply-fork'));
      outer.append(actions);added.append(outer)}
    if(c.activeTurn&&!c.pending){
      const status=element('p','quiet');status.id='external-turn-status';status.setAttribute('role','status');added.append(status)
    }
    if(c.error){
      added.append(element('p','quiet',c.error));
      if(c.receiptUnknown&&c.thread)added.append(row('核对主机记录','message-circle',()=>checkHostReceipt(c)))
    }
    root.insertBefore(added,boundary)
    syncTurnDetails(root,c,rows);
    for(const [block,left] of horizontalOffsets)if(block.isConnected)block.scrollLeft=left;
    if(focused&&focused!==document.body&&focused.isConnected&&document.activeElement===document.body)focused.focus({preventScroll:true});
    if(selection&&selection[0].isConnected&&selection[2].isConnected)window.getSelection().setBaseAndExtent(...selection)
  }
  const externalStatus=$('external-turn-status');
  if(externalStatus){
    const text=turnStatusText(c);
    if(externalStatus.textContent!==text)externalStatus.textContent=text
  }
  if(c.pending){
    if(!liveRender){
      const tools=element('div'),article=element('article','msg'),answer=element('div','live-answer');
      const waiting=element('p','waiting'),note=element('span','note');
      waiting.setAttribute('role','status');article.append(answer);waiting.append(element('span','dot'),note);root.append(tools,article,waiting);
      liveRender={tools,article,answer,note,wrapped:new Set()}
    }
    const live=liveRender,items=JSON.stringify(c.items||[]);
    if(ordered){
      live.article.hidden=true;renderOrderedTurn(live.tools,ordered)
    }else{
    if(live.items!==items){
      if(c.items?.length){
        const details=activity(c.items,null,c.turn,live.tools.querySelector(':scope>details')||undefined);
        if(!details.parentNode)live.tools.replaceChildren(details)
      }else live.tools.replaceChildren();
      live.items=items
    }
    live.article.hidden=!c.preview;
    live.answer.dataset.turn=c.turn||'';
    if(live.text!==c.preview){renderLiveAnswer(live.answer,c.preview,live.wrapped);live.text=c.preview}
    }
    const status=turnStatusText(c,c.phase);
    if(live.note.textContent!==status)live.note.textContent=status
  }
  $('notice').textContent=!c.messages.length&&c.error?c.error:
    !c.pending&&runningAgyHistory.has(c)?turnStatusText(c):'';
  if(jump||bottom)pane.scrollTop=pane.scrollHeight;updateJumpButton();updateSendControls();renderChatTitle(c)
}
const browserHistory=window.history;
function deviceHistoryEntry(state){
  const entry=state?.codexChat;
  return (entry?.deviceScope||'')===deviceScope?entry:null
}
let navEnd=Number(pageStorage.getItem('codex-nav-end'))||0;
const readingPositionKey=id=>'codex-reading-position:'+id;
function firstVisibleMessage(pane){
  const top=pane.getBoundingClientRect().top;
  const rows=$('messages').children;
  const index=Array.prototype.findIndex.call(rows,row=>row.getBoundingClientRect().bottom>top);
  return {index,inset:index<0?0:rows[index].getBoundingClientRect().top-top}
}
function rememberReadingPosition(){
  const chat=historyRender?.chat,pane=$('scroller');
  if(!chat||!pane.clientHeight)return;
  const key=readingPositionKey(chat.id);
  if(isAtLatestMessage(pane)){
    pageStorage.removeItem(key);return
  }
  pageStorage.setItem(key,JSON.stringify({offset:pane.scrollTop,...firstVisibleMessage(pane)}))
}
window.addEventListener('pagehide',rememberReadingPosition);
let readingRestore;
function restoreReadingPosition(chat,pane){
  readingRestore?.abort();
  const saved=JSON.parse(pageStorage.getItem(readingPositionKey(chat.id)));
  const root=$('messages'),row=root.children[saved?.index];
  const restore=()=>{
    if(row?.parentElement===root)pane.scrollTop+=row.getBoundingClientRect().top-pane.getBoundingClientRect().top-saved.inset;
    else pane.scrollTop=saved?.offset??saved??pane.scrollHeight
  };
  restore();
  const pending=Array.from(root.querySelectorAll('img')).filter(img=>!img.complete);
  if(!pending.length)return;
  const controller=new AbortController();readingRestore=controller;
  const cancel=()=>controller.abort();
  for(const type of ['pointerdown','wheel','touchstart'])pane.addEventListener(type,cancel,{passive:true,signal:controller.signal});
  document.addEventListener('keydown',cancel,{signal:controller.signal});
  Promise.allSettled(pending.map(img=>img.decode())).then(()=>{
    if(!controller.signal.aborted&&current()===chat&&(!row||row.parentElement===root))restore();
    cancel()
  })
}
const draftSelections=new WeakMap();
function rememberDraftCursor(){
  const c=current(),input=$('prompt');
  try{
    if(!input.value||historyRender?.chat!==c||input.value!==c.draft){
      return
    }
    const position={start:input.selectionStart,end:input.selectionEnd,direction:input.selectionDirection,scrollTop:input.scrollTop};
    if(window.ReceiverDrafts?.writeCursor){
      window.ReceiverDrafts.writeCursor(nativeDraftId(c.id),input.value,JSON.stringify(position));return
    }
    pageStorage.setItem(resumeCursorKey+':'+c.id,JSON.stringify({id:c.id,text:input.value,...position}))
  }catch{/* Draft text is saved independently when edited. */}
}
window.addEventListener('pagehide',rememberDraftCursor);
document.addEventListener('visibilitychange',()=>{if(document.hidden)rememberDraftCursor()});
function select(c,restore=false){
  const previous=current(),pane=$('scroller'),entry=deviceHistoryEntry(browserHistory.state);
  const input=$('prompt');
  const firstRender=!historyRender;
  if(previous!==c&&historyRender?.chat===previous&&previous){
    rememberDraftCursor();
    draftSelections.set(previous,{start:input.selectionStart,end:input.selectionEnd,
      direction:input.selectionDirection,scrollTop:input.scrollTop})
  }
  if($('plugin-page').hidden)rememberReadingPosition();
  else showPluginDestination(false);
  let index=entry?.index||0;
  if(!entry){
    navEnd=index=0;browserHistory.replaceState({codexChat:{id:c.id,index,deviceScope}},'')
  }else if(!restore&&(entry.id!==c.id||entry.destination)){
    navEnd=++index;browserHistory.pushState({codexChat:{id:c.id,index,deviceScope}},'')
  }
  pageStorage.setItem('codex-nav-end',String(navEnd));
  $('chat-back').disabled=index<=0;$('chat-forward').disabled=index>=navEnd;
  document.dispatchEvent(new CustomEvent('chat-selected',{detail:c.id}));selectionRevision++;db.active=c.id;
  if(c.workView?.ids.includes(splitSessionPrefix+c.id)){
    const id=splitSessionPrefix+c.id;
    c.workView.ids=c.workView.ids.filter(tab=>tab!==id);
    if(c.workView.active===id)c.workView.active=c.workView.ids.at(-1)||null;
    if(c.workView.folded)delete c.workView.folded[id]
  }
  if(!document.hidden)delete c.unreadReply;
  if(c.cwd&&agyAvailable===true)void discoverAgyChats(c.cwd);
  projectCatalog(c.cwd||'');
  save();$('layout').classList.remove('drawer');closeDialog();renderSidebarHistory();showHistoryLoad(c);composer();messages();
  if(previous!==c||firstRender){
    let cursor=draftSelections.get(c);
    if(!cursor){
      if(window.ReceiverDrafts?.readCursor)cursor=readStoredObject(window.ReceiverDrafts.readCursor(nativeDraftId(c.id)));
      else{
        const saved=readStoredObject(pageStorage.getItem(resumeCursorKey+':'+c.id))||
          (firstRender&&restore&&readStoredObject(pageStorage.getItem(resumeCursorKey)));
        if(saved?.id===c.id&&saved.text===input.value)cursor=saved
      }
    }
    input.setSelectionRange(cursor?.start??input.value.length,cursor?.end??input.value.length,cursor?.direction||'none');
    if(cursor)input.scrollTop=cursor.scrollTop
  }
  restoreReadingPosition(c,pane);
  if(c.activeTurn&&!c.pending)void followExternalTurn(c,selectionRevision)
}
$('chat-back').onclick=()=>browserHistory.back();
$('chat-forward').onclick=()=>browserHistory.forward();
window.addEventListener('popstate',event=>{
  const c=db.chats.find(chat=>chat.id===deviceHistoryEntry(event.state)?.id);
  if(c){void openCachedChat(c,true);restoreDestination(event.state.codexChat.destination)}
});
function start(path=current()?.cwd||null,projectId=current()?.projectId||null){
  let chat=current();
  const preferred=(path&&db.projectAgentDefaults?.[projectDirectoryKey(path)])||db.lastAgent||chat?.harness;
  const harness=devicePath&&agyAvailable!==false&&preferred==='antigravity'?'antigravity':'codex';
  const reuse=chat&&(chat.harness||'codex')===harness&&(chat.cwd||null)===path&&(chat.projectId||null)===projectId&&
    !hasStartedSession(chat)&&!chat.draft&&!chat.files.length&&!readingFiles.has(chat);
  if(!reuse){
    chat={...newChat(),harness,cwd:path,projectId};db.chats.push(chat)
  }
  select(chat);$('prompt').focus()
}
function followsProjectDefault(c){
  const defaults=db.projectModelDefaults?.[c.cwd||'']?.defaults;
  const choice=c.pickerChoice;
  return choice?.mode==='default'&&!c.speedChoice&&c.model===choice.model&&
     (c.effort||null)===(Object.hasOwn(choice,'effort')?choice.effort:defaults?.effort||null);
}
function chooseProject(path,projectId){
  const c=current();
  if(hasStartedSession(c)){start(path,projectId);return}
  if(c.cwd!==path&&isAntigravity(c))clearAgyPreparation(c);
  if(c.cwd!==path&&followsProjectDefault(c)){
    delete c.pickerChoice;delete c.model;delete c.modelName;delete c.effort;
    c.selectedForNext=false
  }
  c.cwd=path;c.projectId=projectId;select(c);$('prompt').focus()
}
function renderAgentPicker(c,button=$('agent-picker')){
  const locked=hasStartedSession(c),name=agentName(c);
  button.hidden=!devicePath||(agyAvailable===false&&!isAntigravity(c));
  button.disabled=locked;
  if(locked)button.dataset.locked='true';else delete button.dataset.locked;
  button.title=locked?'当前会话由 '+name+' 处理':'选择助手 · '+name;
  button.setAttribute('aria-label',button.title);
  button.querySelector('span').textContent=agentShortName(c)
}
function clearAgyPreparation(c){
  sessionPreparations.delete(c);
  if(!c.agySessionPrecreated)return;
  delete c.agySession;delete c.agySessionPrecreated;
  delete c.agyModel;delete c.agyModelName;delete c.agyMode;delete c.agyModeName
}
function chatViewVisible(view){
  return !document.hidden&&!!view?.getClientRects().length&&getComputedStyle(view).visibility==='visible'
}
function composerChatVisible(c){
  return current()===c||(visibleSideChat?.chat===c&&!!visibleSideChat.form.getClientRects().length)
}
function syncChatComposer(c){
  if(current()===c)composer();
  else if(visibleSideChat?.chat===c)visibleSideChat.sync()
}
function agentPicker(c=current(),trigger=$('agent-picker')){
  if(trigger.hidden||hasStartedSession(c))return;
  const body=modal('选择助手',trigger),menu=element('div');
  menu.setAttribute('role','menu');menu.setAttribute('aria-label','选择助手');
  const dialog=$('dialog');dialog.classList.add('composer-menu','agent-menu');
  body.append(menu);
  for(const harness of ['codex','antigravity']){
    const selected=harness===(c.harness||'codex');
    const button=row(agentName({harness}),selected?'check':'message-circle',()=>{
      if(!composerChatVisible(c)||hasStartedSession(c)||(harness==='antigravity'&&agyAvailable===false))return;
      if(harness==='antigravity'){c.collaborationMode='default';delete c.goalMode}
      else clearAgyPreparation(c);
      c.harness=harness;
      if(current()===c){
        db.lastAgent=harness;
        if(c.cwd)(db.projectAgentDefaults??={})[projectDirectoryKey(c.cwd)]=harness;
        renderChatTitle(c)
      }
      save();closeDialog();syncChatComposer(c);renderSidebarHistory();renderWorkbench();
      (trigger.hidden?(current()===c?$('prompt'):visibleSideChat.form.querySelector('textarea')):trigger).focus({preventScroll:true})
    });
    button.setAttribute('role','menuitemradio');button.setAttribute('aria-checked',String(selected));
    button.disabled=harness==='antigravity'&&agyAvailable===false;
    menu.append(button)
  }
  positionComposerPopup();
  enableMenuNavigation(menu);
  (menu.querySelector('[aria-checked=true]:not(:disabled)')||menu.firstElementChild).focus()
}
let menuAnchor=null;
function closeDialog(reason){
  const dialog=$('dialog');
  disposeWorkSearch?.();disposeWorkSearch=null;
  WorkbenchComponents.dismissSpeedMenu(dialog.querySelector('.speed-flyout'));
  for(const animation of dialog.getAnimations?.()||[])if(animation.id==='model-view-size')animation.cancel();
  menuAnchor?.setAttribute('aria-expanded','false');
  menuAnchor=null;
  resetComposerMenus();
  if(dialog.open)dialog.close(reason==='outside-click'?reason:'')
}
function positionComposerPopup(){
  const dialog=$('dialog');
  if(!menuAnchor||!dialog.open)return;
  const attachment=dialog.classList.contains('context-menu');
  if(!attachment&&!dialog.classList.contains('composer-menu'))return;
  const prefix=attachment?'--attach':'--composer';
  const rect=menuAnchor.getBoundingClientRect();
  dialog.style.setProperty(prefix+'-left',Math.max(8,Math.min(rect.left,innerWidth-dialog.offsetWidth-8))+'px');
  dialog.style.setProperty(prefix+'-bottom',Math.max(8,innerHeight-rect.top+5)+'px')
}
window.addEventListener('resize',positionComposerPopup);
window.visualViewport?.addEventListener('resize',positionComposerPopup);
new ResizeObserver(positionComposerPopup).observe($('composer'));
function modal(title,anchor=null){
  closeDialog();
  const dialog=$('dialog');
  dialog.classList.remove('chat-search','model-menu','model-command-menu','context-menu','header-menu','image-viewer','composer-menu','agent-menu','inline-menu','sidebar-menu-above','rename-dialog');
  $('dialog-title').textContent=title;
  const body=$('dialog-body');body.onkeydown=null;body.replaceChildren();
  if(anchor?.getClientRects().length){
    menuAnchor=anchor;anchor.setAttribute('aria-expanded','true');
    dialog.classList.add('inline-menu');dialog.show();
  }else dialog.showModal();
  return body
}
document.addEventListener('click',event=>{
  if(suppressedSidebarClick?.contains(event.target)){
    suppressedSidebarClick=null;event.preventDefault();event.stopPropagation();return
  }
  if(!menuAnchor||$('dialog').contains(event.target))return;
  const toggle=menuAnchor.contains(event.target);
  closeDialog('outside-click');
  if(toggle){event.preventDefault();event.stopPropagation()}
},true);
document.addEventListener('keydown',event=>{
  if(event.key!=='Escape'||event.defaultPrevented||!menuAnchor||isCompositionKey(event))return;
  const anchor=menuAnchor;event.preventDefault();closeDialog();anchor.focus({preventScroll:true})
});

function search(){
  const body=modal('搜索聊天'),field=element('input','field'),results=element('div','results'),status=element('p','quiet');
  $('dialog').classList.add('chat-search');
  field.placeholder='搜索聊天';field.maxLength=180;field.setAttribute('aria-label','搜索词');status.setAttribute('role','status');
  body.append(field,status,results);
  let version=0,timer,inFlight=0,pending;
  function active(v){return version===v&&body.contains(field)&&$('dialog').open}
  async function run(search,cursor,focusNext=false){
    if(!active(search.version))return;
    // Let a new query start while one slow host search is finishing.
    if(inFlight>=2){pending={search,cursor,focusNext};return}
    inFlight++;
    try{
      const page=await threadApi({term:search.term,cursor});
      if(!active(search.version))return;
      const previous=results.children.length;
      for(const item of page.items)search.add(item);
      status.textContent=results.children.length?'':'没有找到匹配的聊天';
      if(page.cursor){
        const more=row('加载更多','chevron-down',()=>{more.remove();field.focus();run(search,page.cursor,true)});results.append(more)
      }
      if(focusNext&&document.activeElement===field)results.children[previous]?.focus();
    }catch{
      if(active(search.version)){
        status.textContent='主机搜索失败，已保存的结果仍可打开。';
        const retry=row('重试','server',()=>{retry.remove();field.focus();run(search,cursor,true)});results.append(retry)
      }
    }finally{
      inFlight--;
      if(pending){const next=pending;pending=null;void run(next.search,next.cursor,next.focusNext)}
    }
  }
  function filter(){
    clearTimeout(timer);pending=null;version++;
    const term=field.value.trim(),lower=term.toLowerCase(),seen=new Set();
    results.replaceChildren();
    for(const c of [...db.chats].sort((a,b)=>b.updated-a.updated)){
      if(c.archived||!(c.messages.length||c.agySession||c.thread)||!(c.title.toLowerCase().includes(lower)||c.messages.some(m=>m.text?.toLowerCase().includes(lower))))continue;
      if(c.thread)seen.add(c.thread);
      results.append(row(c.title,'message-circle',()=>openCachedChat(c),agentNote(c)))
    }
    function add(item){
      if(seen.has(item.thread))return;seen.add(item.thread);
      results.append(row(item.title,'message-circle',()=>loadRemoteChat(item),agentNote(item)))
    }
    for(const item of db.hostIndex||[])if(item.title.toLowerCase().includes(lower))add(item);
    status.textContent=term?'正在搜索主机会话…':results.children.length?'':'输入关键词搜索主机会话';
    const query={term,version,add};
    if(term)timer=setTimeout(()=>run(query,null),450)
  }
  field.addEventListener('compositionstart',()=>{clearTimeout(timer);pending=null;version++});
  field.oninput=e=>{if(!isCompositionKey(e))filter()};
  field.addEventListener('compositionend',filter);
  body.onkeydown=e=>{
    if(isCompositionKey(e)||e.shiftKey||e.ctrlKey||e.metaKey||e.altKey)return;
    if(e.target===field){
      if(e.key==='Enter'){e.preventDefault();if(!e.repeat)results.firstElementChild?.click();return}
      if(e.key!=='ArrowDown'&&e.key!=='ArrowUp')return;
      e.preventDefault();(e.key==='ArrowDown'?results.firstElementChild:results.lastElementChild)?.focus();
      return
    }
    if(e.target.parentElement!==results)return;
    let next;
    if(e.key==='ArrowDown')next=e.target.nextElementSibling||field;
    else if(e.key==='ArrowUp')next=e.target.previousElementSibling||field;
    else if(e.key==='Home')next=results.firstElementChild;
    else if(e.key==='End')next=results.lastElementChild;
    if(next){e.preventDefault();next.focus()}
  };
  filter();field.focus()
}
const submitModifier=/Mac|iPhone|iPad/.test(navigator.platform)?'⌘':'Ctrl';
const enterChoices={
  enter:'按 Enter 键',
  cmdIfMultiline:'按 '+submitModifier+' + Enter 发送多行提示词',
  cmdAlways:'始终按 '+submitModifier+' + Enter'
};
function sendsWithEnter(value){
  if($('prompt').hasAttribute('data-android-ime'))return false;
  const mode=db.composerEnterBehavior||'enter';
  return mode==='enter'||(mode==='cmdIfMultiline'&&!value.includes('\n'))
}
function updateEnterHint(){
  const prompt=$('prompt');prompt.enterKeyHint=sendsWithEnter(prompt.value)?'send':'enter'
}
function settings(restore=false){
  const body=openSidePage('settings','设置',restore===true);
  if(!body)return;
  body.append(row('连接信息','server',connectionView),row('键盘快捷键','sliders-horizontal',()=>keyboardShortcuts()));
  if(mobile.matches)body.append(row('定时任务','scheduled',()=>scheduledView()),row('账号用量','usage-ring',accountUsage),row('插件','plugins',()=>pluginsView()));
  const label=element('label','preference-label','发送快捷键'),select=element('select','field');
  select.id='composer-enter-behavior';label.htmlFor=select.id;
  for(const [value,text] of Object.entries(enterChoices)){
    const option=element('option','',text);option.value=value;select.append(option)
  }
  select.value=db.composerEnterBehavior||'enter';
  select.onchange=()=>{db.composerEnterBehavior=select.value;save();updateEnterHint()};
  if($('prompt').hasAttribute('data-android-ime')){
    body.append(element('div','preference-label','发送快捷键'),element('p','quiet','回车换行。点发送按钮，或用外接键盘按 Ctrl + Enter 发送。'))
  }else body.append(label,select);
  const contextLabel=element('label','context-usage-preference'),contextToggle=element('input');
  contextToggle.type='checkbox';contextToggle.setAttribute('role','switch');
  contextToggle.checked=db.showContextWindowUsage===true;
  contextToggle.onchange=()=>{
    db.showContextWindowUsage=contextToggle.checked;save();renderContextUsage(current().usage)
  };
  contextLabel.append(contextToggle,'显示上下文使用情况');body.append(contextLabel);
  body.append(element('div','preference-label','外观'));
  const themes=element('div','settings-themes');
  body.append(themes);
  function updateThemeSelection(){
    for(const choice of themes.children){
      const selected=choice.dataset.theme===db.theme;
      choice.setAttribute('aria-pressed',String(selected));
      choice.querySelector('small').textContent=selected?'已选择':''
    }
  }
  for(const [value,text,iconName] of [['system','跟随系统','monitor'],['light','浅色','sun'],['dark','深色','moon']]){
    const choice=row(text,iconName,()=>{db.theme=value;theme();save();updateThemeSelection()});
    choice.dataset.theme=value;
    choice.append(element('small'));
    themes.append(choice)
  }
  updateThemeSelection();
  if(devicePath)dispatchSettings(body);
  const heading=body.querySelector('h1');heading.tabIndex=-1;heading.focus({preventScroll:true})

}
function exportMessage(m,chat){
  if(m.role==='steps')return [m.explanation,...m.steps.map(s=>'- ['+(s.status==='completed'?'x':' ')+'] '+s.step)].filter(Boolean).join('\n');
  if(m.role==='status')return m.status==='interrupted'?'任务已停止':m.text||'任务执行失败';
  const sections=[];
  if(m.items?.length){
    sections.push('## 执行记录');
    for(const item of m.items){
      sections.push([recordTitle(item),item.status,Number.isInteger(item.exitCode)?'退出码 '+item.exitCode:''].filter(Boolean).join(' · '));
      if(item.output)sections.push(item.output.split('\n').map(line=>'    '+line).join('\n'))
    }
  }
  if(m.text)sections.push('## '+(m.role==='user'?'你':agentName(chat)),m.text);
  if(m.interrupted)sections.push('任务已停止');
  return sections.join('\n\n')
}
async function archiveApi(payload){
  const res=await deviceFetch('/api/archives',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const data=await res.json();if(!res.ok)throw Error(data.error);return data
}
const archiveChanges=new Map();
$('restore-current').onclick=()=>{const c=current();if(c.archived&&c.thread)void setArchived(c.thread,false,$('restore-current'))};
async function setArchived(thread,archived,button){
  button.disabled=true;
  try{
    const reply=await archiveApi({ids:[thread],archived});
    if(reply.ids.includes(thread)!==archived)throw Error('主机尚未确认归档状态');
    const chat=db.chats.find(c=>c.thread===thread);
    archiveChanges.set(thread,(archiveChanges.get(thread)||0)+1);
    if(chat){chat.archived=archived;if(chat===current())archiveComposer(chat)}
    if(archived){
      db.hostIndex=(db.hostIndex||[]).filter(item=>item.thread!==thread);
      db.pinnedThreads=(db.pinnedThreads||[]).filter(item=>item.thread!==thread)
    }
    save();if(button.isConnected)closeDialog();
    if(archived&&current()===chat)start();else renderSidebarHistory();
    await refreshSidebar()
  }catch(e){toast(e.message)}finally{button.disabled=false}
}
function archives(){
  const body=modal('已归档聊天'),status=element('p','quiet'),panel=element('div','results');body.append(status,panel);
  async function load(cursor){
    status.textContent='正在读取主机归档…';
    try{
      const page=await archiveApi(cursor?{cursor}:{});if(!body.contains(status))return;
      for(const item of page.items){
        const entry=element('div','archived-entry');entry.dataset.thread=item.thread;
        const preview=row(item.title,'message-circle',()=>loadRemoteChat({...item,archived:true}));
        const restore=element('button','archive-restore','取消归档');restore.type='button';
        restore.onclick=()=>setArchived(item.thread,false,restore);entry.append(preview,restore);panel.append(entry)
      }
      status.textContent=panel.children.length?'查看或恢复你已归档的聊天':'暂无已归档的聊天';
      if(page.cursor){const more=row('加载更多','chevron-down',()=>{more.remove();load(page.cursor)});panel.append(more)}
    }catch(e){status.textContent=e.message;panel.append(row('重试','server',()=>archives()))}
  }
  void load(null)
}
function attachmentMenu(anchor=$('attach-menu'),picker=$('file'),chat=current(),field=$('prompt')){
  const body=modal('添加文件等内容',anchor),dialog=$('dialog');
  anchor.setAttribute('aria-expanded','true');dialog.classList.add('context-menu');
  positionComposerPopup();
  const menu=element('div');menu.setAttribute('role','menu');body.append(menu);
  function item(label,name,run){
    const button=row(label,name,run);button.setAttribute('role','menuitem');menu.append(button)
  }
  item('添加本地文件','file-text',()=>{closeDialog();picker.click()});
  item('添加远程文件','folder-open',()=>remoteFilePicker(chat,field));
  if(!isAntigravity(chat)&&(chat===current()||visibleSideChat?.workspace&&visibleSideChat.chat===chat)&&!chat.activeTurn&&!chat.pending){
    if(!nativePermissionMode||chat.collaborationMode==='plan')
      item(chat.collaborationMode==='plan'?'退出计划模式':'启用计划模式','sliders-horizontal',()=>togglePlanMode(chat,field));
    if(!savingGoals.has(chat))
      item(chat.goalMode?'退出目标模式':'目标','goal-target',()=>chat.goalMode?exitGoalComposer(chat,field):enableGoalComposer(chat,field))
  }
  menu.firstElementChild.focus();
  menu.onkeydown=e=>{
    if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key))return;
    e.preventDefault();const buttons=[...menu.children],i=buttons.indexOf(document.activeElement);
    const n=e.key==='Home'?0:e.key==='End'?buttons.length-1:(i+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length;
    buttons[n].focus()
  }
}
function resetComposerMenus(){
  for(const id of ['attach-menu','model-picker','agent-picker'])$(id).setAttribute('aria-expanded','false')
}
$('dialog').addEventListener('close',()=>{if(!$('dialog').open)resetComposerMenus()});
$('dialog').addEventListener('cancel',resetComposerMenus);
function isWindowsRoot(path){return /^(?:[a-z]:|\\\\)/i.test(path)}
function projectRootFor(cwd,roots){
  if(!cwd)return;
  return [...roots].filter(path=>{
    const normalize=value=>(isWindowsRoot(path)?value.replaceAll('\\','/').toLowerCase():value).replace(/\/+$/,'');
    const base=normalize(path),currentPath=normalize(cwd);
    return currentPath===base||currentPath.startsWith(base+'/')
  }).sort((a,b)=>b.length-a.length)[0]
}
function projectEntryPath(root,relative){
  return isWindowsRoot(root)?root.replace(/[\\/]+$/,'')+'\\'+relative.replaceAll('/','\\'):root.replace(/\/+$/,'')+'/'+relative
}
async function projectDirectory(root,relative,thread,workspace=root,signal){
  const response=await deviceFetch('/api/project-directories',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({root,relative,thread,workspace}),signal});
  const data=await response.json();if(!response.ok)throw Error(data.error||'未能读取目录');
  return data
}
async function downloadProjectBlob(request,version){
  const response=await deviceFetch('/api/project-file-download',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({...request,version})});
  if(!response.ok)throw Error((await response.json()).error||'无法下载文件');
  return response.blob()
}
function projectFileActions(request,data){
  const actions=element('div','project-file-actions');
  if(data.downloadError){actions.append(element('p','quiet',data.downloadError));return actions}
  const name=request.path.split(/[\\/]/).pop(), mime=data.mime||'application/octet-stream';
  const payload=JSON.stringify({...request,version:data.version});
  if(typeof window.ReceiverFiles?.open==='function'){
    actions.append(row('用其他应用打开','file-text',()=>window.ReceiverFiles.open(name,mime,payload)));
  }
  actions.append(projectDownloadButton(request,data));return actions
}
let fileDownloadView;
window.receiverDownloadChanged=state=>{
  const {id,name,message,phase,bytes,total}=state;
  const finished=['done','failed','openError'].includes(phase);
  const dialog=$('dialog');
  if(fileDownloadView?.id!==id||
     ((!dialog.open||!fileDownloadView.panel.isConnected)&&finished&&fileDownloadView.phase!==phase)){
    const body=modal('下载文件'),panel=element('div','file-download');
    const title=element('strong','file-download-name',name),progress=element('progress',''),status=element('p','quiet'),actions=element('div','file-download-actions');
    progress.setAttribute('aria-label','下载进度');status.setAttribute('role','status');
    panel.append(title,progress,status,actions);body.append(panel);
    fileDownloadView={id,panel,progress,status,actions}
  }
  const view=fileDownloadView;
  if(dialog.open&&view.panel.isConnected){
    view.progress.hidden=finished;
    if(total>0){view.progress.max=total;view.progress.value=bytes}else view.progress.removeAttribute('value');
    if(view.status.textContent!==message)view.status.textContent=message;
    if(view.phase!==phase){
      view.actions.replaceChildren();
      if(phase==='done'||phase==='openError'){
        view.actions.append(row('打开文件','file-text',()=>window.ReceiverFiles.openSaved(id)));
        if(phase==='openError')view.actions.append(row('查看下载目录','folder-open',()=>window.ReceiverFiles.showDownloads(id)));
      }
      if(finished)view.actions.append(row('完成','check',()=>closeDialog()));
    }
  }
  view.phase=phase
};
function projectDownloadButton(request,data={},compact=false){
  const name=request.path.split(/[\\/]/).pop(),mime=data.mime||'application/octet-stream';
  const payload=JSON.stringify({...request,version:data.version});
  const download=async()=>{
    if(typeof window.ReceiverFiles?.save==='function'){window.ReceiverFiles.save(name,mime,payload);return}
    saveFile.disabled=true;
    try{
      const blob=await downloadProjectBlob(request,data.version);
      const url=URL.createObjectURL(blob),link=document.createElement('a');
      link.href=url;link.download=name;document.body.append(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(url),60000)
    }catch(error){toast(error.message)}finally{saveFile.disabled=false}
  };
  const saveFile=compact?btn('下载 '+name,'download',download):row('保存文件','download',download);
  return saveFile
}
function appendBinaryPreview(result,request,data){
  if(!Number.isSafeInteger(data.bytes)||data.bytes<0)throw Error('主机返回的文件信息无效');
  const name=request.path.split(/[\\/]/).pop();
  const size=new Intl.NumberFormat().format(data.bytes)+' 字节';
  result.append(element('p','quiet',size));
  if(!['image/png','image/jpeg','image/gif','image/webp','image/bmp','image/avif'].includes(data.mime))return;
  const image=element('img','project-image');
  image.alt=name;
  image.onerror=()=>image.replaceWith(element('p','quiet','图片无法解码，可保存原文件。'));
  if(typeof data.data==='string'){
    image.src='data:'+data.mime+';base64,'+data.data;
    result.append(image);return
  }
  if(data.downloadError)return;
  const show=row('预览原图','file-text',async()=>{
    show.disabled=true;
    try{
      const blob=await downloadProjectBlob(request,data.version);
      if(!show.isConnected)return;
      const url=URL.createObjectURL(blob);
      for(const event of ['load','error'])image.addEventListener(event,()=>URL.revokeObjectURL(url),{once:true});
      image.src=url;show.replaceWith(image)
    }catch(error){toast(error.message);show.disabled=false}
  });
  result.append(show)
}
function mountProjectFiles(detail,chat){
  const panel=element('section','project-explorer'),toolbar=element('div','project-explorer-toolbar');
  const title=element('strong'),refresh=btn('刷新文件','refresh',()=>load());
  const content=element('div','project-explorer-content');
  toolbar.append(title,btn('搜索文件或输入 URL','search',openWorkSearch),refresh);panel.append(toolbar,content);detail.replaceChildren(panel);
  let generation=0;
  const cwd=chat.cwd;
  const active=()=>panel.isConnected&&current()===chat&&chat.cwd===cwd;
  function notice(parent,message,retry){
    const status=element('p','quiet',message);status.setAttribute('role','status');parent.append(status);
    if(retry)parent.append(row('重试','refresh',retry))
  }
  async function load(){
    const run=++generation;content.replaceChildren();title.textContent=cwd||'项目文件';
    if(!cwd){content.append(row('选择远程项目','folder-open',()=>remotePicker(true)));return}
    notice(content,'正在读取项目…');
    try{
      const projects=db.hostProjects?.length?db.hostProjects:(await directoryPage(null)).projects||[];
      if(!active()||run!==generation)return;
      const root=projectRootFor(cwd,projects.flatMap(project=>project.roots));
      if(!root)throw Error('当前聊天目录不在主机的项目列表中');
      const trim=path=>(isWindowsRoot(root)?path.replaceAll('\\','/'):path).replace(/\/+$/,'');
      const base=trim(cwd).slice(trim(root).length).replace(/^\/+/, '');
      const tree=element('div','project-explorer-tree'),reader=element('div','project-explorer-reader');
      content.replaceChildren(tree,reader);reader.hidden=true;
      let readId=0;
      async function openFile(relative,trigger,line=null){
        if(markdownFile.test(relative)){
          readMarkdownFile({root,path:projectEntryPath(root,relative),thread:chat.thread,workspace:cwd,workingTree:true},line,
            (path,line)=>{
              const relativePath=relativeChangeLabel(path,root);
              if(relativePath!==path)void openFile(relativePath,trigger,line)
            });
          return
        }
        const id=++readId;tree.hidden=true;reader.hidden=false;reader.replaceChildren();
        chat.projectFile={cwd,path:base?relative.slice(base.length+1):relative,line};save();
        const selectionSaved=saveTail;
        const back=row('返回文件列表','folder-open',()=>{
          ++readId;delete chat.projectFile;save();reader.hidden=true;tree.hidden=false;(trigger||refresh).focus()
        });
        reader.append(back,element('strong','project-explorer-path',relative));
        if(trigger)back.focus({preventScroll:true});
        const result=element('div');reader.append(result);notice(result,'正在读取文件…');
        try{
          const request={root,path:projectEntryPath(root,relative),thread:chat.thread,workspace:cwd,workingTree:true};
          const response=await deviceFetch('/api/project-file-snapshot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request)});
          const data=await response.json();
          if(!response.ok)throw Error(data.error||'无法读取文件');
          await selectionSaved;
          if(!active()||run!==generation||id!==readId)return;
          const actions=projectFileActions(request,data);
          if(typeof data.text!=='string'){
            result.replaceChildren();
            appendBinaryPreview(result,request,data);
            result.append(actions);return
          }
          const pre=element('pre','snapshot-code',data.text);result.replaceChildren(pre);
          if(line){
            const lines=data.text.split(/\r?\n/);
            if(line<=lines.length&&line>=1){
              const before=lines.slice(0,line-1),after=lines.slice(line),mark=element('mark','',lines[line-1]||' ');
              pre.replaceChildren(before.length?before.join('\n')+'\n':'',mark,after.length?'\n'+after.join('\n'):'');
              mark.scrollIntoView({block:'nearest'})
            }else notice(result,'指定行已超出文件范围')
          }
          result.append(actions);
        }catch(error){
          if(active()&&run===generation&&id===readId){result.replaceChildren();notice(result,error.message,()=>openFile(relative,trigger,line))}
        }
      }
      async function list(relative,container){
        container.replaceChildren();notice(container,'正在读取目录…');
        try{
          const data=await projectDirectory(root,relative,chat.thread,cwd);
          if(!active()||!container.isConnected||run!==generation)return;
          container.replaceChildren();
          const path=name=>relative?relative+'/'+name:name;
          for(const name of data.folders){
            const folder=element('details'),summary=element('summary','',name),children=element('div','project-explorer-children');
            folder.append(summary,children);container.append(folder);
            const folderPath=path(name);
            folder.ontoggle=()=>{if(folder.open&&!children.childElementCount)void list(folderPath,children)};
            const selected=chat.projectFile;
            if(selected?.cwd===cwd&&(base?base+'/'+selected.path:selected.path).startsWith(folderPath+'/'))folder.open=true;
          }
          for(const name of data.files||[]){
            const entry=element('div','project-file-entry');
            const file=row(name,'file-text',()=>openFile(path(name),file));
            entry.append(file,projectDownloadButton({root,path:projectEntryPath(root,path(name)),thread:chat.thread,workspace:cwd,workingTree:true},{},true));
            container.append(entry)
          }
          if(data.truncated)notice(container,'仅显示部分目录条目');
          else if(!data.files)notice(container,'此主机仅提供子目录列表');
          else if(!container.childElementCount)notice(container,'目录为空')
        }catch(error){
          if(active()&&container.isConnected&&run===generation){
            container.replaceChildren();notice(container,error.message,()=>list(relative,container))
          }
        }
      }
      const selected=chat.projectFile;
      if(selected?.cwd===cwd&&typeof selected.path==='string'&&selected.path.split('/').every(p=>p&&p!=='.'&&p!=='..')){
        void openFile(base?base+'/'+selected.path:selected.path,null,selected.line)
      }
      await list(base,tree)
    }catch(error){
      if(active()&&run===generation){content.replaceChildren();notice(content,error.message,load)}
    }
  }
  void load()
}
async function searchProjectFiles(root,query,signal){
  const res=await deviceFetch('/api/project-files',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({root,query}),signal});
  const data=await res.json();if(!res.ok)throw Error(res.status===404?'请使用新版客户端搜索主机项目':data.error);
  return data.files
}
async function remoteFilePicker(c,composerField){
  const body=modal('添加远程文件'),root=element('select','field'),form=element('form','file-search'),
    field=element('input','field'),search=element('button','','搜索'),status=element('p','quiet'),results=element('div','results');
  root.setAttribute('aria-label','主机项目目录');field.placeholder='按文件名搜索';field.setAttribute('aria-label','文件名');
  search.type='submit';form.append(field,search);body.append(root,form,status,results);status.setAttribute('role','status');
  let native=false;
  function attach(path,entry){
    if(!visible())return;
    const remotePath=projectEntryPath(path,entry.path);
    if(!c.files.some(f=>f.remotePath===remotePath)){
      const files=c.files.concat({name:entry.path,remotePath,directory:entry.directory});
      if(new TextEncoder().encode(promptWithFiles(c.draft,files)).length>16000){toast('正文与附件合计最多 16 KB');return}
      c.files=files;save()
    }
    closeDialog();
    if(c===current())composer();else visibleSideChat.sync();
    composerField.focus()
  }
  function visible(){return composerField.isConnected&&(current()===c||visibleSideChat?.chat===c)&&body.contains(form)&&$('dialog').open}
  let version=0;
  function reset(){version++;results.replaceChildren();status.textContent=''}
  root.onchange=field.oninput=reset;
  form.onsubmit=async e=>{
    e.preventDefault();reset();if(!field.value.trim()||!root.value)return;
    if(native){
      const path=field.value.trim().replaceAll('\\','/');
      if(path.split('/').some(part=>!part||part==='.'||part==='..'||/[:\x00-\x1f]/.test(part))){
        status.textContent='请输入项目内的相对路径，例如 src/main.js';return
      }
      attach(root.value,{path,directory:false});return
    }
    const generation=version,path=root.value;status.textContent=('正在搜索 '+receiverName+'…');
    try{
      const files=await searchProjectFiles(path,field.value.trim());if(!visible()||generation!==version)return;
      status.textContent=files.length?'':'未找到匹配的文件或目录';
      for(const entry of files)results.append(row(entry.path,entry.directory?'folder-open':'file-text',()=>attach(path,entry)))
    }catch(err){if(visible()&&generation===version)status.textContent=err.message}
  };
  async function browse(relative){
    reset();const generation=version,path=root.value;
    if(!path)return;
    field.value=relative?relative+'/':'';
    status.textContent='正在读取目录…';
    try{
      const data=await projectDirectory(path,relative,c.cwd===path?c.thread:null);
      if(!visible()||generation!==version)return;
      if(relative){
        results.append(row('上一级','folder-open',()=>browse(relative.split('/').slice(0,-1).join('/'))));
        results.append(row('添加当前目录','plus',()=>attach(path,{path:relative,directory:true})))
      }
      for(const name of data.folders)results.append(row(name,'folder-open',()=>browse(relative?relative+'/'+name:name)));
      for(const name of data.files||[])results.append(row(name,'file-text',()=>attach(path,{path:relative?relative+'/'+name:name,directory:false})));
      status.textContent=data.truncated?'主机仅返回部分条目':data.files?(data.files.length||data.folders.length?'':'目录为空'):'当前项目仅能浏览子目录'
    }catch(error){if(visible()&&generation===version)status.textContent=error.message}
  }
  function showRoots(projects){
    const paths=new Set();
    for(const project of projects)for(const path of project.roots){
      if(paths.has(path))continue;paths.add(path);
      const option=element('option','',project.name+' · '+path);option.value=path;root.append(option)
    }
    const matched=projectRootFor(c.cwd,paths);
    if(matched)root.value=matched;
    if(!paths.size)status.textContent='主机没有已登记的项目目录';field.focus()
  }
  search.disabled=true;
  try{native=await nativePermissions()}catch(error){if(visible())status.textContent=error.message;return}
  if(!visible())return;
  search.disabled=false;
  if(native){
    field.placeholder='例如 src/main.js';field.setAttribute('aria-label','项目内的相对路径');
    search.textContent='添加路径';
    form.after(row('浏览项目目录','folder-open',()=>browse('')),
      element('p','quiet','可选择主机返回的文件或目录，也可直接输入相对路径。'));
    root.onchange=()=>{reset();field.value=''}
  }
  if(db.hostProjects?.length)showRoots(db.hostProjects);
  else try{const page=await directoryPage(null);if(visible())showRoots(page.projects||[])}catch(err){if(visible())status.textContent=err.message}
}
async function togglePlanMode(c=current(),field=promptBox){
  if(isAntigravity(c))return permissionView();
  if(c.archived||c.pending||c.activeTurn||savingGoals.has(c))return;
  try{
    if(c.collaborationMode!=='plan'){
      const res=await deviceFetch('/api/capabilities');
      if(!res.ok)throw Error('无法读取当前主机支持的聊天模式');
      if(!(await res.json()).planMode)throw Error('当前主机连接不支持计划模式');
    }
    if(!composerChatVisible(c)||isAntigravity(c)||c.pending||c.activeTurn||c.archived||savingGoals.has(c))return;
    c.collaborationMode=c.collaborationMode==='plan'?'default':'plan';delete c.goalMode;save();closeDialog();syncChatComposer(c);field.focus()
  }catch(e){toast(e.message)}
}
function positionSidebarMenu(anchor){
  const dialog=$('dialog'),r=anchor.getBoundingClientRect();
  dialog.classList.add('header-menu');
  dialog.style.setProperty('--menu-left',Math.max(8,Math.min(r.left,innerWidth-232))+'px');
  const below=innerHeight-r.bottom-8;
  if(below>=240||below>=r.top){
    dialog.style.setProperty('--menu-top',r.bottom+4+'px')
  }else{
    dialog.style.setProperty('--menu-top','auto');
    dialog.classList.add('sidebar-menu-above');
    dialog.style.setProperty('--sidebar-menu-bottom',innerHeight-r.top+4+'px')
  }
}
async function updateSessionReadState(c,state,operation){
  const thread=c.thread,lastMessage=c.messages?.at(-1);
  const res=await deviceFetch('/api/read-state',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({thread,revision:state.revision,operation}),signal:AbortSignal.timeout(30000)});
  const result=await res.json();
  if(!res.ok&&res.status!==409)throw Error(result.error||'主机未确认已读状态');
  if(!result.readState?.revision)throw Error('主机未返回已读位置');
  if(c.thread!==thread||(c.readState?.revision!==state.revision&&c.readState?.revision!==result.readState.revision))return false;
  c.readState=result.readState;
  if(operation==='read'&&!c.readState.firstUnread&&c.messages?.at(-1)===lastMessage)delete c.unreadReply;
  for(const items of [db.hostIndex,db.pinnedThreads]){
    const copy=items?.find(item=>item.thread===thread);
    if(copy)copy.readState=c.readState
  }
  const activity=hostActivity.find(item=>item.thread===thread);
  if(activity)activity.unread=!!c.readState.firstUnread;
  save();renderSidebarHistory();renderWorkbench();renderActivity();
  return res.ok
}
function markSessionViewed(c){
  const state=c.readState;
  if(c.thread&&!c.pending&&!c.activeTurn&&state?.revision&&state.firstUnread)
    void updateSessionReadState(c,state,'read').catch(()=>{})
}
function options(c,anchor=null){const body=modal('聊天选项',anchor);if(anchor?.closest('.history-row'))positionSidebarMenu(anchor);body.append(row('新聊天','square-pen',()=>start(c.cwd||null,c.projectId||null)),row('选择远程项目','folder-open',()=>remotePicker(true)),row('已归档聊天','message-circle',archives),row('设置','sliders-horizontal',settings));if(!isAntigravity(c)&&c===current()&&!c.archived&&!c.pending&&!c.activeTurn&&(!nativePermissionMode||c.collaborationMode==='plan'))body.append(row(c.collaborationMode==='plan'?'退出计划模式':'启用计划模式','sliders-horizontal',()=>togglePlanMode()));if(c===current()&&c.messages?.length)body.append(row('在当前聊天中查找','search',()=>{closeDialog();openThreadFind()}));
  if(c!==current()&&!c.archived)body.append(row('在右侧面板打开','panel-left',()=>{
    closeDialog();$('layout').classList.remove('drawer');openWorkspaceSessionTab(materializeWorkspaceChat(c))
  }));
  if(anchor?.closest('.history-row'))body.querySelector('button')?.focus();
  if(c.archived||!hasStartedSession(c))return;
  if(c.thread&&anchor?.id==='header-options'){
    body.append(row('新建侧边聊天','square-pen',()=>{
      closeDialog();openRecord(sideChatTab)
    }))
  }
  if(c.thread&&!c.pending&&!c.activeTurn&&!c.archived){const button=row('归档聊天','folder-open',()=>setArchived(c.thread,true,button));body.append(button)}
  if(c.thread&&Array.isArray(db.pinnedThreads)){
    const pinned=db.pinnedThreads.some(item=>item.thread===c.thread);
    const label=pinned?'取消置顶':c.sectionId?'从当前分组移至置顶':'置顶聊天';
    const control=row(label,'message-circle',async()=>{
      control.disabled=true;
      try{
        const expected=pinned?'01984de2-8f74-7c91-a3b2-5c5e937cf318':c.sectionId||null;
        const res=await deviceFetch('/api/thread-pin',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({thread:c.thread,pinned:!pinned,expected})});
        const data=await res.json();if(!res.ok)throw Error(data.error);
        db.pinnedThreads=data.pinned;c.sectionId=data.sectionId;save();renderSidebarHistory();if(body.contains(control))closeDialog()
      }catch(e){toast(e.message);control.disabled=false}
    });body.append(control)
  }
  if(c.thread&&!c.pending&&c.readState?.revision){
    const state=c.readState,operation=state.firstUnread?'read':'unread';
    const mark=row(operation==='read'?'标为已读':'标为未读','message-circle',async()=>{
      mark.disabled=true;
      try{
        const updated=await updateSessionReadState(c,state,operation);
        if(!$('activity-view').hidden)void refreshActivity();
        if(body.contains(mark))closeDialog();
        toast(!updated?'主机状态已变化，请重新选择。':operation==='read'?'已标为已读':'已标为未读')
      }catch(e){mark.disabled=false;toast(e.message)}
    });body.append(mark)
  }
  if(c.thread&&!c.pending&&c.messages?.length)body.append(row('从此对话创建分支','square-pen',()=>forkChat(c)));
  body.append(row('重命名','pencil',()=>renameChat(c)));
  if(c.messages?.length){
    const copy=row('复制 Markdown','copy',async()=>{
      try{await copyText(c.messages.map(m=>exportMessage(m,c)).join('\n\n'));if(body.contains(copy))closeDialog();toast('已复制对话')}
      catch{toast('浏览器未允许复制')}
    });
    body.append(copy,row('导出 Markdown','download',()=>downloadTranscript(c)))
  }
  if(anchor?.id==='header-options')anchorHeaderMenu(anchor)
}
function downloadTranscript(c){
  const content=c.messages.map(m=>exportMessage(m,c)).join('\n\n');
  const url=URL.createObjectURL(new Blob([content],{type:'text/markdown;charset=utf-8'}));const a=element('a');a.download=c.title.replace(/[\\/:*?"<>|]/g,'_')+'.md';a.href=url;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);closeDialog()
}
function anchorHeaderMenu(button){
  const dialog=$('dialog'),rect=button.getBoundingClientRect();
  dialog.classList.add('header-menu');
  dialog.style.setProperty('--menu-left',Math.max(8,Math.min(rect.right-224,innerWidth-232))+'px');
  dialog.style.setProperty('--menu-top',rect.bottom+5+'px');
  const body=$('dialog-body');
  enableMenuNavigation(body);
  body.querySelector('.modal-row:not(:disabled)')?.focus()
}
function enableMenuNavigation(body){
  body.onkeydown??=event=>{
    const buttons=Array.from(body.querySelectorAll('button:not(:disabled)'));
    const index=buttons.indexOf(document.activeElement);
    if(!buttons.length)return;
    const next={Home:0,End:buttons.length-1,ArrowDown:(index+1)%buttons.length,ArrowUp:(index-1+buttons.length)%buttons.length}[event.key];
    if(next!==undefined){event.preventDefault();buttons[next].focus()}
  };
}
async function forkChat(c,lastTurn){
  const body=modal('创建对话分支'),status=element('p','quiet','正在等待主机创建分支…');body.append(status);
  const key=lastTurn||'end';c.forkRequests??={};
  const request=c.forkRequests[key]??=(lastTurn?null:c.forkRequest)||crypto.randomUUID();save();
  try{
    const res=await deviceFetch('/api/thread-fork',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({thread:c.thread,request,lastTurn})});
    const result=await res.json();if(!res.ok)throw Error(result.error);
    if(!lastTurn)delete c.forkRequest;delete c.forkRequests[key];save();
    if(body.contains(status)&&$('dialog').open)await loadRemoteChat({thread:result.thread,title:c.title+' · 分支',updated:Date.now()/1000})
  }catch(e){if(body.contains(status)){status.textContent=e.message;body.append(row('核对分支结果','server',()=>forkChat(c,lastTurn)))}}
}
const quotaButton=document.querySelector('#app-rail [data-action="account-usage"]');
let quotaRequest,quotaCheckedAt=0,quotaHostReady=false;
function renderQuotaRing(groups){
  const windows=(groups.find(group=>group.name.toLowerCase()==='codex')||groups[0])?.windows||[];
  const weekly=windows.find(w=>w.windowDurationMins===10080);
  const short=windows.find(w=>w.windowDurationMins===300);
  const ring=document.createElementNS('http://www.w3.org/2000/svg','svg');
  ring.setAttribute('viewBox','2.5 2.5 27 27');ring.setAttribute('aria-hidden','true');
  function path(d,cls){
    const p=document.createElementNS(ring.namespaceURI,'path');
    p.setAttribute('d',d);p.setAttribute('class',cls);ring.append(p);return p
  }
  const labels=[];
  function segment(d,win,label){
    path(d,'quota-track');
    if(!win||!Number.isFinite(win.usedPercent)||win.resetsAt&&win.resetsAt*1000<=Date.now())return;
    const used=Math.max(0,Math.min(100,win.usedPercent));
    labels.push(label+'剩余 '+Math.round(100-used)+'%');
    if(used===100)return;
    const fill=path(d,'quota-fill');
    fill.setAttribute('pathLength','100');fill.setAttribute('stroke-dasharray','100');
    fill.setAttribute('stroke-dashoffset',String(used))
  }
  if(weekly&&short){
    segment('M6.4244 7.9652 A12.5 12.5 0 0 1 25.5756 7.9652',short,'5 小时');
    segment('M3.6899 13.8294 A12.5 12.5 0 1 0 28.3101 13.8294',weekly,'本周')
  }else segment('M16 3.5 A12.5 12.5 0 1 1 16 28.5 A12.5 12.5 0 1 1 16 3.5',weekly||short,weekly?'本周':'5 小时');
  path('M16 10.5 21.5 16 16 21.5 10.5 16Z','quota-symbol');
  quotaButton.replaceChildren(ring);
  quotaButton.title=matchMedia('(hover:hover)').matches?['账号用量',...labels].join(' · '):'账号用量';
  quotaButton.setAttribute('aria-description',labels.join('，'))
}
async function readQuota(){
  if(!quotaRequest)quotaRequest=(async()=>{
    const res=await deviceFetch('/api/account-usage',{method:'POST'}),data=await res.json();
    if(!res.ok)throw Error(data.error);
    renderQuotaRing(data.groups);quotaCheckedAt=Date.now();return data
  })().finally(()=>{quotaRequest=null});
  return quotaRequest
}
function refreshQuotaRing(){
  if(quotaHostReady&&document.visibilityState==='visible'&&Date.now()-quotaCheckedAt>=300000)
    void readQuota().catch(()=>renderQuotaRing([]))
}
renderQuotaRing([]);
document.addEventListener('visibilitychange',refreshQuotaRing);
mobile.addEventListener('change',refreshQuotaRing);
setInterval(refreshQuotaRing,300000);
let agyQuotaRequest;
function readAgyQuota(){
  if(!agyQuotaRequest)agyQuotaRequest=agyRequest('usage').finally(()=>{agyQuotaRequest=null});
  return agyQuotaRequest
}
function quotaDuration(window){
  const mins=window.windowDurationMins;
  if(mins>0)return mins%1440===0?mins/1440+' 天':mins%60===0?mins/60+' 小时':mins+' 分钟';
  return window.label||'当前窗口'
}
function renderQuotaSection(section,service,groups){
  const fragment=document.createDocumentFragment();
  fragment.append(element('h3','quota-service',service));
  for(const group of groups){
    const card=element('section','quota-group');
    if(groups.length>1||group.name.toLowerCase()!==service.toLowerCase())
      card.append(element('h4','',group.name));
    for(const w of group.windows){
      const duration=quotaDuration(w);
      const remaining=Math.max(0,Math.min(100,100-w.usedPercent));
      const heading=element('div','quota-window');
      heading.append(element('span','',duration+'剩余额度'),element('strong','',new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2}).format(remaining)+'%'));
      const meter=element('progress','quota-meter');meter.max=100;meter.value=remaining;
      meter.setAttribute('aria-label',group.name+' '+duration+'剩余额度');
      card.append(heading,meter);
      if(Number.isFinite(w.resetsAt))card.append(element('p','quiet','重置时间 '+new Date(w.resetsAt*1000).toLocaleString()))
    }
    fragment.append(card)
  }
  section.replaceChildren(fragment)
}
async function accountUsage(restore=false){
  const body=openSidePage('account-usage','账号用量',restore===true);if(!body)return;
  const sections=element('div','quota-sections');
  const refresh=row('刷新用量','server',()=>accountUsage(true));
  body.append(sections,refresh);
  async function load(service,read){
    const section=element('section','quota-provider'),status=element('p','quiet','正在读取…');
    status.setAttribute('role','status');section.append(element('h3','quota-service',service),status);sections.append(section);
    try{
      const data=await read();
      if(!body.contains(section))return;
      if(data.groups?.length)renderQuotaSection(section,service,data.groups);
      else status.textContent='主机没有返回用量窗口'
    }catch(error){if(body.contains(section))status.textContent=error.message}
  }
  const requests=[load('Codex',readQuota)];
  if(devicePath)requests.push(load('Antigravity CLI',readAgyQuota));
  await Promise.all(requests)
}

function activeThreadView(){
  const panel=$('activity-view'),open=panel.hidden;
  panel.hidden=!open;
  document.querySelector('#side .history').hidden=open;
  const button=document.querySelector('[data-action="active-threads"]');
  button.setAttribute('aria-pressed',String(open));
  button.title=open?'关闭活动视图':'活动视图';
  if(open){renderActivity();void refreshActivity(true)}
}
let hostActivity=[],agyHostActivity=[],activityRowsKey,activityNotice='',activityRequest;
const completedAgyActivity=new Set();
const activityPushes=new Map();
const latestSessionPush=new Map();
function activityMatchesStatus(item,update){
  if(update.agent==='codex')return !!update.sessionId&&item.thread===update.sessionId;
  return (!!update.sessionId&&item.session===update.sessionId)|| (!!update.jobId&&item.id===update.jobId)
}
function mergeActivitySnapshot(snapshot,current,agent){
  for(const update of activityPushes.values()){
    if(update.agent!==agent)continue;
    snapshot=snapshot.filter(item=>!activityMatchesStatus(item,update));
    snapshot.push(...current.filter(item=>activityMatchesStatus(item,update)))
  }
  return snapshot
}
function hostWaitLabel(flags){
  if(flags?.includes('waitingOnApproval'))return '等待审批';
  if(flags?.includes('waitingOnUserInput'))return '等待回复';
  return null
}
function matchesActivityChat(chat,item){
  return isAntigravity(item)?(!!item.session&&item.session===chat.agySession||!!item.id&&item.id===chat.pending):
    !!item.thread&&item.thread===chat.thread
}
function agyActivityFor(chat){
  return agyHostActivity.find(item=>matchesActivityChat(chat,item))
}
function resumeAgyActivity(chat){
  if(!isAntigravity(chat)||chat.pending)return;
  const item=agyActivityFor(chat);
  if(!item?.id||chat.parent===item.id)return;
  chat.pending=item.id;chat.phase=item.activity||'正在处理任务…';
  void poll(chat)
}
function openActivityChat(item){
  const chat=materializeWorkspaceChat(item);
  if(isAntigravity(item)&&!item.session&&item.id&&!chat.pending){
    chat.pending=item.id;chat.phase=item.activity||'正在处理任务…';void poll(chat)
  }
  return openCachedChat(chat)
}
function sessionActivityLabel(chat,item){
  const thread=chat?.thread||item?.thread;
  const agy=isAntigravity(chat||item);
  const sessionKey=agy?'antigravity:'+(chat?.agySession||item?.session||chat?.pending||item?.id):'codex:'+thread;
  const lastPush=latestSessionPush.get(sessionKey);
  const ended=['completed','failed','cancelled'].includes(lastPush?.status);
  const pendingEnded=ended&&chat?.pending&&chat.pending===lastPush.jobId;
  const remote=(agy?(chat&&agyActivityFor(chat)):(thread&&hostActivity.find(entry=>entry.thread===thread)))||
    (ended?null:item);
  const wait=(!pendingEnded&&localWaitLabel(chat))||(remote?.waitingOnApproval?'等待审批':hostWaitLabel(remote?.flags||remote?.activeFlags));
  if(wait)return wait==='等待回复'?'需要用户输入':wait;
  if((chat?.pending&&!pendingEnded)||chat?.activeTurn||(chat&&runningAgyHistory.has(chat))||remote?.running||remote?.active===true)return '进行中';
  if(remote?.unread||(chat?.readState??item?.readState)?.firstUnread||(chat?chat.unreadReply:item?.unreadReply))return '未读';
  return ''
}
const sessionAgentNames=new Map([['codex','Codex'],['antigravity','Antigravity']]);
function sessionAgentIdentity(chat){
  const id=chat?.harness||'codex';
  return {id,name:sessionAgentNames.get(id)||id}
}
function sessionAgentBadge(chat){
  const {id,name}=sessionAgentIdentity(chat),badge=element('span','session-agent');
  badge.dataset.agent=id;badge.title=name;
  badge.setAttribute('role','img');badge.setAttribute('aria-label',name);
  if(id==='codex'){
    const image=element('img');
    image.src='/codex.png';image.alt='';
    badge.append(image)
  }else{
    badge.append(icon(id==='antigravity'?'agent-antigravity':'message-circle'))
  }
  return badge
}
function activityEntries(switcher=false){
  const entries=new Map(),selected=current(),split=visibleSideChat;
  const visibleSplit=!mobile.matches&&split?.form.getClientRects().length?split.chat:null;
  const waiting=new Map(),waitingDispatchTargets=[];
  for(const r of dispatches.values()){
    if(!dispatchWait(r)||r.cancelRequested)continue;
    const review=r.status==='waiting_approval',ref=review&&!r.returnJobId?r.to:r.from;
    waitingDispatchTargets.push({agent:ref?.agent,sessionId:ref?.sessionId,jobId:review&&!r.returnJobId?r.targetJobId:null});
    waiting.set('dispatch:'+r.id,{title:r.objective,chat:dispatchChatItem(ref),label:dispatchLabels[r.status],open:()=>{
      const latest=dispatches.get(r.id);
      if(latest)openDispatchSession(latest,!review||!!latest.returnJobId)
    }})
  }
  const coveredByDispatch=(chat,item)=>waitingDispatchTargets.some(target=>{
    const agy=isAntigravity(chat||item);
    if(target.agent==='antigravity'&&agy){
      return (!!target.sessionId&&(chat?.agySession===target.sessionId||item?.session===target.sessionId))||
        (!!target.jobId&&(chat?.pending===target.jobId||item?.id===target.jobId));
    }
    if(target.agent==='codex'&&!agy){
      return (!!target.sessionId&&(chat?.thread===target.sessionId||item?.thread===target.sessionId))||
        (!!target.jobId&&chat?.pending===target.jobId);
    }
    return false
  });
  for(const item of [...hostActivity,...agyHostActivity]){
    const local=db.chats.find(c=>matchesActivityChat(c,item));
    if(coveredByDispatch(local,item))continue;
    const label=sessionActivityLabel(local,item)||(item.active===false?'':'进行中');
    if(!label||local?.archived||(switcher&&(local===selected||(visibleSplit&&matchesActivityChat(visibleSplit,item))||label==='未读')))continue;
    const key=local?.id||(isAntigravity(item)?'agy:'+(item.session||item.id):'codex:'+item.thread);
    entries.set(key,{chat:local||item,title:local?.title||item.title,label,open:()=>openActivityChat(item)})
  }
  for(const c of db.chats){
    if(c.archived||coveredByDispatch(c,null)||(switcher&&(c===selected||c===visibleSplit)))continue;
    const label=sessionActivityLabel(c);
    if(!label||(switcher&&label==='未读'))continue;
    entries.set(c.id,{chat:c,title:c.title||'新聊天',label,open:()=>openCachedChat(c)})
  }
  return new Map([...waiting,...entries])
}
let workspaceSwitcherKey;
function renderWorkspaceSwitcher(){
  const bar=$('workspace-switcher'),entries=activityEntries(true);
  bar.hidden=!entries.size;
  const key=JSON.stringify([...entries].map(([id,r])=>[id,r.title,r.chat.harness,r.label,r.chat.cwd]));
  if(key===workspaceSwitcherKey)return;
  workspaceSwitcherKey=key;
  bar.replaceChildren(...[...entries.values()].map(({chat,title,label,open})=>{
    const pill=element('button','switcher-pill');
    const waiting=label==='待确认'||label==='等待审批'||label==='需要用户输入';
    const dot=sessionStatusDot(waiting?'waiting':'running',label,'switcher-dot');
    pill.type='button';pill.title=[title,sessionAgentIdentity(chat).name,label].join('，');pill.setAttribute('aria-label',pill.title);
    if(waiting)pill.dataset.waiting='true';
    pill.append(dot,sessionAgentBadge(chat),element('span','switcher-title',title));
    pill.onclick=open;
    return pill
  }))
}
function renderActivity(){
  renderWorkspaceSwitcher();
  if($('activity-view').hidden)return;
  const entries=activityEntries();
  const rows=$('activity-rows'),key=JSON.stringify([...entries].map(([id,r])=>[id,r.title,r.chat.harness,r.label,r.chat.cwd]));
  if(key!==activityRowsKey){
    rows.replaceChildren(...[...entries].map(([key,r])=>{
      const button=row(r.title,'message-circle',r.open,agentName(r.chat)+' · '+r.label);
      if(key.startsWith('dispatch:')){button.dataset.waiting='true';button.setAttribute('aria-label',r.title+'，'+r.label)}
      return button
    }));
    activityRowsKey=key
  }
  $('activity-status').textContent=rows.childElementCount?'':activityNotice||'当前没有活动任务。'
}
function refreshActivity(interactive=false){
  if(interactive===true&&!activityEntries().size){activityNotice='正在读取主机活动…';renderActivity()}
  if(activityRequest)return activityRequest;
  const fetchCodex=async()=>{
    const res=await deviceFetch('/api/active-threads',{method:'POST'}),data=await res.json();
    if(!res.ok)throw Error(data.error||'活动读取失败');
    return data.items||[]
  };
  const paths=[...new Map([...(db.agyWorkspacePaths||[]),...(db.hostProjects||[]).flatMap(project=>project.roots)]
    .filter(Boolean).map(path=>[projectDirectoryKey(path),path])).values()].slice(0,20);
  const requests=[fetchCodex()];
  if(devicePath&&agyAvailable!==false)requests.push(agyRequest('active',{paths}).then(result=>result.items||[]));
  activityRequest=Promise.allSettled(requests).then(([codex,agy])=>{
    const previous=JSON.stringify([hostActivity,agyHostActivity]);
    if(codex.status==='fulfilled'){
      const previousCodex=hostActivity;
      hostActivity=mergeActivitySnapshot(codex.value.map(item=>({...item,shared:true})),previousCodex,'codex');
      let codexSaved=false;
      for(const chat of db.chats){
        if(!isAntigravity(chat)&&chat.thread&&chat.activeTurn&&!chat.pending&&
           previousCodex.some(item=>item.thread===chat.thread)&&!hostActivity.some(item=>item.thread===chat.thread)){
          chat.activeTurn=null;chat.externalWait=null;
          const visible=(chat===current()&&chatViewVisible($('scroller')))||(visibleSideChat?.chat===chat&&chatViewVisible(visibleSideChat.form));
          if(visible){
            if(chat===current())void refreshCurrentHistory(chat,true);
            else if(visibleSideChat?.chat===chat)void visibleSideChat.refreshHistory?.()
          }else{
            chat.unreadReply=true;codexSaved=true
          }
        }
      }
      if(codexSaved)save()
    }
    if(agy?.status==='fulfilled'){
      const previousAgy=agyHostActivity;
      agyHostActivity=mergeActivitySnapshot(
        agy.value.filter(item=>!completedAgyActivity.has(item.id)).map(item=>({...item,harness:'antigravity'})),
        previousAgy,'antigravity');
      for(const chat of db.chats){
        if(runningAgyHistory.has(chat)&&previousAgy.some(item=>matchesActivityChat(chat,item))&&!agyActivityFor(chat)){
          if(!chat.agyQueueWaitingForHost)runningAgyHistory.delete(chat);
          if(composerChatVisible(chat))void refreshAgyHistory(chat)
        }
      }
    }
    if(agyAvailable===false)agyHostActivity=[];
    activityNotice=codex.status==='rejected'&&(!agy||agy.status==='rejected')?(codex.reason?.message||'活动读取失败'):'';
    if(current())resumeAgyActivity(current());
    if(visibleSideChat?.workspace&&visibleSideChat.form.getClientRects().length){
      resumeAgyActivity(visibleSideChat.chat);visibleSideChat.sync()
    }
    if(previous!==JSON.stringify([hostActivity,agyHostActivity])){
      renderSidebarHistory();renderWorkbench()
    }
    renderActivity()
  }).finally(()=>{completedAgyActivity.clear();activityPushes.clear();activityRequest=null});
  return activityRequest
}
function applySessionStatusPush(update){
  if(!update||(update.agent!=='codex'&&update.agent!=='antigravity')||typeof update.status!=='string')return;
  const sessionId=typeof update.sessionId==='string'?update.sessionId:'';
  const jobId=typeof update.jobId==='string'?update.jobId:'';
  if(!sessionId&&!jobId)return;
  const isCodex=update.agent==='codex';
  const isActive=update.status==='running'||update.status==='waiting_approval'||update.status==='waiting_question';
  const isTerminal=update.status==='completed'||update.status==='failed'||update.status==='cancelled';
  if(!isActive&&!isTerminal)return;
  const key=update.agent+':'+(sessionId||jobId);
  const previous=latestSessionPush.get(key);
  if(previous&&JSON.stringify(previous)===JSON.stringify(update))return;
  latestSessionPush.delete(key);latestSessionPush.set(key,update);
  if(latestSessionPush.size>512)latestSessionPush.delete(latestSessionPush.keys().next().value);
  if(activityRequest)activityPushes.set(key,update);
  const flags=update.status==='waiting_approval'?['waitingOnApproval']:update.status==='waiting_question'?['waitingOnUserInput']:[];
  const matching=db.chats.flatMap(owner=>[owner,...(owner.sideChats||(owner.sideChat?[owner.sideChat]:[]))])
    .filter(c=>isCodex?(!isAntigravity(c)&&!!sessionId&&c.thread===sessionId):
    (isAntigravity(c)&&((!!sessionId&&c.agySession===sessionId)||(!!jobId&&c.pending===jobId))));
  let needSave=false;
  if(isActive){
    if(isCodex){
      if(!sessionId)return;
      const existing=hostActivity.find(item=>item.thread===sessionId);
      const next={...(existing||{}),thread:sessionId,title:update.title||existing?.title||matching[0]?.title||'Codex 任务',
        cwd:update.cwd||existing?.cwd||matching[0]?.cwd||'',running:true,active:true,activeFlags:flags,
        waitingOnApproval:update.status==='waiting_approval',shared:true};
      if(existing)Object.assign(existing,next);
      else hostActivity=[...hostActivity,next];
      for(const c of matching){
        if(c.activeTurn&&!c.pending)c.externalWait=hostWaitLabel(flags)
      }
    }else{
      if(agyAvailable===false)return;
      const existing=agyHostActivity.find(item=>(!!sessionId&&item.session===sessionId)||(!!jobId&&item.id===jobId));
      const next={...(existing||{}),harness:'antigravity',session:sessionId||existing?.session||null,id:jobId||existing?.id||null,
        title:update.title||existing?.title||matching[0]?.title||'Antigravity 任务',
        cwd:update.cwd||existing?.cwd||matching[0]?.cwd||'',running:true,waitingOnApproval:update.status==='waiting_approval'};
      if(existing)Object.assign(existing,next);
      else agyHostActivity=[...agyHostActivity,next]
    }
  }else{
    if(isCodex){
      if(sessionId)hostActivity=hostActivity.filter(item=>item.thread!==sessionId);
      for(const c of matching){
        if(c.activeTurn||c.externalWait){c.activeTurn=null;c.externalWait=null;needSave=true}
        const visible=(c===current()&&chatViewVisible($('scroller')))||(visibleSideChat?.chat===c&&chatViewVisible(visibleSideChat.form));
        if(visible){
          if(!c.pending){
            if(c===current())void refreshCurrentHistory(c,true);
            else if(visibleSideChat?.chat===c)void visibleSideChat.refreshHistory?.()
          }
        }else if(update.status==='completed'||update.status==='failed'){
          c.unreadReply=true;needSave=true
        }
      }
      if(!matching.length&&sessionId&&(update.status==='completed'||update.status==='failed')){
        const indexed=db.hostIndex?.find(item=>item.thread===sessionId);
        if(indexed){indexed.unreadReply=true;needSave=true}
      }
    }else{
      if(jobId&&activityRequest)completedAgyActivity.add(jobId);
      agyHostActivity=agyHostActivity.filter(item=>!(sessionId&&item.session===sessionId)&&!(jobId&&item.id===jobId));
      for(const c of matching){
        runningAgyHistory.delete(c);
        const visible=(c===current()&&chatViewVisible($('scroller')))||(visibleSideChat?.chat===c&&chatViewVisible(visibleSideChat.form));
        if(visible){
          if(!c.pending)void refreshAgyHistory(c,true)
        }else if(update.status==='completed'||update.status==='failed'){
          c.unreadReply=true;needSave=true
        }
      }
    }
  }
  if(needSave)save();
  renderSidebarHistory();renderActivity();renderWorkbench()
}

const routeLabels={LAN:'局域网直连',P2P:'点对点直连',TURN:'TURN 中继',Relay:'服务器中继',Disconnected:'SDK 未确认路径'};
function firstTextTiming(job){
  const total=job.observedTextAt-job.created;
  if(!Number.isSafeInteger(job.observedTextAt)||!Number.isSafeInteger(job.created)||total<0)return null;
  const host=job.hostFirstTextMs;
  const timing={total,host:Number.isSafeInteger(host)&&host>=0?host:null,route:job.firstTextReader?.mode||null};
  if(Number.isSafeInteger(job.runtimeReadyAt)&&job.runtimeReadyAt>=job.created&&job.runtimeReadyAt<=job.observedTextAt)
    timing.prepare=job.runtimeReadyAt-job.created;
  if(Number.isSafeInteger(job.observedStartAt)&&job.observedStartAt>=job.created&&job.observedStartAt<=job.observedTextAt){
    timing.startAck=job.observedStartAt-job.created;
    timing.afterAck=job.observedTextAt-job.observedStartAt
  }
  const threadMs=job.hostSetupMs?.thread;
  if(Number.isSafeInteger(threadMs)&&threadMs>=0)timing.openThread=threadMs;
  const reader=job.firstTextReader;
  if(Number.isSafeInteger(reader?.attempt)&&reader.attempt>1){
    timing.readRetries=reader.attempt-1;
    const recovery=job.lastFollowRecovery;
    if(recovery?.attempt===reader.attempt&&[recovery.waitMs,recovery.openMs].every(ms=>Number.isSafeInteger(ms)&&ms>=0)){
      timing.retryWait=recovery.waitMs;timing.reopen=recovery.openMs
    }
    if(Number.isSafeInteger(reader.openedAt)&&Number.isSafeInteger(job.hostFirstTextAt)&&reader.openedAt>job.hostFirstTextAt)
      timing.lateReader=reader.openedAt-job.hostFirstTextAt
  }
  const clock=job.hostClock,forwarded=job.hostFirstTextForwardedAt;
  if(clock&&[clock.sentAt,clock.writeConfirmedAt,clock.receivedAt].every(Number.isSafeInteger)
    &&clock.sentAt<=clock.writeConfirmedAt&&clock.writeConfirmedAt<=clock.receivedAt){
    timing.commandWrite=clock.writeConfirmedAt-clock.sentAt;
    timing.echoAfterWrite=clock.receivedAt-clock.writeConfirmedAt
  }
  if(Number.isSafeInteger(forwarded)&&Number.isSafeInteger(job.hostFirstTextAt)&&forwarded>=job.hostFirstTextAt){
    timing.hostRead=forwarded-job.hostFirstTextAt;
    if(clock&&[clock.sentAt,clock.receivedAt,clock.hostAt].every(Number.isSafeInteger)&&clock.sentAt<=clock.receivedAt&&forwarded>=clock.hostAt){
      const aligned=job.observedTextAt-forwarded+clock.hostAt;
      if(aligned>=clock.sentAt)timing.returnRange=[Math.max(0,aligned-clock.receivedAt),aligned-clock.sentAt]
    }
  }
  return timing
}
function showFirstTextTiming(body,timing){
  if(!timing)return;
  const seconds=ms=>(Math.round(ms/10)/100).toFixed(2)+' 秒';
  body.append(element('h3','','最近有正文的网页轮次'),
    element('p','quiet','接收端受理到收到首段正文 · '+seconds(timing.total)));
  if(timing.browserTotal!=null)body.append(element('p','quiet','前台发送到页面收到首段正文 · '+seconds(timing.browserTotal)));
  if(timing.startAck!=null&&timing.afterAck!=null)body.append(
    element('p','quiet','接收端受理到确认轮次启动 · '+seconds(timing.startAck)),
    element('p','quiet','确认轮次启动到收到首段正文 · '+seconds(timing.afterAck)));
  if(timing.prepare!=null)body.append(element('p','quiet','接收端等待辅助程序就绪 · '+seconds(timing.prepare)));
  if(timing.commandWrite!=null)body.append(
    element('p','quiet','启动命令写入到确认 · '+seconds(timing.commandWrite)),
    element('p','quiet','写入确认到接收端读出启动回显 · '+seconds(timing.echoAfterWrite)));
  if(timing.openThread!=null)body.append(element('p','quiet','主机打开聊天 · '+seconds(timing.openThread)));
  if(timing.host!==null)body.append(element('p','quiet','主机启动轮次到首段正文 · '+seconds(timing.host)));
  if(timing.hostRead!=null)body.append(element('p','quiet','主机适配器收到首段到转发程序读出 · '+timing.hostRead+' 毫秒'));
  if(timing.returnRange)body.append(element('p','quiet','主机读出到接收端收到 · 约 '+timing.returnRange.join('–')+' 毫秒（含转发处理）'));
  if(timing.readRetries)body.append(element('p','quiet','收到首段前重试读取 · '+timing.readRetries+' 次'));
  if(timing.retryWait!=null)body.append(
    element('p','quiet','记录读取失败到开始重试 · '+seconds(timing.retryWait)),
    element('p','quiet','开始重试到主机读取命令就绪 · '+seconds(timing.reopen)));
  if(timing.lateReader!=null)body.append(element('p','quiet','主机已有首段正文到重新开始读取 · '+seconds(timing.lateReader)));
  if(timing.route)body.append(element('p','quiet','首段正文返回路径 · '+(routeLabels[timing.route]||timing.route)))
}
let connectionPageListeners;
async function connectionView(restore=false){
  const thread=current().thread;
  const body=openSidePage('connection','当前连接',restore===true);if(!body)return;
  const status=element('p','quiet',('正在通过 ds-harness-remote 检查 '+receiverName+'…'));
  status.setAttribute('role','status');body.append(row('主机会话','server',()=>remotePicker(false)),status,recoveryStatus);

  if(window.ReceiverConnection){
    const toggle=row('后台保持连接','monitor',()=>window.ReceiverConnection.setEnabled(!window.ReceiverConnection.isEnabled()));
    toggle.setAttribute('role','switch');
    body.append(toggle);
    const powerState=element('small','quiet');
    if(window.ReceiverConnection.openAppSettings){
      const settings=row('系统应用设置','settings',()=>window.ReceiverConnection.openAppSettings());
      settings.append(powerState);body.append(settings)
    }
    const update=()=>{
      toggle.setAttribute('aria-checked',String(window.ReceiverConnection.isEnabled()));
      if(window.ReceiverConnection.isBatteryExempt)
        powerState.textContent=window.ReceiverConnection.isBatteryExempt()?'已获 Android 省电豁免':'未获 Android 省电豁免'
    };
    update();
    connectionPageListeners=new AbortController();
    window.addEventListener('background-connection-changed',update,{signal:connectionPageListeners.signal});
    window.addEventListener('focus',update,{signal:connectionPageListeners.signal})
  }
  showFirstTextTiming(body,current().firstTextTiming);
  try{
    const res=await deviceFetch('/api/connection',{method:'POST'}),data=await res.json();
    const closed=data.lastDisconnect;
    if(body.contains(status)&&Number.isSafeInteger(closed?.at)){
      const reason=closed.reason==='unclassified'?'原因未知':closed.reason;
      const detail=[new Date(closed.at).toLocaleString(),reason,closed.code,closed.wsCode].filter(Boolean).join(' · ');
      body.append(element('p','quiet','上次主机连接断开 · '+detail))
    }
    if(!res.ok)throw Error(data.error||'连接检查失败');
    const name=element('bdi','',deviceScope?receiverName:data.host);
    if(deviceScope)name.setAttribute('data-receiver-name','');
    status.replaceChildren(name,' 已响应 · '+new Date(data.checkedAt).toLocaleTimeString())
    if(body.contains(status)){
      if(data.mode){body.append(element('p','quiet','本次检查的传输路径 · '+(routeLabels[data.mode]||data.mode)))}
      body.append(element('p','quiet','主机 Codex App Server · '+(data.appServerReady?'已响应':'未确认响应')));
      body.append(element('p','quiet','Remote 原生 Codex 接口 · '+(data.nativeCodex?'主机已提供':'主机未提供')))
      if(thread&&data.appServerReady){
        const activity=element('p','quiet','正在读取共享服务中的会话状态…');body.append(activity);
        try{
          const response=await deviceFetch('/api/thread-activity/'+thread,{method:'POST'}),snapshot=await response.json();
          if(!response.ok)throw Error(snapshot.error||'主机未返回会话状态');
          const states={active:'活动中',idle:'空闲',notLoaded:'未加载',systemError:'异常'};
          const turns={inProgress:'执行中',completed:'已完成',interrupted:'已停止',failed:'失败'};
          activity.textContent='共享服务中的当前会话 · '+(states[snapshot.state]||'未知')+
            (snapshot.turnStatus?' · 最近轮次'+(turns[snapshot.turnStatus]||snapshot.turnStatus):'');
          if(snapshot.state==='notLoaded')activity.textContent+='。可读取已保存的历史；原版窗口的实时状态尚未确认。'
        }catch{
          activity.textContent='当前会话状态暂时无法读取，可重新检查。'
        }
      }
    }
  }catch(e){status.textContent=e.message||'本地服务暂时无法访问'}
  if(body.contains(status))body.append(row('重新检查','server',()=>connectionView(true)))
}
function showPluginDestination(open,destination='plugins'){
  connectionPageListeners?.abort();
  const page=$('plugin-page');
  page.hidden=!open;
  $('layout').classList.toggle('plugins-open',open);
  syncWorkWidth();
  for(const button of $('app-rail').querySelectorAll('[data-action="home"],[data-action="plugins"],[data-action="scheduled"],[data-action="settings"]')){
    if(button.dataset.action===(open?(destination==='keyboard-shortcuts'?'settings':destination):'home'))button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current')
  }
  page.replaceChildren()
}
function restoreDestination(destination){
  if(destination==='connection')connectionView(true);
  if(destination==='plugins')pluginsView(true);
  if(destination==='scheduled')scheduledView(true);
  if(destination==='account-usage')accountUsage(true);
  if(destination==='settings')settings(true);
  if(destination==='keyboard-shortcuts')keyboardShortcuts(true)
}
function openSidePage(destination,title,restore){
  closeDialog();
  const entry=deviceHistoryEntry(browserHistory.state);
  if(!restore&&entry?.destination===destination)return;
  if(!restore&&entry){
    navEnd=entry.index+1;
    browserHistory.pushState({codexChat:{...entry,index:navEnd,destination}},'');
    pageStorage.setItem('codex-nav-end',String(navEnd))
  }
  const index=deviceHistoryEntry(browserHistory.state)?.index||0;
  $('chat-back').disabled=index<=0;$('chat-forward').disabled=index>=navEnd;
  if($('plugin-page').hidden)rememberReadingPosition();
  showPluginDestination(true,destination);
  $('layout').classList.remove('drawer');
  const body=$('plugin-page');
  body.append(btn('返回对话','chevron-down',()=>select(current()),'icon back-to-chat'),element('h1','',title));
  body.setAttribute('aria-label',title);
  return body
}
function scheduleDescription(rule){
  if(!rule)return '';
  const clauses=String(rule).replace(/^RRULE:/i,'').toUpperCase().split(';').map(c=>c.split('='));
  const units={MINUTELY:'分钟',HOURLY:'小时',DAILY:'天',WEEKLY:'周',MONTHLY:'个月',YEARLY:'年'};
  const weekdays={MO:'一',TU:'二',WE:'三',TH:'四',FR:'五',SA:'六',SU:'日'};
  const fields=Object.fromEntries(clauses),unit=units[fields.FREQ],interval=Number(fields.INTERVAL||1);
  if(!unit||!Number.isSafeInteger(interval)||interval<1||clauses.some(([k,v])=>!v||!['FREQ','INTERVAL','BYDAY','BYHOUR','BYMINUTE'].includes(k)))return '自定义周期';
  const parts=['每 '+interval+' '+unit];
  if(fields.BYDAY){
    const days=fields.BYDAY.split(',');
    if(days.some(d=>!weekdays[d]))return '自定义周期';
    parts.push(days.map(d=>'周'+weekdays[d]).join('、'))
  }
  if(fields.BYHOUR||fields.BYMINUTE){
    const hours=fields.BYHOUR?.split(','),minutes=fields.BYMINUTE?.split(',');
    if(hours?.length>24||minutes?.length>60||hours?.some(h=>!/^\d{1,2}$/.test(h)||Number(h)>23)||minutes?.some(m=>!/^\d{1,2}$/.test(m)||Number(m)>59))return '自定义周期';
    if(hours&&minutes)parts.push(hours.flatMap(h=>minutes.map(m=>h.padStart(2,'0')+':'+m.padStart(2,'0'))).join('、'));
    else if(hours)parts.push(hours.join('、')+' 时');
    else parts.push('第 '+minutes.join('、')+' 分钟')
  }
  return parts.join(' · ')
}
function scheduleTime(value){
  if(!Number.isSafeInteger(value)||value<=0)return '';
  const date=new Date(value);
  return Number.isFinite(date.getTime())?date.toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'long'}):''
}
function shortScheduleTime(value,now=new Date()){
  if(!scheduleTime(value))return '';
  const date=new Date(value),tomorrow=new Date(now);
  tomorrow.setDate(tomorrow.getDate()+1);
  const day=date.toDateString()===now.toDateString()?'今天':date.toDateString()===tomorrow.toDateString()?'明天':'';
  const time=date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
  return (day||date.toLocaleDateString('zh-CN',{year:date.getFullYear()===now.getFullYear()?undefined:'numeric',month:'short',day:'numeric'}))+' '+time
}
function scheduleHistory(entry,id){
  const rows=element('div','schedule-runs'),status=element('p','quiet'),more=element('button','modal-row','查看运行记录');
  status.setAttribute('role','status');entry.append(rows,status,more);
  let cursor=null;
  more.onclick=async()=>{
    more.disabled=true;status.textContent='正在读取运行记录…';
    try{
      const res=await deviceFetch('/api/scheduled-local/runs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,cursor})});
      const data=await res.json();if(!res.ok)throw Error(data.error||'运行记录读取失败');
      if(!entry.isConnected)return;
      for(const run of data.runs){
        const state={IN_PROGRESS:'运行中',PENDING:'等待中',ACCEPTED:'已接受',ARCHIVED:'已归档',PENDING_REVIEW:'待查看',FAILED:'失败',COMPLETED:'已完成'}[run.status]||run.status;
        const info=[scheduleTime(run.created),state].filter(Boolean).join(' · ');
        const title=run.title||'定时任务运行';
        rows.append(row(title,'message-circle',()=>loadRemoteChat({thread:run.thread,title,updated:run.created/1000}),info))
      }
      cursor=data.cursor;more.hidden=!cursor;more.textContent='加载更早的记录';
      status.textContent=rows.childElementCount?'':'主机尚无运行记录。'
    }catch(e){status.textContent=e.message}
    finally{more.disabled=false}
  }
}
async function scheduledView(restore=false){
  const body=openSidePage('scheduled','定时任务',restore);
  if(!body)return;
  const status=element('p','quiet',('正在读取 '+receiverName+' 的本地定时任务…')),list=element('div','schedule-list');
  const refresh=element('button','modal-row','刷新本地任务');
  const toolbar=element('div','schedule-toolbar'),search=element('input','field');
  search.type='search';search.maxLength=256;search.placeholder='搜索';search.setAttribute('aria-label','搜索定时任务');
  const filter=element('select','field'),sort=element('select','field');
  filter.setAttribute('aria-label','按状态筛选');sort.setAttribute('aria-label','排序方式');
  for(const [control,choices] of [[filter,[['','全部状态'],['ACTIVE','已启用'],['PAUSED','已暂停']]],[sort,[['','默认排序'],['next','下次运行'],['name','名称']]]]){
    for(const [value,label] of choices)control.add(new Option(label,value))
  }
  toolbar.append(search,filter,sort);
  const head=element('div','schedule-head');
  for(const title of ['任务','下次运行','计划'])head.append(element('span','',title));
  const empty=element('p','quiet','没有符合条件的任务');empty.hidden=true;
  status.setAttribute('role','status');body.append(toolbar,status,list,empty,refresh);
  let entries=[];
  function applyFilters(){
    const query=search.value.trim().toLocaleLowerCase();
    const ordered=entries.slice();
    if(sort.value==='name')ordered.sort((a,b)=>a.task.name.localeCompare(b.task.name,'zh-CN'));
    if(sort.value==='next'){
      const next=t=>t.status==='ACTIVE'&&t.nextRunAt>0?t.nextRunAt:Infinity;
      ordered.sort((a,b)=>next(a.task)-next(b.task))
    }
    let count=0;
    for(const {task,entry} of ordered){
      const state=task.status==='DISABLED'?'PAUSED':task.status;
      entry.hidden=!!(filter.value&&filter.value!==state)||!task.name.toLocaleLowerCase().includes(query);
      if(!entry.hidden)count++;
      list.append(entry)
    }
    empty.hidden=!entries.length||count>0;head.hidden=!count
  }
  search.oninput=applyFilters;filter.onchange=applyFilters;sort.onchange=applyFilters;
  async function load(){
    refresh.disabled=true;
    try{
      const res=await deviceFetch('/api/scheduled-local',{method:'POST'}),data=await res.json();
      if(!res.ok)throw Error(data.error||'定时任务读取失败');
      if(!body.contains(list))return;
      entries=[];list.replaceChildren(head);
      for(const task of data.tasks){
        const entry=element('details','plugin-entry'),summary=element('summary','schedule-row');
        const title=element('span','schedule-name');title.append(icon('scheduled'),element('span','',task.name));
        const time=task.status==='ACTIVE'?shortScheduleTime(task.nextRunAt):'';
        const next=element('span','schedule-next',time||({PAUSED:'已暂停',DISABLED:'已暂停'}[task.status])||'—');
        if(time)next.title=scheduleTime(task.nextRunAt);
        const freq=/(?:^|[:;])FREQ=(\w+)/i.exec(task.rrule||'')?.[1]?.toUpperCase();
        const frequency={MINUTELY:'每分钟',HOURLY:'每小时',DAILY:'每天',WEEKLY:'每周',MONTHLY:'每月',YEARLY:'每年'}[freq]||(task.rrule?'自定义':'—');
        summary.append(title,next,element('span','schedule-frequency',frequency));
        entry.append(summary);
        const schedule=scheduleDescription(task.rrule);
        if(schedule)entry.append(element('p','quiet',schedule));
        for(const [label,value] of [['上次运行',task.lastRunAt],['下次运行',task.status==='ACTIVE'?task.nextRunAt:null]]){
          const time=scheduleTime(value);if(time)entry.append(element('p','quiet',label+' · '+time))
        }
        entry.append(element('p','schedule-prompt',task.prompt));entries.push({task,entry});
        if(data.databaseAvailable)scheduleHistory(entry,task.id)
      }
      applyFilters();
      status.textContent=data.tasks.length?(''+receiverName+' 的本地定时任务'):(''+receiverName+' 当前没有可显示的本地定时任务。');
      if(data.skipped)status.textContent+=' 有 '+data.skipped+' 项配置无法读取。'
    }catch(e){status.textContent=e.message}
    finally{refresh.disabled=false}
  }
  refresh.onclick=load;await load()
}
async function pluginDetails(plugin){
  const body=modal(plugin.name),status=element('p','quiet','正在读取插件详情…');
  const identity=element('p','quiet',plugin.market+' · '+plugin.catalogName);
  const description=element('p','',plugin.description||'');description.hidden=!plugin.description;
  status.setAttribute('role','status');body.append(identity,description,status);
  try{
    const response=await deviceFetch('/api/plugins/detail',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({market:plugin.market,catalogName:plugin.catalogName})});
    const detail=await response.json();
    if(!body.contains(status)||!$('dialog').open)return;
    if(!response.ok)throw Error(detail.error||'无法读取插件详情');
    identity.textContent=[detail.market,detail.catalogName,detail.version].filter(Boolean).join(' · ');
    description.textContent=detail.description||plugin.description||'';description.hidden=!description.textContent;
    status.textContent=detail.installed?(detail.enabled?'已启用':'已停用'):'未安装';
    for(const line of [detail.developer&&'开发者 · '+detail.developer,
      detail.skills?.length&&'技能 · '+detail.skills.join('、'),
      detail.mcpServers?.length&&'MCP 服务 · '+detail.mcpServers.join('、')]){
      if(line)body.append(element('p','',line))
    }
    if(detail.detailAvailable===false)body.append(element('p','quiet','当前显示主机目录信息，扩展详情暂不可用。'));
  }catch(error){
    if(!body.contains(status)||!$('dialog').open)return;
    status.textContent=error.message;body.append(row('重试','server',()=>pluginDetails(plugin)))
  }
}
function pluginsView(restore=false){
  const body=openSidePage('plugins','插件',restore);
  if(!body)return;
  const status=element('p','quiet'),search=element('input','field'),results=element('div','results');
  search.type='search';search.maxLength=180;search.placeholder='搜索插件';search.setAttribute('aria-label','搜索插件');
  status.setAttribute('role','status');body.append(search,status,results);
  let revision=0,timer;
  async function load(version,section=null){
    if(version!==revision||!body.contains(status))return;
    const group=section?.installed??null,offset=section?.count||0;
    if(section)section.more.disabled=true;
    else status.textContent=('正在读取 '+receiverName+' 的插件…');
    try{
      const response=await deviceFetch('/api/plugins/page',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({query:search.value.trim(),group,offset})}),data=await response.json();
      if(version!==revision||!body.contains(status))return;
      if(!response.ok)throw Error(data.error||'插件目录读取失败');
      status.textContent=data.partial?'部分插件来源暂时无法读取。':'';
      for(const page of data.groups){
        if(!page.total&&!section)continue;
        const part=section||{installed:page.installed,count:0,root:element('section')};
        if(!section){part.root.append(element('h3','plugin-heading',page.installed?'已安装':'可用插件'));results.append(part.root)}
        part.more?.remove();
        for(const plugin of page.entries){
          const item=element('div','plugin-entry'),title=element('strong','',plugin.name);
          if(plugin.catalogName){
            const open=element('button','plugin-detail-trigger');open.type='button';open.setAttribute('aria-haspopup','dialog');
            open.append(title);open.onclick=()=>pluginDetails(plugin);item.append(open)
          }else item.append(title);
          if(plugin.market){
            const label=plugin.sameDisplayName&&plugin.catalogName?plugin.market+' · '+plugin.catalogName:plugin.market;
            const source=element('small','quiet',label);
            source.title=plugin.catalogName?plugin.catalogName+' @ '+plugin.market:'插件来源';item.append(source)
          }
          if(page.installed)item.append(element('small','quiet',plugin.enabled?'已启用':'已停用'));
          if(plugin.description)item.append(element('p','quiet',plugin.description));part.root.append(item)
        }
        part.count+=page.entries.length;
        if(page.entries.length&&part.count<page.total){
          part.more=row('显示更多（剩余 '+(page.total-part.count)+'）','chevron-down',()=>load(version,part));part.root.append(part.more)
        }
      }
      if(!results.childElementCount)status.textContent=search.value.trim()?'没有匹配的插件':'主机目录为空'
    }catch(e){
      if(version!==revision||!body.contains(status))return;
      status.textContent=e.message;
      if(section)section.more.disabled=false;
      else results.replaceChildren(row('重试','server',()=>{results.replaceChildren();load(version)}))
    }
  }
  search.oninput=()=>{++revision;clearTimeout(timer);results.replaceChildren();status.textContent='正在搜索…';const version=revision;timer=setTimeout(()=>load(version),300)};
  load(revision);search.focus()
}
let drawerOpener;
function dismissWorkbenchOverlay(){
  if(!$('context-usage-detail').hidden){hideContextUsage();return true}
  if(!document.dispatchEvent(new Event('workbench-back',{cancelable:true})))return true;
  const flyout=document.querySelector('.speed-flyout');
  if(WorkbenchComponents.dismissSpeedMenu(flyout)){
    flyout.parentElement.querySelector('.speed-trigger')?.focus();return true
  }
  if($('dialog').open){closeDialog();return true}
  if(!$('file-mentions').hidden){closeMentions();return true}
  if($('layout').classList.contains('drawer')){toggleSidebar();return true}
  if(!$('thread-find').hidden){$('find-close').click();return true}
  if(mobile.matches&&!$('workbench').hidden){$('work-hide').click();return true}
  return false
}
function toggleSidebar(){
  const layout=$('layout');
  if(mobile.matches||layout.classList.contains('compact-review')){
    if(layout.classList.toggle('drawer')){
      void refreshAgyDirectory();
      drawerOpener=document.activeElement;
      $('side').querySelector('button[data-action="new"]')?.focus({preventScroll:true})
    }else if(drawerOpener?.isConnected)drawerOpener.focus({preventScroll:true});
    return
  }
  db.collapsed=!db.collapsed;layout.classList.toggle('collapsed',db.collapsed);save()
}
function action(name,trigger){switch(name){case 'scheduled':scheduledView();break;case 'plugins':pluginsView();break;case 'home':db.collapsed=false;$('layout').classList.remove('collapsed');save();select(current());break;case 'new':start();break;case 'search':search();break;case 'close':closeDialog();break;case 'options':options(current(),trigger?.id==='header-options'?trigger:null);break;case 'settings':settings();break;case 'attach':attachmentMenu();break;case 'project':remotePicker(true);break;case 'permissions':permissionView();break;case 'account-usage':accountUsage();break;case 'usage':usageView();break;case 'plan-mode':void togglePlanMode();break;case 'agent':agentPicker();break;case 'models':modelPicker();break;case 'active-threads':activeThreadView();break;case 'refresh-activity':refreshActivity(true);break;case 'remote':remotePicker(false);break;case 'connection':connectionView();break;case 'sidebar':toggleSidebar();break}}
document.addEventListener('click',e=>{const hit=e.target.closest('[data-action]');if(hit){action(hit.dataset.action,hit);if(hit.id==='header-options')anchorHeaderMenu(hit)}});
function isDialogBackdrop(event){
  const dialog=$('dialog');
  if(event.target!==dialog)return false;
  const r=dialog.getBoundingClientRect();
  return event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom
}
let backdropPointer=null;
$('dialog').addEventListener('pointerdown',event=>{
  backdropPointer=event.isPrimary&&event.button===0&&isDialogBackdrop(event)?event.pointerId:null
});
$('dialog').addEventListener('pointercancel',()=>{backdropPointer=null});
$('dialog').onclick=event=>{
  const startedOutside=backdropPointer!==null&&(event.pointerId===undefined||event.pointerId===backdropPointer);
  backdropPointer=null;
  if(!startedOutside||!isDialogBackdrop(event))return;
  const modelMenu=$('dialog').classList.contains('model-menu');
  closeDialog();
  if(modelMenu&&document.elementFromPoint(event.clientX,event.clientY)===$('prompt'))$('prompt').focus({preventScroll:true})
};
function sidebarNeighbor(delta){
  const rows=Array.from(document.querySelectorAll('.history-row'));
  const selected=rows.findIndex(row=>row.classList.contains('active'));
  const index=selected>=0?selected+delta:delta>0?0:rows.length-1;
  rows[index]?.querySelector('button')?.click()
}
const commandMenuKeys=['k','shift+p'];
function openSideChatForFocus(){
  const chat=current(),view=chat.workView;
  if(!view?.ids.length)return;
  const records=attachedSideChats(chat).map(sideRecord);
  return records.find(record=>record.id===view.active&&view.ids.includes(record.id))||
    view.ids.map(id=>records.find(record=>record.id===id)).find(Boolean)
}
const commands=[
  {name:'键盘快捷键',icon:'sliders-horizontal',keys:['/'],run:keyboardShortcuts},
  {name:'在当前聊天中查找',icon:'search',keys:['f'],run:openThreadFind},
  {name:'添加本地文件',icon:'file-text',keys:['u'],run:()=>{closeDialog();$('file').click()}},
  {name:'设置',icon:'sliders-horizontal',keys:[','],run:settings},
  {name:'已归档聊天',icon:'message-circle',keys:[],run:archives},
  {name:'复制工作目录',icon:'copy',keys:['shift+c'],available:()=>!!current().cwd,run:async()=>{
    try{await copyText(current().cwd);toast('已复制工作目录')}
    catch{toast('浏览器未允许复制')}
  }},
  {name:'新聊天',icon:'square-pen',keys:['n','shift+o'],run:start},
  {name:'搜索聊天',icon:'search',keys:[],run:search},
  {name:'聚焦主聊天输入框',icon:'message-circle',keys:navigator.platform.startsWith('Mac')?[]:['alt+l'],primary:false,run:()=>{
    if(mobile.matches&&!$('workbench').hidden)$('work-hide').click();
    $('prompt').focus()
  }},
  {name:'搜索文件或输入 URL',icon:'search',keys:[],run:openWorkSearch},
  {name:'新建并行会话',icon:'square-pen',keys:[],available:()=>!!devicePath,run:()=>createParallelSession(current())},
  {name:'打开侧边聊天',icon:'message-circle',keys:['alt+s'],available:()=>!!current().thread&&!current().archived,run:()=>openRecord(sideChatTab)},
  {name:'聚焦侧边聊天',icon:'message-circle',keys:[],available:()=>!!openSideChatForFocus(),run:()=>{
    const record=openSideChatForFocus();
    if(record){openRecord(record);document.querySelector('.side-chat textarea')?.focus()}
  }},
  {name:'切换侧面板',icon:'panel-left',keys:['alt+b'],run:toggleWorkPanel},
  {name:'切换项目侧栏',icon:'panel-left',keys:['b','shift+s'],run:()=>action('sidebar')},
  {name:'后退',icon:'chevron-down',keys:['['],run:()=>$('chat-back').click()},
  {name:'前进',icon:'chevron-down',keys:[']'],run:()=>$('chat-forward').click()},
  {name:'上一个侧栏对话',icon:'message-circle',keys:['alt+[','alt+arrowleft'],run:()=>sidebarNeighbor(-1)},
  {name:'下一个侧栏对话',icon:'message-circle',keys:['alt+]','alt+arrowright'],run:()=>sidebarNeighbor(1)},
  {name:'重命名聊天',icon:'square-pen',keys:['alt+r'],run:()=>renameChat(current())}
];
function shortcutLabel(key,primary=true){
  const prefix=primary?(navigator.platform.startsWith('Mac')?'⌘':'Ctrl+'):'';
  return prefix+key.split('+').map(part=>part[0].toUpperCase()+part.slice(1)).join('+')
}
function keyboardShortcuts(restore=false){
  const body=openSidePage('keyboard-shortcuts','键盘快捷键',restore===true);
  if(!body)return;
  const toolbar=element('div','shortcut-search'),field=element('input','field');
  const capture=element('button','','使用快捷键搜索'),list=element('dl','shortcut-list');
  const empty=element('p','quiet','没有匹配的快捷键');
  empty.setAttribute('role','status');capture.type='button';
  let captureMode=false,captured=null;
  const entries=[{name:'命令菜单',keys:commandMenuKeys},...commands].filter(entry=>entry.keys.length);
  function render(){
    list.replaceChildren();
    const query=field.value.trim().toLowerCase().replaceAll(' ','');
    for(const entry of entries){
      const labels=entry.keys.map(key=>shortcutLabel(key,entry.primary!==false));
      if(captureMode?captured!==null&&!labels.includes(captured):
        ![entry.name,...labels].some(text=>text.toLowerCase().includes(query)))continue;
      const values=element('dd');
      for(const label of labels)values.append(element('kbd','',label));
      list.append(element('dt','',entry.name),values)
    }
    empty.hidden=list.childElementCount>0
  }
  function setCapture(enabled){
    captureMode=enabled;captured=null;field.value='';field.readOnly=enabled;
    field.type=enabled?'text':'search';field.placeholder=enabled?'按下搜索快捷键':'搜索快捷键';
    field.setAttribute('aria-label',enabled?'捕获搜索快捷键':'搜索键盘快捷键');
    capture.setAttribute('aria-pressed',String(enabled));render()
  }
  capture.onclick=()=>{setCapture(!captureMode);field.focus()};
  field.oninput=render;
  field.onkeydown=e=>{
    if(!captureMode||isCompositionKey(e)||e.key==='Tab')return;
    e.stopPropagation();e.preventDefault();
    if(e.key==='Escape'){setCapture(false);field.focus();return}
    if(e.repeat||['Control','Meta','Alt','Shift','AltGraph'].includes(e.key))return;
    const key=(e.altKey?'alt+':'')+(e.shiftKey?'shift+':'')+e.key.toLowerCase();
    const primary=navigator.platform.startsWith('Mac')?e.metaKey:e.ctrlKey;
    captured=shortcutLabel(key,primary);
    field.value=captured;
    render()
  };
  setCapture(false);toolbar.append(field,capture);body.append(toolbar,list,empty);
  const heading=body.querySelector('h1');heading.tabIndex=-1;heading.focus({preventScroll:true})
}
let lastFindPane=null,closeThreadFind;
function rememberFindPane(event){
  const pane=event.target.closest?.('#workbench,#stage');
  if(pane)lastFindPane=pane
}
document.addEventListener('pointerdown',rememberFindPane,true);
document.addEventListener('focusin',rememberFindPane,true);
function openThreadFind(){
  const bar=$('thread-find'),input=$('find-text'),work=$('workbench');
  const side=work.querySelector('.side-chat-history');
  const useSide=side?.getClientRects().length&&(mobile.matches||lastFindPane===work);
  const root=useSide?side:$('messages'),pane=useSide?side:$('scroller'),parent=useSide?work:$('stage');
  if(!bar.hidden){
    if(bar.parentElement===parent){input.focus();input.select();return}
    closeThreadFind(false)
  }
  parent.prepend(bar);
  const previous=document.activeElement,selection=window.getSelection()?.toString();
  bar.hidden=false;if(selection&&selection.length<=256)input.value=selection;
  let ranges=[],active=0,frame=0;
  function render(reveal){
    const range=ranges[active];
    $('find-count').textContent=input.value?(range?(active+1)+' / '+ranges.length:'0 个结果'):'';
    $('find-prev').disabled=$('find-next').disabled=ranges.length<2;
    if(window.CSS?.highlights){
      const highlights=new Highlight();for(const hit of ranges)highlights.add(hit);
      CSS.highlights.set('thread-hits',highlights);
      CSS.highlights.set('thread-active',new Highlight(...(range?[range]:[])))
    }
    if(!range||!reveal)return;
    const target=range.startContainer.parentElement;
    const slot=target.closest('[data-turn-hidden]');
    if(slot)root.querySelector('button[aria-controls~="'+CSS.escape(slot.id)+'"]')?.click();
    target.closest('.user-text.truncated')?.querySelector('.user-text-toggle')?.click();
    const timeline=target.closest('details.timeline');if(timeline)timeline.open=true;
    const output=target.closest('pre');
    if(output){
      const match=range.getBoundingClientRect(),bounds=output.getBoundingClientRect();
      if(match.top<bounds.top||match.bottom>bounds.bottom)
        output.scrollTop+=match.top-bounds.top-output.clientHeight/2+match.height/2;
      if(match.left<bounds.left||match.right>bounds.right)
        output.scrollLeft+=match.left-bounds.left-output.clientWidth/2+Math.min(match.width,output.clientWidth)/2
    }
    const box=range.getBoundingClientRect(),viewport=pane.getBoundingClientRect();
    pane.scrollTop+=box.top-viewport.top-viewport.height/2+box.height/2
  }
  function collect(reveal){
    const query=input.value;ranges=[];
    if(query){
      const pattern=new RegExp(Array.from(query,ch=>'\\u{'+ch.codePointAt(0).toString(16)+'}').join(''),'giu');
      for(const body of root.querySelectorAll('.user-text-viewport,.answer,.live-answer,.timeline-line code,.command-output:not([hidden]),.turn-plan > p,.plan-steps li > span:last-child')){
        const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT);
        let node;
        const blocks=new Map();
        while((node=walker.nextNode())){
          if(node.parentElement.closest('button,script,style,[aria-hidden=true]'))continue;
          const block=node.parentElement.closest('p,li,pre,td,th,h1,h2,h3,h4,h5,h6,blockquote')||body;
          if(!blocks.has(block))blocks.set(block,[]);
          blocks.get(block).push(node)
        }
        for(const nodes of blocks.values()){
          let offset=0,index=0;
          for(const match of nodes.map(n=>n.data).join('').matchAll(pattern)){
            while(offset+nodes[index].length<=match.index)offset+=nodes[index++].length;
            const range=new Range();range.setStart(nodes[index],match.index-offset);
            const end=match.index+match[0].length;
            while(offset+nodes[index].length<end)offset+=nodes[index++].length;
            range.setEnd(nodes[index],end-offset);ranges.push(range)
          }
        }
      }
    }
    active=Math.max(0,Math.min(active,ranges.length-1));render(reveal)
  }
  const observer=new MutationObserver(()=>{
    if(!frame)frame=requestAnimationFrame(()=>{frame=0;collect(false)})
  });
  observer.observe(root,{childList:true,subtree:true,characterData:true});
  const visibility=useSide?new ResizeObserver(()=>{
    if(!root.isConnected||!root.getClientRects().length)close(false)
  }):null;
  visibility?.observe(root);
  const move=step=>{if(ranges.length){active=(active+step+ranges.length)%ranges.length;render(true)}};
  function close(restore=true){
    visibility?.disconnect();observer.disconnect();cancelAnimationFrame(frame);document.removeEventListener('chat-selected',onSwitch);
    bar.hidden=true;input.value='';CSS.highlights?.delete('thread-hits');CSS.highlights?.delete('thread-active');
    $('workspace-switcher').after(bar);closeThreadFind=null;
    if(restore&&previous?.isConnected)previous.focus({preventScroll:true})
  }
  closeThreadFind=close;
  const onSwitch=()=>close(false);document.addEventListener('chat-selected',onSwitch);
  input.oninput=()=>{active=0;collect(true)};
  bar.onkeydown=e=>{
    if(isCompositionKey(e))return;
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close()}
    else if(e.target===input&&e.key==='Enter'){e.preventDefault();move(e.shiftKey?-1:1)}
  };
  $('find-prev').onclick=()=>move(-1);$('find-next').onclick=()=>move(1);$('find-close').onclick=()=>close();
  collect(true);input.focus();input.select()
}
function commandMenu(){
  const body=modal('命令菜单'),field=element('input','field'),results=element('div','results');
  field.placeholder='查找命令…';field.setAttribute('aria-label','查找命令');body.append(field,results);
  function render(){
    results.replaceChildren();
    for(const cmd of commands.filter(c=>(!c.available||c.available())&&c.name.includes(field.value.trim()))){
      const shortcut=cmd.keys[0];
      results.append(row(cmd.name,cmd.icon,()=>{closeDialog();cmd.run()},shortcut?shortcutLabel(shortcut,cmd.primary!==false):''))
    }
    if(!results.children.length)results.append(element('p','quiet','没有匹配的命令'))
  }
  field.oninput=render;
  body.onkeydown=e=>{
    if(!body.contains(field)||isCompositionKey(e))return;
    const buttons=Array.from(results.querySelectorAll('button'));if(!buttons.length)return;
    const index=buttons.indexOf(document.activeElement);
    if(e.key==='Enter'&&index<0){e.preventDefault();buttons[0].click()}
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault();const next=index<0?(e.key==='ArrowDown'?0:buttons.length-1):index+(e.key==='ArrowDown'?1:-1);
      buttons[(next+buttons.length)%buttons.length].focus()
    }
  };
  render();field.focus()
}
function setupDesktopMenus(){
  const bar=$('desktop-menus');
  const groups=[
    ['文件',[['新窗口',()=>window.open(location.pathname+'#new-window','_blank','noopener,popup')],['新聊天',start],['选择项目',()=>action('project')]]],
    ['编辑',[['撤销',()=>editDraft('undo')],['重做',()=>editDraft('redo')],['全选输入内容',()=>{$('prompt').focus();$('prompt').select()}],['设置',settings]]],
    ['视图',[['命令菜单',commandMenu],['切换项目侧栏',()=>action('sidebar')],['搜索聊天',search]]],
    ['帮助',[['Codex 连接信息',connectionView]]]
  ];
  function editDraft(command){$('prompt').focus();document.execCommand(command)}
  let active=null;
  function close(restore=false){
    if(!active)return;
    const {trigger,panel}=active;
    active=null;panel.remove();trigger.setAttribute('aria-expanded','false');
    if(restore)trigger.focus()
  }
  function open(trigger,entries){
    close();
    const panel=element('div','desktop-menu-popup');panel.setAttribute('role','menu');
    panel.setAttribute('aria-label',trigger.textContent);
    for(const [name,run] of entries){
      const item=element('button','',name);item.type='button';item.setAttribute('role','menuitem');
      item.onclick=()=>{close(true);run()};panel.append(item)
    }
    trigger.parentElement.append(panel);trigger.setAttribute('aria-expanded','true');
    active={trigger,panel};panel.firstElementChild.focus()
  }
  for(const [name,entries] of groups){
    const group=element('div','desktop-menu-group'),trigger=element('button','',name);
    trigger.type='button';trigger.setAttribute('aria-haspopup','menu');trigger.setAttribute('aria-expanded','false');
    group.append(trigger);bar.append(group);
    trigger.onclick=()=>active?.trigger===trigger?close(true):open(trigger,entries);
    trigger.onpointerenter=()=>{if(active&&active.trigger!==trigger)open(trigger,entries)};
    trigger.onkeydown=e=>{if(e.key==='ArrowDown'){e.preventDefault();open(trigger,entries)}}
  }
  bar.addEventListener('keydown',e=>{
    if(!active||e.defaultPrevented)return;
    const {panel,trigger}=active;
    const items=Array.from(panel.children),index=items.indexOf(document.activeElement);
    if(e.key==='Escape'){e.preventDefault();close(true)}
    if(['ArrowDown','ArrowUp'].includes(e.key)){
      e.preventDefault();items[(index+(e.key==='ArrowDown'?1:-1)+items.length)%items.length].focus()
    }
    if(['ArrowRight','ArrowLeft'].includes(e.key)){
      e.preventDefault();const groups=Array.from(bar.children),idx=groups.indexOf(trigger.parentElement);
      groups[(idx+(e.key==='ArrowRight'?1:-1)+groups.length)%groups.length].firstElementChild.click()
    }
  });
  document.addEventListener('pointerdown',e=>{if(!bar.contains(e.target))close()});
  document.addEventListener('focusin',e=>{if(!bar.contains(e.target))close()});
  mobile.addEventListener('change',()=>close())
}
setupDesktopMenus();
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&!e.defaultPrevented&&!$('dialog').open&&$('layout').classList.contains('drawer')){
    e.preventDefault();toggleSidebar();return
  }
  if(e.defaultPrevented||isCompositionKey(e)||e.getModifierState('AltGraph'))return;
  const primary=e.ctrlKey||e.metaKey;
  if(!primary&&!e.altKey)return;
  const letter=e.altKey&&e.code==='KeyS'?'s':e.key.toLowerCase();
  const key=(e.altKey?'alt+':'')+(e.shiftKey?'shift+':'')+letter;
  if(primary&&commandMenuKeys.includes(key)){e.preventDefault();if(!e.repeat)commandMenu();return}
  if($('dialog').open)return;
  const command=commands.find(cmd=>(cmd.primary!==false)===primary&&cmd.keys.includes(key)&&(!cmd.available||cmd.available()));
  if(command){e.preventDefault();if(!e.repeat||key.startsWith('alt+arrow'))command.run()}
});
$('file').onchange=async()=>{
  const input=$('file'),batch=Array.from(input.files);input.value='';
  await addLocalFiles(batch)
};
function attachDropTarget(form,getChat){
  form.addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault()});
  form.addEventListener('drop',e=>{
    if(!e.dataTransfer.types.includes('Files'))return;
    e.preventDefault();void addLocalFiles(Array.from(e.dataTransfer.files),getChat())
  })
}
attachDropTarget($('composer'),current);
const maxImageBytes=2*1024*1024;
const maxUploadPreviewBytes=256*1024;
function draftImageBytes(files){
  let bytes=0;
  for(const {url} of files){
    if(!url)continue;
    const length=url.length-url.indexOf(',')-1;
    bytes+=Math.floor(length*3/4)-(url.endsWith('==')?2:url.endsWith('=')?1:0)
  }
  return bytes
}
const isDraftImage=file=>['image/png','image/jpeg','image/webp'].includes(file.type);
function draftImagesNeedFit(files){
  return draftImageBytes(files)>maxImageBytes||
    files.some(file=>file.url&&!/^data:image\/(png|jpeg|webp);base64,/.test(file.url))
}
function imageMimeType(name){
  return ({png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif',
    svg:'image/svg+xml',avif:'image/avif',bmp:'image/bmp',ico:'image/x-icon'})[name.split('.').pop().toLowerCase()]
}
function previewableFile(file){
  if(file.type.startsWith('image/'))return file;
  const type=imageMimeType(file.name);
  return type?new File([file],file.name,{type}):null
}
function imageDataUrl(file){
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(file)
  })
}
function storedImageFile(attachment){
  const comma=attachment.url.indexOf(','),header=attachment.url.slice(0,comma);
  const type=/^data:(image\/[^;,]+);base64$/.exec(header)?.[1];
  if(!type)throw Error('无法读取草稿中的图片');
  const bytes=Uint8Array.from(atob(attachment.url.slice(comma+1)),ch=>ch.charCodeAt(0));
  return new File([bytes],attachment.name,{type})
}
async function fitDraftImage(file,budget){
  if(file.size<=budget&&isDraftImage(file))return file;
  let bitmap,objectUrl;
  try{
    try{bitmap=await createImageBitmap(file)}catch{
      objectUrl=URL.createObjectURL(file);bitmap=new Image();bitmap.src=objectUrl;
      try{await bitmap.decode()}catch{throw Error('无法读取图片 '+file.name)}
    }
    const canvas=document.createElement('canvas'),width=bitmap.naturalWidth||bitmap.width,height=bitmap.naturalHeight||bitmap.height;
    const longest=Math.max(width,height),minScale=Math.min(1,320/longest);
    let scale=Math.min(1,2560/longest);
    while(true){
      canvas.width=Math.max(1,Math.round(width*scale));canvas.height=Math.max(1,Math.round(height*scale));
      const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
      const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/webp',.9));
      if(!blob)throw Error('设备无法转换这张图片');
      if(blob.size<=budget){
        const extension=blob.type==='image/png'?'png':'webp';
        return new File([blob],file.name.replace(/\.[^.]*$/,'')+'.'+extension,{type:blob.type})
      }
      if(Math.max(canvas.width,canvas.height)<=320)throw Error('剩余空间不足，请移除部分图片');
      scale=Math.max(minScale,scale*Math.min(.8,Math.sqrt(budget/blob.size)*.95))
    }
  }finally{bitmap?.close?.();if(objectUrl)URL.revokeObjectURL(objectUrl)}
}
async function fitInlineImages(images,budget){
  const keepOriginals=images.reduce((sum,file)=>sum+file.size,0)<=budget;
  const copies=images.slice(),fitting=[];
  for(const [index,file] of images.entries()){
    if(keepOriginals&&isDraftImage(file))budget-=file.size;
    else fitting.push({file,index})
  }
  fitting.sort((a,b)=>a.file.size-b.file.size);
  for(const [i,{file,index}] of fitting.entries()){
    const share=Math.floor(budget/(fitting.length-i));
    if(share<=0)throw Error('剩余空间不足，请移除部分图片');
    const copy=await fitDraftImage(file,share);
    budget-=copy.size;copies[index]=copy
  }
  return copies
}
async function fitComposerImages(chat,original){
  const draft=chat.draft;
  readingFiles.set(chat,1);refreshAttachmentTray(chat);
  try{
    const images=original.filter(file=>file.url).map(storedImageFile);
    const copies=await fitInlineImages(images,maxImageBytes);
    let index=0;
    const updated=await Promise.all(original.map(async attachment=>{
      if(!attachment.url)return attachment;
      const file=images[index],copy=copies[index++];
      if(copy===file)return attachment;
      const url=await imageDataUrl(copy);
      if(attachment.uploadPath)return {...attachment,url};
      return {...attachment,name:copy.name,size:copy.size,url}
    }));
    if(chat.files!==original||chat.draft!==draft||chat.archived||readingFiles.get(chat)!==1||
       !composerChatVisible(chat)||!$('receiver-setup').hidden)return;
    chat.files=updated;save();
    return updated
  }catch(error){toast(error.message||'无法处理图片')}
  finally{
    const left=readingFiles.get(chat)-1;
    if(left)readingFiles.set(chat,left);else readingFiles.delete(chat);
    refreshAttachmentTray(chat)
  }
}
function refreshAttachmentTray(chat){
  if(current()===chat)composer();
  else if(visibleSideChat?.chat===chat)visibleSideChat.sync()
}
function progressFor(chat,file,offset){
  const progress='正在上传 '+(file.type.startsWith('image/')||imageMimeType(file.name)?'图片':file.name)+' · '+(file.size?Math.floor(offset/file.size*100):0)+'%';
  if(uploadProgress.get(chat)!==progress){uploadProgress.set(chat,progress);refreshAttachmentTray(chat)}
}
async function uploadAttachment(chat,file,scope){
  if(file.size>64*1024*1024)throw Error(file.name+' 超过 64 MiB 上传上限');
  const params=new URLSearchParams({...scope,id:crypto.randomUUID(),name:file.name,total:String(file.size)});
  let offset=0;
  do{
    progressFor(chat,file,offset);params.set('offset',String(offset));
    const part=file.slice(offset,offset+128*1024);
    let data;
    for(let attempt=0;;attempt++){
      let response;
      try{
        response=await deviceFetch('/api/attachments/upload?'+params,{method:'POST',headers:{'Content-Type':'application/octet-stream'},
          body:part,signal:AbortSignal.timeout(60000)});
        data=await response.json();
        if(response.ok)break;
        throw Error(data.error||'主机未接收附件')
      }catch(error){
        if(attempt>=2||(response&&response.status<500&&response.status!==429))throw error;
        await sleep(500*(attempt+1))
      }
    }
    if(data.complete){
      if(data.size!==file.size||typeof data.path!=='string'||!data.path||typeof data.root!=='string'||!data.root)throw Error('主机附件回执无效');
      return {name:file.name,size:file.size,uploadPath:data.path,uploadRoot:data.root}
    }
    if(!Number.isSafeInteger(data.offset)||data.offset<=offset||data.offset>=file.size)throw Error('主机附件进度无效');
    offset=data.offset
  }while(offset<file.size)
}
async function addLocalFiles(batch,chat=current()){
  if(!batch.length||chat.archived)return;
  const scope=chat.thread?{thread:chat.thread}:chat.cwd?{cwd:chat.cwd,...(chat.projectId?{projectId:chat.projectId}:{})}:null;
  const prior=attachmentQueues.get(chat)||Promise.resolve();
  readingFiles.set(chat,(readingFiles.get(chat)||0)+1);refreshAttachmentTray(chat);
  const work=prior.catch(()=>{}).then(async()=>{
    const images=batch.map(previewableFile);
    if(isAntigravity(chat)&&images.every(Boolean))return addTextFiles(batch,images,chat);
    let supported=false;
    try{
      const res=await deviceFetch('/api/capabilities',{signal:AbortSignal.timeout(10000)});
      supported=res.ok&&(await res.json()).attachmentUpload===true
    }catch{/* Inline attachments also work in an offline draft. */}
    if(!supported||!scope){
      const inline=batch.every((file,i)=>images[i]||file.type.startsWith('text/')||
        /\.(?:txt|md|csv|tsv|json|log|js|py|ts|html|css|xml|yaml|yml)$/i.test(file.name));
      if(!inline)throw Error(supported?'请先选择主机项目，再上传文件':'当前主机连接未提供文件上传');
      await addTextFiles(batch,images,chat);return
    }
    for(const [i,file] of batch.entries()){
      const attachment=await uploadAttachment(chat,file,scope);
      const preview=images[i];
      if(preview){
        const budget=maxUploadPreviewBytes-draftImageBytes(chat.files);
        if(budget>0){
          try{attachment.url=await imageDataUrl(await fitDraftImage(preview,budget))}
          catch{/* The original is still available through the host file preview. */}
        }
      }
      chat.files=chat.files.concat(attachment);save();await saveTail;refreshAttachmentTray(chat)
    }
  });
  attachmentQueues.set(chat,work);
  try{await work}catch(error){toast(error.message||'附件上传失败')}
  finally{
    if(attachmentQueues.get(chat)===work)attachmentQueues.delete(chat);
    uploadProgress.delete(chat);
    const left=readingFiles.get(chat)-1;if(left)readingFiles.set(chat,left);else readingFiles.delete(chat);
    refreshAttachmentTray(chat)
  }
}
async function addTextFiles(batch,images,chat){
  const textFiles=batch.filter((_,index)=>!images[index]);
  if(textFiles.some(file=>file.size>14500))throw Error('单个文本附件最多 14500 字节');
  if(textFiles.reduce((total,file)=>total+file.size,0)>16000)throw Error('正文与附件合计最多 16 KB');
  const copies=await fitInlineImages(images.filter(Boolean),maxImageBytes-draftImageBytes(chat.files));
  const added=[];
  let index=0;
  for(const [i,file] of batch.entries()){
    if(images[i]){
      const copy=copies[index++];
      added.push({name:copy.name,size:copy.size,url:await imageDataUrl(copy)});
    }else{
      const text=await file.text();if(text.includes('\0'))throw Error('仅支持文本文件');
      added.push({name:file.name,text})
    }
  }
  const files=chat.files.concat(added);
  if(draftImageBytes(files)>maxImageBytes)throw Error('剩余空间不足，请移除部分图片');
  if(new TextEncoder().encode(promptWithFiles(chat.draft.trim(),files)).length>16000)throw Error('正文与附件合计最多 16 KB');
  chat.files=files;save();await saveTail
}
function pasteComposerFiles(event,chat){
  const files=Array.from(event.clipboardData?.files||[]);
  if(!files.length)return;
  event.preventDefault();
  const input=event.currentTarget,text=event.clipboardData.getData('text/plain');
  if(input.disabled||input.readOnly)return;
  if(text){
    input.setRangeText(text,input.selectionStart,input.selectionEnd,'end');
    input.dispatchEvent(new Event('input',{bubbles:true}))
  }
  void addLocalFiles(files,chat)
}
$('prompt').addEventListener('paste',event=>pasteComposerFiles(event,current()));
const promptBox=$('prompt');
function fitEditorViewport(){
  const layout=$('layout'),height=window.visualViewport?.height||window.innerHeight;
  const compact=document.activeElement===promptBox&&height<=420;
  layout.classList.toggle('short-editor',compact);
  if(compact)layout.style.setProperty('--editor-viewport',height+'px');
  else layout.style.removeProperty('--editor-viewport')
}
promptBox.addEventListener('focus',fitEditorViewport);
promptBox.addEventListener('blur',()=>requestAnimationFrame(fitEditorViewport));
window.visualViewport?.addEventListener('resize',fitEditorViewport);
window.addEventListener('resize',fitEditorViewport);
let composingPrompt=false,enterKeyDown=false;
const mentionBox=$('file-mentions'),mentionList=$('mention-list');
let mention=null,mentionTimer,queuedMention=null,mentionReading=false;
function closeMentions(){
  clearTimeout(mentionTimer);queuedMention=null;mention=null;
  mentionBox.hidden=true;
  if(mentionBox.parentElement===document.body)$('composer').prepend(mentionBox);
  mentionBox.classList.remove('command-suggestions');mentionList.replaceChildren();promptBox.removeAttribute('aria-activedescendant');
  promptBox.removeAttribute('aria-controls');promptBox.removeAttribute('aria-autocomplete')
}
function mentionContext(){
  const c=current(),end=promptBox.selectionEnd;
  if(document.activeElement!==promptBox||composingPrompt||c.archived||!c.cwd||end!==promptBox.selectionStart)return null;
  const match=/(?:^|[\s（(])@([^\s@]{1,180})$/u.exec(promptBox.value.slice(0,end));if(!match)return null;
  const roots=(db.hostProjects||[]).flatMap(project=>project.roots);
  const root=projectRootFor(c.cwd,roots);
  return root?{chat:c.id,root,query:match[1],start:end-match[1].length-1,end}:null
}
function composerCommands(query){
  const chat=current();
  if(savingGoals.has(chat))return [];
  const commands=[{name:'model',label:'选择模型'}];
  if(isAntigravity(chat))return commands.filter(command=>('/'+command.name).startsWith(query));
  if(chat.thread)commands.push({name:'side',label:'新建侧边聊天'});
  if(!chat.pending&&!chat.activeTurn){
    commands.push({name:'goal',label:'设置要持续追求的目标'});
    if(!nativePermissionMode||chat.collaborationMode==='plan'){
      commands.push({name:'plan',label:'计划模式'})
    }
  }
  return commands.filter(command=>('/'+command.name).startsWith(query))
}
function composerCommandRange(){
  const end=promptBox.selectionEnd,value=promptBox.value;
  if(document.activeElement!==promptBox||composingPrompt||current().archived||
    promptBox.selectionStart!==end||(end<value.length&&!/\s/u.test(value[end])))return null;
  const match=/(?:^|\s)(\/[a-z]*)$/i.exec(value.slice(0,end));
  return match?{start:end-match[1].length,end,query:match[1].toLowerCase()}:null
}
function openComposerCommand(name,range){
  closeMentions();promptBox.setRangeText('',range.start,range.end,'start');
  promptBox.dispatchEvent(new Event('input',{bubbles:true}));
  if(name==='goal'){void enableGoalComposer();return}
  if(name==='side'){openRecord(sideChatTab);return}
  if(name==='plan'){
    if(current().collaborationMode!=='plan')void togglePlanMode();
    return
  }
  const chat=current(),draft=promptBox.value;
  const restoreCaret=()=>{
    if(current()===chat&&promptBox.value===draft&&!$('dialog').open&&$('dialog').returnValue!=='outside-click'){
      promptBox.focus();promptBox.setSelectionRange(range.start,range.start)
    }
  };
  void modelPicker(false,true);
  $('dialog').addEventListener('close',restoreCaret,{once:true})
}
function chooseMention(index){
  if(mention?.command){
    const range=composerCommandRange(),command=mention.commands[index];
    if(mention.chat!==current().id||!range||range.query!==mention.query||!command){closeMentions();return}
    openComposerCommand(command.name,range);return
  }
  const context=mentionContext(),item=mention?.files[index];
  if(!item||!context||context.chat!==mention.chat||context.root!==mention.root||context.start!==mention.start||context.query!==mention.query){closeMentions();return}
  const path=projectEntryPath(mention.root,item.path);
  const token=/\s/u.test(path)?(isWindowsRoot(mention.root)?'"'+path+'"':JSON.stringify(path)):path;
  // The lookup uses the prefix at the caret, but accepting replaces the entire filename.
  const afterCaret=promptBox.value.slice(context.end);
  const tail=/^[\p{L}\p{N}\p{M}_./\\-]*/u.exec(afterCaret)[0].replace(/\.+$/u,'');
  const end=context.end+tail.length,suffix=promptBox.value.slice(end);
  const space=!suffix||!/^[\s\p{P}]/u.test(suffix)?' ':'';
  promptBox.setRangeText(token+space,context.start,end,'end');closeMentions();
  promptBox.dispatchEvent(new Event('input',{bubbles:true}))
}
function highlightMention(i){
  mention.index=i;for(const [n,button] of [...mentionList.children].entries())button.setAttribute('aria-selected',String(n===i));
  const active=mentionList.children[i];if(active){promptBox.setAttribute('aria-activedescendant',active.id);active.scrollIntoView({block:'nearest'})}
}
async function readMentions(request){
  if(mentionReading){queuedMention=request;return}mentionReading=true;
  try{
    let files;
    if(await nativePermissions()){
      if(mention!==request)return;
      const path=request.query.replaceAll('\\','/'),slash=path.lastIndexOf('/');
      const folder=slash<0?'':path.slice(0,slash),term=path.slice(slash+1).toLowerCase();
      if(path.startsWith('/')||folder.split('/').some(part=>part==='..'||part==='.'))throw Error('请输入项目内的相对路径');
      const c=current(),data=await projectDirectory(request.root,folder,c.cwd===request.root?c.thread:null);
      files=[...(data.files||[]),...data.folders].filter(name=>name.toLowerCase().includes(term)).map(name=>({path:folder?folder+'/'+name:name}));
      if(!files.length&&mention===request){request.loading=false;$('mention-status').textContent=data.truncated?'当前目录仅返回了部分条目':'当前目录没有匹配项，可输入子目录路径';return}
    }else files=await searchProjectFiles(request.root,request.query);
    if(mention!==request)return;
    request.files=files.slice(0,12);request.loading=false;
    $('mention-status').textContent=request.files.length?'':'没有匹配的项目文件';
    for(const [i,file] of request.files.entries()){
      const button=element('button','mention-option',file.path);button.type='button';button.tabIndex=-1;
      button.id='mention-option-'+i;button.setAttribute('role','option');
      button.onmousedown=e=>e.preventDefault();button.onclick=()=>chooseMention(i);mentionList.append(button)
    }
    if(request.files.length)highlightMention(0)
  }catch(err){if(mention===request){request.loading=false;$('mention-status').textContent=err.message}}
  finally{mentionReading=false;const next=queuedMention;queuedMention=null;if(next&&next===mention)void readMentions(next)}
}
function updateMentions(){
  const range=composerCommandRange(),commands=range?composerCommands(range.query):[];
  if(commands.length){
    closeMentions();mention={command:true,chat:current().id,query:range.query,commands,files:[],index:0};
    document.body.append(mentionBox);mentionBox.classList.add('command-suggestions');
    mentionBox.hidden=false;positionCommandMenu(mentionBox);mentionList.setAttribute('aria-label','命令');
    promptBox.setAttribute('aria-controls','mention-list');promptBox.setAttribute('aria-autocomplete','list');
    $('mention-status').textContent='';
    for(const [i,command] of commands.entries()){
      const button=element('button','mention-option','/'+command.name+'　'+command.label);
      button.type='button';button.tabIndex=-1;button.id=command.name+'-command-option';
      button.setAttribute('role','option');button.onmousedown=e=>e.preventDefault();
      button.onclick=()=>chooseMention(i);mentionList.append(button)
    }
    highlightMention(0);return
  }
  mentionList.setAttribute('aria-label','主机项目文件');
  const ctx=mentionContext();if(!ctx){closeMentions();return}
  if(mention&&mention.chat===ctx.chat&&mention.root===ctx.root&&mention.start===ctx.start&&mention.query===ctx.query)return;
  closeMentions();const request=mention={...ctx,files:[],loading:true,index:0};
  mentionBox.hidden=false;promptBox.setAttribute('aria-controls','mention-list');promptBox.setAttribute('aria-autocomplete','list');
  $('mention-status').textContent='正在查找项目文件…';mentionTimer=setTimeout(()=>readMentions(request),220)
}
document.addEventListener('chat-selected',closeMentions);
promptBox.addEventListener('click',updateMentions);
promptBox.addEventListener('keyup',e=>{
  if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)&&!e.isComposing)updateMentions()
});
promptBox.addEventListener('compositionstart',()=>{composingPrompt=true;closeMentions()});
promptBox.addEventListener('compositionend',()=>{composingPrompt=false;updateMentions()});
promptBox.onblur=()=>{enterKeyDown=false;composingPrompt=false;closeMentions()};
promptBox.oninput=()=>{
  const chat=current();chat.draft=promptBox.value;
  try{persistDraft(chat)}catch{storageWarning('草稿暂时无法保存，请保留当前页面。')}
  updateEnterHint();resize();updateMentions()
};
function acceptSuggestion(event){
  if(!mention||!(mention.command||mention.files.length||mention.loading))return false;
  event.preventDefault();
  if(!event.repeat&&(mention.command||mention.files.length))chooseMention(mention.index);
  return true
}
promptBox.onkeydown=e=>{
  if(mention&&!e.isComposing&&!composingPrompt&&e.keyCode!==229){
    if(e.key==='Escape'){e.preventDefault();closeMentions();return}
    const count=mention.command?mention.commands.length:mention.files.length;
    if(['ArrowDown','ArrowUp'].includes(e.key)&&count){
      e.preventDefault();highlightMention((mention.index+(e.key==='ArrowDown'?1:-1)+count)%count);return
    }
    if(mention.command&&e.key==='Tab'&&!e.shiftKey&&!e.altKey&&!e.ctrlKey&&!e.metaKey&&acceptSuggestion(e))return;
    if(e.key==='Enter'&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!promptBox.hasAttribute('data-android-ime')&&acceptSuggestion(e))return;
    if(['ArrowLeft','ArrowRight','Home','End','Tab'].includes(e.key))closeMentions()
  }
  if(e.key!=='Enter')return;
  enterKeyDown=true;
  if(e.defaultPrevented||e.isComposing||composingPrompt||e.keyCode===229||e.shiftKey||e.altKey)return;
  if(!e.ctrlKey&&!e.metaKey&&!sendsWithEnter(promptBox.value))return;
  e.preventDefault();if(!e.repeat)$('composer').requestSubmit()
};
promptBox.onkeyup=e=>{if(e.key==='Enter'||e.keyCode===229)enterKeyDown=false};
// Some software keyboards deliver the editor action without a keyboard event.
promptBox.addEventListener('beforeinput',e=>{
  if(!e.cancelable||e.defaultPrevented||enterKeyDown||e.isComposing||composingPrompt)return;
  if(e.inputType!=='insertLineBreak'&&e.inputType!=='insertParagraph')return;
  if(promptBox.hasAttribute('data-android-ime'))return;
  if(acceptSuggestion(e))return;
  if(sendsWithEnter(promptBox.value)){
    e.preventDefault();$('composer').requestSubmit()
  }
});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function waitForConnectionRetry(ms){
  return new Promise(resolve=>{
    const timer=setTimeout(finish,ms);
    window.addEventListener('online',finish);
    function finish(event){
      clearTimeout(timer);window.removeEventListener('online',finish);
      resolve(event?.type==='online')
    }
  })
}
function streamText(job){
  const parts=job.parts||[],progress=job.progress||{};
  const completed=progress.completedItem!==undefined?progress.completedItem===progress.activeItem:parts.at(-1)===progress.message;
  return [...parts,...(progress.message&&!completed?[progress.message]:[])].join('\n\n')
}
const pendingSteerReceipts=new WeakMap();
function addSupplement(c,message,fromReceipt=false){
  const pending=pendingSteerReceipts.get(c);
  if(!fromReceipt&&pending&&message.turn===pending.turn&&message.clientId===pending.request)pending.controller.abort();
  const saved=c.steerRequest;
  if(!fromReceipt&&!pending&&saved&&message.turn===saved.turn&&message.clientId===saved.request){
    const images=c.files.filter(file=>file.url).map(file=>file.url);
    if(promptWithFiles(c.draft.trim(),c.files)===saved.text&&JSON.stringify(images)===JSON.stringify(saved.images||[])){
      c.draft='';c.files=[]
    }
    delete c.steerRequest;save();if(current()===c)composer()
  }
  const existing=c.messages.find(m=>m.clientId===message.clientId);
  if(existing){
    const text=fromReceipt?existing.text:message.text??existing.text;
    const replaceImages=message.images?.length&&(!fromReceipt||!existing.images?.length)&&
      (message.images.length!==existing.images?.length||message.images.some((image,i)=>image!==existing.images[i]));
    if(text!==existing.text||replaceImages){
      const updated={...existing,text,images:replaceImages?message.images:existing.images};
      c.messages=c.messages.map(row=>row===existing?updated:row)
    }
    return
  }
  c.messages.push({role:'user',turn:message.turn,clientId:message.clientId,text:message.text,images:message.images})
}
async function* eventSnapshots(id){
  const source=new EventSource(devicePath+'/api/turn/'+id+'/events');
  let snapshot,closed=false,wake;
  let lastActivity=performance.now();
  const activity=()=>{lastActivity=performance.now()};
  const watchdog=setInterval(()=>{if(performance.now()-lastActivity>=45000)closeStream()},5000);
  source.addEventListener?.('heartbeat',activity);
  function closeStream(){closed=true;source.close();wake?.()}
  function resume(){
    if(!document.hidden&&(source.readyState!==EventSource.OPEN||performance.now()-lastActivity>=45000))closeStream()
  }
  document.addEventListener('visibilitychange',resume);
  window.addEventListener('receiver-reconnected',closeStream);
  window.addEventListener('offline',closeStream);
  source.onmessage=e=>{
    if(closed)return;
    try{
      const next=JSON.parse(e.data);
      if(next?.id!==id){closeStream();return}
      activity();
      snapshot=next;wake?.()
    }catch{closeStream()}
  };
  source.onerror=closeStream;
  try{
    while(!closed||snapshot){
      if(!snapshot){await new Promise(resolve=>{wake=resolve});continue}
      const next=snapshot;snapshot=null;yield next
    }
  }finally{
    clearInterval(watchdog);
    document.removeEventListener('visibilitychange',resume);
    window.removeEventListener('receiver-reconnected',closeStream);
    window.removeEventListener('offline',closeStream);
    source.close()
  }
}
async function* turnUpdates(id){
  const canStream=typeof EventSource==='function';
  let nextStream=0,retryDelay=1000;
  let misses=0;
  for(;;){
    if(canStream&&Date.now()>=nextStream){
      for await(const snapshot of eventSnapshots(id)){
        retryDelay=1000;misses=0;yield snapshot
      }
      yield {syncOnly:'catchup'};
      nextStream=Date.now()+retryDelay;retryDelay=Math.min(retryDelay*2,15000)
    }
    let job;
    try{
      const res=await deviceFetch('/api/turn/'+id,{cache:'no-store',signal:AbortSignal.timeout(10000)});
      if(res.ok){
        const snapshot=await res.json();
        if(snapshot?.id===id){job=snapshot;misses=0}
      }
      else if(await submissionMissing(res)&&++misses>3)job={status:'error',receiptUnknown:true,error:'接收端暂时找不到此任务，请核对主机记录。'}
    }catch{}
    yield job||null;
    const delay=canStream?Math.max(0,Math.min(1000,nextStream-Date.now())):job?180:1000;
    if(job)await sleep(delay);
    else if(await waitForConnectionRetry(delay)){nextStream=0;retryDelay=1000}
  }
}
async function refreshLegacyTurn(c,id,turn){
  try{
    const history=await threadApi({thread:c.thread});
    const first=c.messages.findIndex(m=>m.submissionId===id);
    const rows=history.messages.filter(m=>m.turn===turn);
    if(first<0||c.pending||c.parent!==id||rows[0]?.role!=='user'||rows.length<2)return;
    c.messages=c.messages.slice(0,first).concat(rows);save();
    if(current()===c)messages(false)
  }catch{/* The cached reply remains available when the host is offline. */}
}
function commitOrderedMessages(c,rows){
  const users=new Set(rows.filter(m=>m.clientId));c.messages=c.messages.filter(m=>!users.has(m)).concat(rows)
}
function restoreUnsent(c,id){
  const entry=c.outbox;
  if(entry?.id!==id)return;
  c.messages=c.messages.filter(m=>m.submissionId!==id);
  const later=c.draft;
  c.draft=[entry.draft,later].filter(Boolean).join('\n');
  if(later&&entry.draft){
    const offset=c.draft.length-later.length;
    if(current()===c&&promptBox.value===later){
      const {selectionStart,selectionEnd,selectionDirection}=promptBox;
      promptBox.value=c.draft;
      promptBox.setSelectionRange(selectionStart+offset,selectionEnd+offset,selectionDirection)
    }else if(current()!==c){
      const selection=draftSelections.get(c);
      if(selection){selection.start+=offset;selection.end+=offset}
    }
  }
  c.files=entry.files.concat(c.files);
  delete c.outbox
}
async function submissionMissing(response){
  if(response.status===404)return true;
  // Earlier receiver versions reported a missing state file as HTTP 400.
  return response.status===400&&(await response.json()).error==='无法找到这轮对话'
}
async function confirmSubmission(c,id,firstAttempt){
  const entry=c.outbox;
  if(!entry||entry.id!==id||entry.confirmed)return true;
  const {draft,files,options}=entry;
  const payload=JSON.stringify({...options,expectedThread:options.expectedThread??c.thread??null,id,prompt:promptWithFiles(draft.trim(),files),images:files.filter(f=>f.url).map(f=>f.url)});
  let delay=500;
  while(c.pending===id){
    try{
      if(firstAttempt)await saveTail;
      if(c.pending!==id)return false;
      let accepted=false;
      if(!firstAttempt){
        const existing=await deviceFetch('/api/turn/'+id,{cache:'no-store',signal:AbortSignal.timeout(10000)});
        if(existing.ok){
          const job=await existing.json();
          if(job.id!==id)throw Error('提交回执不匹配');
          accepted=true
        }else if(!await submissionMissing(existing))throw Error('暂时无法核对提交状态')
      }
      if(!accepted){
        const res=await deviceFetch('/api/turn',{method:'POST',headers:{'Content-Type':'application/json'},body:payload,signal:AbortSignal.timeout(15000)});
        const data=await res.json();
        if(data.code==='REMOTE_NOT_PAIRED')$('receiver-setup').hidden=false;
        else if(!res.ok&&res.status>=500)throw Error('接收端暂时不可用');
        if(c.pending!==id)return false;
        if(!res.ok){
          c.pending=null;c.error=data.error||'提交失败';restoreUnsent(c,id);
          save();renderSidebarHistory();renderActivity();
          if(current()===c){composer();messages()}else if(db.chats.includes(c))renderWorkbench();
          return false
        }
        if(data.id!==id)throw Error('提交回执不匹配')
      }
      if(c.pending!==id)return false;
      entry.confirmed=true;save();return true
    }catch{
      firstAttempt=false;c.phase='正在核对提交状态…';
      markTurnSync(c,'offline');
      if(current()===c)messages(false);else if(visibleSideChat?.chat===c)visibleSideChat.sync();
      const online=await waitForConnectionRetry(delay);
      delay=online?500:Math.min(delay*2,8000)
    }
  }
  return false
}
const renderedModelLabels=new WeakMap();
const observedChats=new WeakMap();
const foregroundSubmissions=new WeakMap();
let foregroundRevision=0;
function leaveForeground(){
  foregroundRevision++;
  if(db.chats.some(chat=>chat.pending||(chat.sideChats||(chat.sideChat?[chat.sideChat]:[])).some(side=>side.pending)))save()
}
document.addEventListener('visibilitychange',()=>{if(document.hidden)leaveForeground()});
window.addEventListener('pagehide',leaveForeground);
async function poll(c,firstAttempt=false){
  const id=c.pending;if(!id||observedChats.get(c)===id)return;
  observedChats.set(c,id);
  try{if(!isAntigravity(c)&&!await confirmSubmission(c,id,firstAttempt))return;
    let lastView='',lastCheckpoint=0,checkpoint;
    for await(const j of (isAntigravity(c)?agyUpdates(c,id):turnUpdates(id))){
    if(c.pending!==id)break;
    if(!j||j.syncOnly){
      markTurnSync(c,j?.syncOnly||'offline');
      if(current()===c)messages(false);
      if(visibleSideChat?.chat===c)visibleSideChat.sync();
      continue
    }
    markTurnSync(c,j.reconnecting?'catchup':'synced');
    if(j.observedTextAt!=null&&c.firstTextTiming?.job!==id){
      const timing=firstTextTiming(j);
      if(timing){
        const sent=foregroundSubmissions.get(c);
        if(sent?.id===id&&current()===c&&!document.hidden&&sent.selection===selectionRevision&&sent.foreground===foregroundRevision)
          timing.browserTotal=Math.round(performance.now()-sent.started);
        c.firstTextTiming={job:id,...timing};
        foregroundSubmissions.delete(c)
      }
    }
    if(Object.hasOwn(j,'threadServiceTier'))c.threadServiceTier=j.threadServiceTier;
    const oldWait=localWaitLabel(c);
    const nextRequests=j.reconnecting&&!j.inputRequests?c.inputRequests||{}:j.status==='waiting'?j.inputRequests||{}:{};
    for(const token of Object.keys(c.inputRequests||{})){
      if(!Object.hasOwn(nextRequests,token))try{pageStorage.removeItem(questionDraftKey(c,token))}catch{}
    }
    if(!j.reconnecting||j.turn)c.turn=j.turn||null;
    c.inputRequests=nextRequests;if(current()===c)pendingQuestions(c);
    if(visibleSideChat?.chat===c&&visibleSideChat.questions.isConnected)pendingQuestions(c,visibleSideChat.questions);
    if(Object.hasOwn(j,'goal')){c.goal=j.goal;if(current()===c)renderGoal(c)}
    for(const message of j.supplements||[])addSupplement(c,message);
    const ordered=j.activityRows?.length?j.activityRows:Array.isArray(j.order)?orderedMessages(c,j):null;
    if(ordered)orderedSnapshots.set(c,ordered);else orderedSnapshots.delete(c);
    if(!c.cwd&&j.thread&&j.cwd){c.cwd=j.cwd;if(current()===c)renderProjectName(c)}
    if(j.thread)c.thread=j.thread;if(j.permissions)c.permissions=j.permissions;if(j.usage){c.usage=j.usage;if(!j.effective&&current()===c)renderContextUsage(c.usage)}if(j.effective){c.effective=j.effective;c.threadConfig=j.effective;if(c.selectionDuringTurn!==id)c.selectedForNext=false;if(current()===c)modelLabel(c)}if(j.status==='done'||j.status==='interrupted'){if(ordered?.length){
      commitOrderedMessages(c,ordered);
      if(j.status==='interrupted')c.messages.push({role:'status',turn:j.turn,status:'interrupted'})
    }else c.messages.push({role:'assistant',turn:j.turn,text:j.answer||'',items:j.progress?.items||[],interrupted:j.status==='interrupted'});
      if(Number.isSafeInteger(j.turnDurationMs)&&j.turnDurationMs>=0){
        const final=c.messages.findLast(m=>m.turn===j.turn&&(m.role==='assistant'||m.role==='status'));
        if(final)final.turnDurationMs=j.turnDurationMs
      }
      if(j.changedFiles?.length){
        const final=c.messages.findLast(m=>m.turn===j.turn&&(m.role==='assistant'||m.role==='status'));
        if(final)final.changedFiles=j.changedFiles
      }
      c.parent=id;c.thread=j.thread;c.pending=null;c.error=null;
      if(j.status==='done'&&!db.chats.includes(c)&&c.messages.some(m=>m.turn===j.turn&&m.role==='assistant'&&m.text)){
        c.unreadReply=true;
        if(attachedSideChats(current()).includes(c))renderWorkbench()
      }}
    else if(j.status==='error'){if(ordered?.length)commitOrderedMessages(c,ordered);c.pending=null;c.receiptUnknown=j.receiptUnknown===true;c.error=j.error||'远端执行失败';
      if(!j.turn&&(j.notSubmitted||/already has an active writer/i.test(c.error))){
        restoreUnsent(c,id);
        c.error=j.notSubmitted?(''+receiverName+' 离线。消息未发送，恢复连接后可重新发送。'):'主机上的另一个 Codex 实例正在写入此会话。消息未发送。';
        if(current()===c)composer()
      }}else if(j.reconnecting){
        const received=streamText(j);
        if(received&&received.startsWith(c.preview||''))c.preview=received;
        if(!c.items?.length&&j.progress?.items)c.items=j.progress.items
      }else{c.items=j.progress?.items||[];c.preview=streamText(j);const labels={command_execution:'正在执行命令…',mcp_tool_call:'正在调用工具…',web_search:'正在搜索…',file_change:'正在处理文件…'};c.phase=j.phase||(j.status==='preparing'?('正在连接 '+receiverName+'…'):labels[j.progress?.item]||(j.progress?.started?'正在处理任务…':'正在启动 Codex…'))}
    if(isAntigravity(c)){
      const item=agyHostActivity.find(item=>item.id===id);
      if(item)item.waitingOnApproval=localWaitLabel(c)==='等待审批';
      if(!c.pending){
        if(activityRequest)completedAgyActivity.add(id);
        runningAgyHistory.delete(c);
        agyHostActivity=agyHostActivity.filter(item=>item.id!==id)
      }
    }else if(!c.pending&&c.thread)hostActivity=hostActivity.filter(item=>item.thread!==c.thread);
    if(!c.pending&&j.status==='done'&&db.chats.includes(c)&&
      !(current()===c&&chatViewVisible($('scroller')))&&
      !(visibleSideChat?.chat===c&&chatViewVisible(visibleSideChat.form))&&c.messages.some(m=>m.turn===j.turn&&m.role==='assistant'&&m.text))
      c.unreadReply=true;
    if(oldWait!==localWaitLabel(c)||!c.pending)renderSidebarHistory();
    if(c.outbox?.id===id&&(j.turn||!c.pending))delete c.outbox;
    const content=ordered??[c.preview,c.items,j.stepPlan,j.proposedPlans];
    const view=JSON.stringify([c.pending,c.turn,c.phase,content,c.error,c.messages.length,c.messages.at(-1)?.images?.length,
      c.connectionSync,localWaitLabel(c),c.lastSyncAt&&Math.floor(c.lastSyncAt/1000)]);
    if(view!==lastView){
      lastView=view;
      const changed=checkpoint!==c.preview||j.reconnecting&&checkpoint===undefined;
      if(!c.pending||changed&&(!lastCheckpoint||Date.now()-lastCheckpoint>=750||j.reconnecting)){
        checkpoint=c.preview;lastCheckpoint=Date.now();save();
        if(j.reconnecting||!c.pending)await saveTail
      }
      if(current()===c)messages(false);if(visibleSideChat?.chat===c)visibleSideChat.sync()
    }
    if(oldWait!==localWaitLabel(c)||!c.pending){renderActivity();renderWorkbench()}
    if(!c.pending){
      if(isAntigravity(c)&&current()===c)composer();
      if(isAntigravity(c)&&c.historyMissing&&(current()===c||visibleSideChat?.chat===c))void refreshAgyHistory(c);
      orderedSnapshots.delete(c);if(current()===c)modelLabel(c);
      if(isAntigravity(c)){
        const promoted=c.agyQueue?.find(item=>item.id===c.agyPromoteNextId);
        delete c.agyPromoteNextId;
        if(promoted&&(j.status==='done'||j.status==='interrupted'))startNextAgyQueued(c,promoted);
        else if(j.status==='done')startNextAgyQueued(c);
        else for(const item of c.agyQueue||[])item.paused=true;
        save();syncChatComposer(c);
      }
      if(!ordered&&j.turn&&c.parent===id&&(j.parts?.length>1||j.progress?.items?.length))void refreshLegacyTurn(c,id,j.turn);
      break
    }
  }}finally{if(observedChats.get(c)===id)observedChats.delete(c);if(visibleSideChat?.chat===c)visibleSideChat.sync()}
}
async function steer(c,externalSideTurn=null){
  const draft=c.draft.trim(),originalFiles=c.files,id=c.pending||c.thread,turn=c.pending?c.turn:(externalSideTurn||c.activeTurn);
  let files=originalFiles;
  if(!turn||!id||c.stopping===turn||c.steering||readingFiles.has(c)||(!draft&&!files.length))return;
  if(draftImagesNeedFit(files)){
    files=await fitComposerImages(c,originalFiles);
    if(!files||readingFiles.has(c)||c.steering||c.stopping===turn||(c.pending||c.thread)!==id||
       (c.pending?c.turn:(externalSideTurn||c.activeTurn))!==turn)return
  }
  const images=files.filter(f=>f.url).map(f=>f.url);
  const text=promptWithFiles(draft,files);
  if(new TextEncoder().encode(text).length>16000){toast('单条消息最多 16 KB');return}
  if(c.steerRequest?.text!==text||c.steerRequest?.turn!==turn||JSON.stringify(c.steerRequest?.images||[])!==JSON.stringify(images))c.steerRequest={text,turn,images,request:crypto.randomUUID()};
  const payload=c.steerRequest,controller=new AbortController();
  pendingSteerReceipts.set(c,{turn,request:payload.request,controller});
  save();c.steering=true;
  if(visibleSideChat?.chat===c)visibleSideChat.sync();else if(current()===c)resize();
  document.dispatchEvent(new CustomEvent('draft-submitted',{detail:c.id}));
  try{
    try{
      const r=await deviceFetch((c.pending?'/api/steer/':'/api/thread-steer/')+id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:controller.signal});
      const data=await r.json();if(!r.ok||data.turn!==turn)throw Error(data.error||'主机未确认补充要求')
    }catch(error){if(!controller.signal.aborted)throw error}
    if(!externalSideTurn)addSupplement(c,{turn,clientId:payload.request,text:payload.text,images:payload.images},true);
    if(c.draft.trim()===draft)c.draft='';c.files=c.files.filter(f=>!files.includes(f));
    delete c.steerRequest;return true
  }catch(e){toast(e.message)}finally{
    pendingSteerReceipts.delete(c);delete c.steering;save();
    if(current()===c){composer();messages(false)}
    else if(visibleSideChat?.chat===c)visibleSideChat.sync()
  }
}
async function chooseComposerProject(c){
  if(c===current())return remotePicker(true);
  return remotePicker(true,c)
}
function syncQueuedTurn(c){
  save();renderSidebarHistory();renderActivity();
  if(c===current()){composer();messages()}
  else renderWorkbench()
}
function agyRunning(c){
  return !!(c.pending||runningAgyHistory.has(c)||c.agyQueueWaitingForHost)
}
function watchAgyQueue(c){
  if(c.pending||!c.agyQueueWaitingForHost||!c.agyQueue?.length||agyHistoryTimers.has(c))return;
  agyHistoryTimers.set(c,setTimeout(async()=>{
    if(!document.hidden&&!c.archived&&db.chats.includes(c)&&!c.pending&&c.agyQueueWaitingForHost&&c.agyQueue?.length)
      await refreshAgyHistory(c,true);
    agyHistoryTimers.delete(c);
    if(!c.archived&&db.chats.includes(c))watchAgyQueue(c)
  },2000))
}
function agyPayload(c,item){
  return {id:item.id,cwd:c.cwd,session:c.agySession,prompt:item.prompt,images:item.images,
    model:item.model??c.agyModel,mode:item.mode??c.agyMode}
}
function registerAgyQueue(c,id){
  if(c.agyOutbox||c.pending!==id)return;
  let previous=Promise.resolve(true);
  for(const item of c.agyQueue||[]){
    if(item.paused)continue;
    if(!agyQueueRequests.has(item)){
      const request=previous.then(async ready=>{
        await saveTail;
        if(!ready||c.pending!==id||!c.agyQueue.includes(item))return false;
        return agyRequest('submit',{...agyPayload(c,item),session:c.agySession||null,afterJobId:id,queue:true}).then(()=>true,()=>false)
      });
      agyQueueRequests.set(item,request)
    }
    previous=agyQueueRequests.get(item)
  }
}
function removeAgyQueued(c,item,field=null){
  if(!c.agyQueue?.includes(item)||c.agyPromoteNextId===item.id)return;
  c.agyQueue=c.agyQueue.filter(entry=>entry!==item);
  if(!c.agyQueue.length)delete c.agyQueueWaitingForHost;
  if(field){
    c.draft=[c.draft,item.text].filter(Boolean).join('\n');
    c.files=[...c.files,...item.files]
  }
  save();syncChatComposer(c);field?.focus();
  void Promise.resolve(agyQueueRequests.get(item)).then(()=>agyRequest('cancel-queued',{id:item.id})).catch(()=>{})
}
async function sendAgyQueuedNow(c,item){
  if(!c.agyQueue?.includes(item)||c.agyPromoteNextId||c.archived||c.historyMissing||!$('receiver-setup').hidden)return;
  if(!agyRunning(c)){startNextAgyQueued(c,item);return}
  const id=c.pending;
  if(!id||!c.turn||c.stopping===c.turn)return;
  c.agyPromoteNextId=item.id;save();syncChatComposer(c);
  await agyQueueRequests.get(item);
  if(c.pending!==id)return;
  try{
    try{await agyRequest('interrupt-next',{id,nextId:item.id})}
    catch(error){if(c.pending===id)await agyRequest('stop',{id})}
  }catch(error){
    if(c.pending!==id)return;
    delete c.agyPromoteNextId;save();syncChatComposer(c);toast(error.message)
  }
}
function renderAgyQueue(c,bar,field){
  const items=isAntigravity(c)&&!c.archived?c.agyQueue:null;
  bar.hidden=!items?.length;
  const canSend=!c.historyMissing&&$('receiver-setup').hidden&&(!agyRunning(c)||!!c.pending&&!!c.turn&&c.stopping!==c.turn);
  const view=agyQueueViews.get(bar);
  if(view?.items===items&&view?.canSend===canSend&&view?.promotion===c.agyPromoteNextId)return;
  agyQueueViews.set(bar,{items,canSend,promotion:c.agyPromoteNextId});
  bar.replaceChildren();if(bar.hidden)return;
  bar.append(element('strong','agy-queue-title','待发送 · '+items.length));
  for(const item of items){
    const line=element('div','agy-queue-row');
    const text=userDisplay({text:item.displayText||item.text,images:item.images}).text||'图片';
    const preview=element('span','agy-queue-preview',text);preview.title=text;
    line.append(preview);
    if(item.images.length)line.append(element('span','agy-queue-images',item.images.length+' 张'));
    const now=element('button','agy-queue-now','立即发送');now.type='button';
    now.title=agyRunning(c)?'停止当前任务并发送此消息':'发送此消息';
    now.onclick=()=>void sendAgyQueuedNow(c,item);now.disabled=!canSend||!!c.agyPromoteNextId;
    const edit=element('button','','编辑');edit.type='button';edit.onclick=()=>removeAgyQueued(c,item,field);
    const remove=btn('移除','x',()=>removeAgyQueued(c,item));
    edit.disabled=remove.disabled=c.agyPromoteNextId===item.id;
    line.append(now,edit,remove);bar.append(line)
  }
}
function attachAgyTurn(c,item,fromQueue=false){
  const {id,text,files,prompt,images}=item;
  delete c.agySessionPrecreated;delete c.agyQueueWaitingForHost;runningAgyHistory.delete(c);
  c.agyOutbox={...agyPayload(c,item),draft:text,files,...(fromQueue?{fromQueue:true}:{})};
  c.pending=id;c.error=null;c.preview='';c.items=[];c.turn=null;c.stopping=false;c.phase='正在发送…';
  if(!c.messages.length)c.title=(text||attachmentTitle(files[0])||'Antigravity').slice(0,45);
  c.messages.push({role:'user',text:submittedMessageText(text,files),agyPrompt:prompt,images,...imageOriginals(files),submissionId:id});
  c.updated=Date.now();syncQueuedTurn(c);
  if(current()!==c&&visibleSideChat?.chat===c)visibleSideChat.sync(id);
  void poll(c)
}
function startNextAgyQueued(c,item=null){
  const next=item??c.agyQueue?.find(entry=>!entry.paused);
  if(c.pending||!next||!c.agyQueue?.includes(next))return;
  c.agyQueue=c.agyQueue.filter(entry=>entry!==next);
  attachAgyTurn(c,next,true)
}
async function submitAgyTurn(c,trigger=$('model-picker')){
  const submittedDraft=c.draft,text=submittedDraft.trim(),originalFiles=c.files;
  if(text==='/model'){await modelPicker(false,false,c,trigger);return}
  if(sessionPreparations.has(c)){try{await sessionPreparations.get(c)}catch(error){toast(error.message);return}}
  if(!composerChatVisible(c)||!isAntigravity(c)||c.archived||c.historyMissing||c.draft!==submittedDraft||c.files!==originalFiles||
    readingFiles.has(c)||(!text&&!originalFiles.length))return;
  if(!c.cwd){await chooseComposerProject(c);return}
  let files=originalFiles;
  if(draftImagesNeedFit(files)){
    files=await fitComposerImages(c,originalFiles);
    if(!files||readingFiles.has(c)||!isAntigravity(c)||c.historyMissing)return
  }
  const prompt=promptWithFiles(text,files),images=files.filter(f=>f.url).map(f=>f.url);
  if(new TextEncoder().encode(prompt).length>16000||images.length>4){toast('消息最多 16 KB，可附 4 张图片');return}
  const item={id:crypto.randomUUID(),prompt,text,displayText:submittedMessageText(text,files),images,files,
    model:c.agyModel,mode:c.agyMode,created:Date.now()};
  c.files=[];c.draft='';
  if(agyRunning(c)){
    c.agyQueue=[...(c.agyQueue||[]),item];
    if(c.pending)registerAgyQueue(c,c.pending);
    else{c.agyQueueWaitingForHost=true;watchAgyQueue(c)}
    save();syncChatComposer(c);return
  }
  attachAgyTurn(c,item)
}
function queueCodexTurn(c,submittedDraft,files){
  const text=submittedDraft.trim(),id=crypto.randomUUID();
  delete c.receiptUnknown;delete c.selectionDuringTurn;
  c.pending=id;c.turn=null;c.stopping=false;c.preview='';c.items=[];c.phase='正在发送…';c.error=null;
  if(!c.messages.length&&(c===current()||!c.thread))c.title=(text||attachmentTitle(files[0])).slice(0,45);
  c.outbox={id,draft:submittedDraft,files,options:{approvalPolicy:c.approvalPolicy||'never',expectedThread:c.thread||null,
    parent:c.parent,cwd:c.cwd||null,projectId:c.projectId||null,sandbox:chatPermissionMode(c),
    collaborationMode:c.collaborationMode||null,...turnModelOptions(c)}};
  c.messages.push({role:'user',text:submittedMessageText(text,files),images:files.filter(f=>f.url).map(f=>f.url),...imageOriginals(files),submissionId:id});
  c.files=[];c.draft='';c.updated=Date.now();syncQueuedTurn(c);
  return id
}
$('composer').onsubmit=async e=>{e.preventDefault();const c=current(),submittedDraft=c.draft,text=submittedDraft.trim(),originalFiles=c.files;if(c.historyMissing||c.archived||!$('receiver-setup').hidden)return;const command=composerCommands(text.toLowerCase()).find(item=>'/'+item.name===text.toLowerCase());
  if(isAntigravity(c))return submitAgyTurn(c);
  if(command&&['model','plan'].includes(command.name)){openComposerCommand(command.name,{start:0,end:submittedDraft.length});return}
  if(savingGoals.has(c))return;
  if(/^\/goal(?:\s|$)/i.test(text)){
    if(!enableGoalComposer())return;
    c.draft=text.slice(5).trimStart();save();composer();
    if(c.draft.trim())submitGoal(c,c.draft.trim());
    return
  }
  if(c.goalMode){submitGoal(c,text);return}
  let files=originalFiles;
  if(/^\/side(?:\s|$)/.test(text)){
    if(!c.thread){toast('当前聊天开始后才能使用 /side');return}
    if(readingFiles.has(c))return;
    const question=text.slice(5).trim();
    if(new TextEncoder().encode(promptWithFiles(question,files)).length>16000){toast('单条消息最多 16 KB');return}
    openRecord(sideChatTab);
    const side=visibleSideChat;
    side.chat.draft=question;side.chat.files=files;c.draft='';c.files=[];save();composer();side.sync();
    if((question||files.length)&&await side.ready&&visibleSideChat===side&&side.form.isConnected&&side.chat.draft===question&&side.chat.files===files){
      side.form.requestSubmit()
    }
    return
  }
  if(c.pending||c.activeTurn){await steer(c);return}if(readingFiles.has(c)||(!text&&!files.length))return;
  if(draftImagesNeedFit(files)){
    files=await fitComposerImages(c,originalFiles);
    if(!files||readingFiles.has(c)||c.pending||c.activeTurn||c.goalMode||c.historyMissing)return
  }
  const prompt=promptWithFiles(text,files);if(new TextEncoder().encode(prompt).length>16000){toast('单条消息最多 16 KB');return}
  const foreground=document.hidden?null:{started:performance.now(),selection:selectionRevision,foreground:foregroundRevision};
  let native;
  try{native=await nativePermissions()}catch(error){toast(error.message);return}
  if(current()!==c||c.pending||c.activeTurn||c.archived||c.goalMode||savingGoals.has(c)||c.draft!==submittedDraft||c.files!==files||readingFiles.has(c))return;
  const unsupportedSpeed=native&&turnModelOptions(c).serviceTier&&projectCatalog(c.cwd||'')?.canSetServiceTier!==true;
  if(native&&(c.collaborationMode==='plan'||unsupportedSpeed)){
    const body=modal('调整聊天设置');
    body.append(element('p','',unsupportedSpeed?'当前主机的 Remote 插件只支持沿用主机速度。草稿已保留。':'当前主机连接只支持普通聊天。草稿已保留。'),
      row(unsupportedSpeed?'使用普通聊天并沿用主机速度':'使用普通聊天','check',()=>{
        if(c!==current())return;
        c.collaborationMode='default';if(unsupportedSpeed)delete c.speedChoice;save();closeDialog();composer();$('prompt').focus()
      }));
    return
  }
  if(native&&!supportsNativePermission(c)){
    void permissionView(true);return
  }
  document.dispatchEvent(new CustomEvent('draft-submitted',{detail:c.id}));
  const id=queueCodexTurn(c,submittedDraft,files);
  if(foreground)foregroundSubmissions.set(c,{id,...foreground});
  await poll(c,true)
};
let firstDirectoryRequest, directoryHeadRequest, lastDirectorySignature, lastDirectoryCheck=0;
function readDirectoryHead(){
  if(!directoryHeadRequest){
    lastDirectoryCheck=Date.now();
    directoryHeadRequest=threadApi({}).finally(()=>{directoryHeadRequest=null})
  }
  return directoryHeadRequest
}
async function checkDirectoryHead(pushed=false){
  if(document.visibilityState!=='visible'||!lastDirectorySignature||firstDirectoryRequest||
     directoryRequests.size||pendingProjectLoads.size||(pushed!==true&&Date.now()-lastDirectoryCheck<10000))return;
  try{
    const page=await readDirectoryHead();
    if(!firstDirectoryRequest&&!directoryRequests.size&&!pendingProjectLoads.size&&
       document.visibilityState==='visible'&&JSON.stringify(page)!==lastDirectorySignature){
      await directoryPage(null,page)
    }
  }catch{/* Keep the loaded directory available until the next foreground check. */}
}
const renamesDuringReads=new Set();
let directoryEvents,directoryWake,seenDirectoryRevision;
function syncDirectoryEvents(){
  if(directoryEvents||typeof EventSource!=='function')return;
  directoryEvents=new EventSource(devicePath+'/api/directory-events');
  directoryEvents.addEventListener('device-name',event=>{
    const name=JSON.parse(event.data);
    if(typeof name!=='string'||!name||receiverName===name)return;
    receiverName=name;
    document.querySelector('meta[name="receiver-name"]').content=name;
    renderReceiverName();if($('plugin-page').hidden)renderChatTitle(current())
  });
  directoryEvents.addEventListener('device-access-lost',leaveRevokedDevice);
  directoryEvents.addEventListener('session-status',event=>{
    let update;
    try{update=JSON.parse(event.data)}catch{return}
    applySessionStatusPush(update)
  });
  directoryEvents.addEventListener('thread-name',event=>{
    let rename;
    try{rename=JSON.parse(event.data)}catch{return}
    if(!rename||typeof rename.thread!=='string'||typeof rename.title!=='string')return;
    for(const changes of renamesDuringReads)changes.set(rename.thread,rename.title);
    let changed=syncSideTitles([{thread:rename.thread,threadName:rename.title}]);
    for(const list of [db.chats,db.hostIndex,db.pinnedThreads]){
      for(const item of list||[])if(item.thread===rename.thread&&item.title!==rename.title){
        item.title=rename.title;changed=true
      }
    }
    if(!changed)return;
    if(current()?.thread===rename.thread&&$('plugin-page').hidden)renderChatTitle(current());
    renderSidebarHistory();save()
  });
  directoryEvents.onmessage=event=>{
    const missed=seenDirectoryRevision&&seenDirectoryRevision!==event.lastEventId;
    seenDirectoryRevision=event.lastEventId;
    if(event.data!=='changed'&&!missed)return;
    clearTimeout(directoryWake);
    directoryWake=setTimeout(async()=>{
      try{
        await Promise.allSettled([firstDirectoryRequest,directoryHeadRequest,...directoryRequests.values(),...pendingProjectLoads]);
        await checkDirectoryHead(true)
      }catch{/* The periodic directory check remains available after disconnects. */}
    },50)
  }
}
const directoryRequests=new Map();
let directoryPreviewRevision=0;
function applyDirectoryPage(page,append,restoring=false){

  const index=new Map((append||restoring?db.hostIndex||[]:[]).map(item=>[item.thread,item]));
  for(const item of page.items){
    index.set(item.thread,item);
    const chat=db.chats.find(c=>c.thread===item.thread);
    if(chat){chat.archived=false;chat.title=item.title;chat.cwd=item.cwd;chat.projectId=item.projectId;if(item.readState)chat.readState=item.readState}
  }
  if(current()&&$('plugin-page').hidden)renderChatTitle(current());
  if(!append&&Array.isArray(page.pinned))db.pinnedThreads=page.pinned;
  if(!append&&Array.isArray(page.projects)){
    db.hostProjects=page.projects;renderProjectName(current());
    if(agyAvailable===true)for(const cwd of agyHostProjectRoots())void discoverAgyChats(cwd)
  }
  db.hostIndex=[...index.values()];syncSideTitles(page.items);
  if(!restoring)db.directoryCursor=page.cursor||null;
  save();renderSidebarHistory();
  if(restoring){directoryPreviewRevision++;$('directory-status').textContent='正在恢复更多会话…';return}
  $('directory-status').replaceChildren()
}
function directoryPage(cursor,head){
  if(cursor){
    if(!directoryRequests.has(cursor))directoryRequests.set(cursor,threadApi({cursor}).then(page=>{
      if(db.directoryCursor===cursor){
        db.directoryPageCount=(db.directoryPageCount||1)+1;applyDirectoryPage(page,true)
      }
      return page
    }).finally(()=>directoryRequests.delete(cursor)));
    return directoryRequests.get(cursor)
  }
  if(!firstDirectoryRequest)firstDirectoryRequest=(head?Promise.resolve(head):readDirectoryHead()).then(async page=>{
    const signature=JSON.stringify(page);
    const desired=db.directoryPageCount||1,visited=new Set();
    if((desired>1&&page.cursor)||Object.keys(db.projectPageCounts||{}).length)applyDirectoryPage(page,false,true);
    let count=1;
    while(count<desired&&page.cursor){
      if(visited.has(page.cursor))throw Error('主机返回了重复的目录游标');
      visited.add(page.cursor);
      const next=await threadApi({cursor:page.cursor});
      page={...page,items:page.items.concat(next.items),cursor:next.cursor};
      count++
    }
    await Promise.allSettled([...pendingProjectLoads]);
    const projectItems=[],restored=new Map();
    for(const [source,depth] of Object.entries(db.projectPageCounts||{})){
      if(!isProjectPath(source)&&Array.isArray(page.projects)&&!page.projects.some(project=>project.id===source))continue;
      const state={more:true,cursor:null,count:0};
      while(state.more&&state.count<depth){
        const {items,...next}=await fetchProjectPage(source,state);
        projectItems.push(...items);Object.assign(state,next);state.count++
      }
      restored.set(source,state)
    }
    projectPages.clear();for(const [source,state] of restored)projectPages.set(source,state);
    db.projectPageCounts=Object.fromEntries([...restored].map(([source,state])=>[source,state.count]));
    db.directoryPageCount=count;
    const merged={...page,items:[...projectItems,...page.items]};
    applyDirectoryPage(merged,false);lastDirectorySignature=signature;return merged
  }).finally(()=>{firstDirectoryRequest=null});
  return firstDirectoryRequest
}
async function syncArchiveFlags(chats){
  const revisions=chats.map(c=>{
    const next=(archiveChanges.get(c.thread)||0)+1;
    archiveChanges.set(c.thread,next);return next
  });
  const result=await archiveApi({ids:chats.map(c=>c.thread)});
  for(const [i,c] of chats.entries()){
    if(archiveChanges.get(c.thread)!==revisions[i])continue;
    c.archived=result.ids.includes(c.thread);
    if(c.archived){
      db.hostIndex=db.hostIndex?.filter(item=>item.thread!==c.thread);
      db.pinnedThreads=db.pinnedThreads?.filter(item=>item.thread!==c.thread)
    }
    if(c===current())archiveComposer(c)
  }
}
document.addEventListener('visibilitychange',()=>{
  syncThreadWatch();
  visibleSideChat?.syncSubscription();
  if(!document.hidden)void visibleSideChat?.refreshHistory();
  if(!document.hidden&&current())renderWorkbench();
  const c=current();
  if(c?.activeTurn&&!c.pending){
    if(document.visibilityState==='visible')void followExternalTurn(c,selectionRevision,true);
    else externalFollowers.get(c)?.wake?.()
  }
  if(document.visibilityState==='visible'&&c?.thread&&!c.pending){
    void refreshCurrentHistory(c);
    void syncArchiveFlags([c]).then(()=>{save();renderSidebarHistory()}).catch(()=>{})
  }
});
async function refreshSidebar(){
  void refreshAgyDirectory();
  const previousPreview=directoryPreviewRevision;
  const status=$('directory-status');status.replaceChildren();
  if(!db.hostIndex?.length)status.textContent='正在读取主机项目…';
  try{
    const page=await directoryPage(null),shown=new Set(page.items.map(t=>t.thread));
    const older=db.chats.filter(c=>c.thread&&!shown.has(c.thread));
    for(let i=0;i<older.length;i+=30){
      const batch=older.slice(i,i+30);await syncArchiveFlags(batch)
    }
    $('receiver-setup').hidden=true;resize();quotaHostReady=true;refreshQuotaRing();
    save();archiveComposer(current());renderSidebarHistory();status.replaceChildren();
    if(devicePath)void refreshActivity()
  }
  catch(e){
    if(e.code==='REMOTE_NOT_PAIRED')$('receiver-setup').hidden=false;
    else if(e.code==='REMOTE_HOST_ABSENT'||e.code==='REMOTE_HOST_OFFLINE')$('receiver-setup').hidden=true;
    resize();
    if(!$('receiver-setup').hidden&&$('retry-pairing').disabled)$('pairing-status').textContent='尚未检测到设备授权';
    status.textContent=directoryPreviewRevision!==previousPreview?'已显示最新首页，部分会话未能刷新。':db.hostIndex?.length?'主机目录未更新。':e.message;
    status.append(row('重试','server',refreshSidebar))
  }
}
async function receiverAuthorized(){
  if(firstDirectoryRequest){
    try{await firstDirectoryRequest}catch{await refreshSidebar()}
    return
  }
  if(!lastDirectorySignature||!$('receiver-setup').hidden)await refreshSidebar()
}
let recoveryTimer,recoveryPending=null,recoveryDelay=1000,lastConnectionId;
const networkReads=new Set();
const recoveryStatus=element('div','connection-recovery');
recoveryStatus.setAttribute('role','status');
async function recoverWorkbenchConnection(replace=false){
  if(!devicePath||document.hidden)return;
  if(recoveryPending&&replace!==true)return;
  clearTimeout(recoveryTimer);
  recoveryPending?.abort();
  const probe=new AbortController();
  recoveryPending=probe;
  const timeout=setTimeout(()=>probe.abort(),65000);
  const staleReads=[...networkReads];
  const previousChat=current(),previousHistory=historyRefreshes.get(previousChat);
  recoveryStatus.textContent='正在检查与 '+receiverName+' 的连接…';
  try{
    const response=await deviceFetch('/api/resume',{method:'POST',signal:probe.signal});
    const result=await response.json();
    if(recoveryPending!==probe)return;
    if(!response.ok||!result.connected)throw Error(result.error||'连接未恢复');
    const deviceSwitch=$('device-switch'),wasOffline=deviceSwitch.hasAttribute('data-offline');
    recoveryStatus.replaceChildren();delete deviceSwitch.dataset.offline;recoveryDelay=1000;
    if(wasOffline)renderReceiverName();
    if(document.hidden)return;
    const changed=lastConnectionId&&result.connectionId&&result.connectionId!==lastConnectionId;
    lastConnectionId=result.connectionId;
    if(result.reused!==true||changed||wasOffline){
      directoryEvents?.close();directoryEvents=null;
      threadWatch?.source.close();threadWatch=null;
      visibleSideChat?.syncSubscription(true);
      window.dispatchEvent(new Event('receiver-reconnected'))
    }
    syncDirectoryEvents();syncThreadWatch();
    if(previousHistory&&historyRefreshes.get(previousChat)===previousHistory)historyRefreshes.delete(previousChat);
    for(const controller of staleReads)controller.abort();
    await Promise.allSettled([firstDirectoryRequest,directoryHeadRequest]);
    if(recoveryPending!==probe||document.hidden)return;
    const chat=current();
    if(chat?.thread&&!chat.pending)void refreshCurrentHistory(chat);
    void visibleSideChat?.refreshHistory();
    void Promise.resolve(agyDirectoryRequest).then(()=>{
      agyDirectoryChecked=0;agyProjectChecked.clear();return refreshAgyDirectory()
    });
    void refreshSidebar()
  }catch(error){
    if(recoveryPending!==probe||document.hidden||leavingRevokedDevice)return;
    const retry=element('button','','立即重试');retry.type='button';retry.onclick=recoverWorkbenchConnection;
    $('device-switch').dataset.offline='';renderReceiverName();
    recoveryStatus.replaceChildren(document.createTextNode('正在等待 '+receiverName+' 恢复连接。'),retry);
    recoveryTimer=setTimeout(recoverWorkbenchConnection,recoveryDelay);
    recoveryDelay=Math.min(15000,recoveryDelay*2)
  }finally{
    clearTimeout(timeout);
    if(recoveryPending===probe)recoveryPending=null
  }
}
const resumeCurrentNetwork=()=>recoverWorkbenchConnection(true);
window.receiverNetworkResumed=()=>{
  if(!document.hidden)return resumeCurrentNetwork();
  document.addEventListener('visibilitychange',resumeCurrentNetwork,{once:true})
};
$('retry-pairing').onclick=async()=>{
  const button=$('retry-pairing');button.disabled=true;$('pairing-status').textContent='正在连接…';
  try{await refreshSidebar()}finally{button.disabled=false}
};
if('serviceWorker' in navigator)navigator.serviceWorker.register('/receiver-worker.js').catch(()=>{});
$('directory-next').onclick=async()=>{
  const more=$('directory-next');more.disabled=true;
  try{if(firstDirectoryRequest)await firstDirectoryRequest;if(db.directoryCursor)await directoryPage(db.directoryCursor)}
  catch(e){$('directory-status').textContent=e.message}
  finally{more.disabled=false}
};
async function threadApi(args,signal){
  const renames=new Map();renamesDuringReads.add(renames);
  const controller=new AbortController(),cancel=()=>controller.abort();
  const timeout=setTimeout(cancel,60000);
  if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
  networkReads.add(controller);
  try{
    const r=await deviceFetch('/api/threads',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args),signal:controller.signal});
    const data=await r.json();
    if(!r.ok)throw Object.assign(Error(data.error||'读取失败'),{code:data.code});
    if(args.thread&&(data.thread!==args.thread||!Array.isArray(data.messages)))throw Error('返回的聊天记录与所选会话不匹配，请重新读取');
    if(renames.size){
      if(renames.has(args.thread))data.name=renames.get(args.thread);
      for(const list of [data.items,data.pinned]){
        for(const item of list||[])if(renames.has(item.thread))item.threadName=item.title=renames.get(item.thread)
      }
    }
    return data
  }finally{renamesDuringReads.delete(renames);networkReads.delete(controller);clearTimeout(timeout);signal?.removeEventListener('abort',cancel)}
}
async function remotePicker(projects,parallelChat=null){
  const trigger=parallelChat?visibleSideChat?.form.querySelector('.side-permission-picker'):document.querySelector('[data-action=project]');
  const body=modal(projects?'选择远程项目':(''+receiverName+' 的会话'),projects?trigger:null),panel=element('div','results'),status=element('p','quiet','正在读取主机会话目录…');body.append(status,panel);
  if(projects&&menuAnchor){
    $('dialog').classList.add('composer-menu');positionComposerPopup()
  }
  const seen=new Set();
  const search=projects?element('input','field'):null;
  const empty=element('p','quiet','没有匹配的项目。');
  const visited=new Set();
  let moreProjects=null,loading=true,failed=false;
  function pickProject(path,id){
    if(!parallelChat){chooseProject(path,id);return}
    if(!composerChatVisible(parallelChat)||hasStartedSession(parallelChat))return;
    if(parallelChat.cwd!==path)clearAgyPreparation(parallelChat);
    parallelChat.cwd=path;parallelChat.projectId=id;save();closeDialog();syncChatComposer(parallelChat);
    visibleSideChat.form.querySelector('textarea')?.focus()
  }
  function filterProjects(){
    if(!search)return;
    const query=search.value.trim().toLocaleLowerCase();
    const choices=Array.from(panel.querySelectorAll('[data-project-option]'));
    for(const choice of choices)choice.hidden=!choice.textContent.toLocaleLowerCase().includes(query);
    const matched=choices.some(choice=>!choice.hidden);
    empty.hidden=!query||matched||loading||failed||!!moreProjects;
    if(query&&!matched&&moreProjects&&$('dialog').open){
      status.textContent='正在搜索更多项目…';moreProjects.click()
    }
  }
  if(search){
    search.type='search';search.placeholder='搜索项目';search.setAttribute('aria-label',search.placeholder);
    empty.hidden=true;empty.setAttribute('role','status');body.prepend(search);body.append(empty);
    search.oninput=filterProjects;
    body.onkeydown=event=>{
      if(isCompositionKey(event)||!['ArrowDown','ArrowUp','Enter'].includes(event.key))return;
      const choices=Array.from(panel.querySelectorAll('button:not([hidden]):not(:disabled)'));
      if(event.key==='Enter'){
        if(event.target===search){event.preventDefault();choices.find(button=>button.hasAttribute('data-project-option'))?.click()}
        return
      }
      if(!choices.length)return;
      event.preventDefault();const i=choices.indexOf(event.target);
      choices[(event.key==='ArrowDown'?i+1:i<0?choices.length-1:i-1+choices.length)%choices.length].focus()
    };
    if(!matchMedia('(pointer:coarse)').matches)search.focus()
  }
  function appendItems(items){
      for(const item of items){
        if(projects){const id=hostProject(item.cwd,item.projectId)?.id||null,key=JSON.stringify([id,item.cwd&&projectDirectoryKey(item.cwd)]);if(!item.cwd||seen.has(key))continue;seen.add(key);
          const choice=row(projectName(item.cwd,id),'folder-open',()=>pickProject(item.cwd,id),item.cwd);
          choice.dataset.projectOption=key;panel.append(choice);continue}
        if(seen.has(item.thread))continue;
        seen.add(item.thread);panel.append(row(item.title,'message-circle',()=>loadRemoteChat(item),agentNote(item)))
      }
  }
  const roots=()=>(db.hostProjects||[]).flatMap(p=>p.roots.map(cwd=>({cwd,projectId:p.id})));
  function appendSaved(){
    if(projects){
      appendItems(roots());
      appendItems((db.agyWorkspacePaths||[]).map(cwd=>({cwd})));
      appendItems(db.chats.filter(c=>c.cwd))
    }else{
      for(const c of db.chats.filter(isAntigravity)){
        if(c.archived||!hasStartedSession(c)||seen.has(c))continue;
        seen.add(c);panel.append(row(c.title,'message-circle',()=>openCachedChat(c),agentNote(c)))
      }
    }
  }
  appendSaved();
  if(devicePath){
    const manual=projects?element('button','modal-row','打开输入的主机目录'):null;
    function updateManual(){
      if(manual)manual.hidden=agyAvailable!==true||!isProjectPath(search.value.trim())
    }
    if(manual){
      manual.type='button';body.append(manual);updateManual();search.addEventListener('input',updateManual);
      manual.onclick=async()=>{try{const w=await agyRequest('workspace',{cwd:search.value.trim()});if(manual.isConnected)pickProject(w.path,null)}catch(error){toast(error.message)}}
    }
    void refreshAgyDirectory().then(()=>{if(panel.isConnected){appendSaved();filterProjects();updateManual()}});
  }
  if(db.hostIndex?.length){appendItems(db.hostIndex);status.textContent='已显示上次读取的目录，正在刷新…'}
  filterProjects();
  async function load(cursor){
    loading=true;failed=false;
    try{
      const page=projects&&cursor?await threadApi({cursor}):await directoryPage(cursor);
      if(!body.contains(panel)||!$('dialog').open)return;
      status.textContent=projects?(!parallelChat&&(current().thread||current().messages.length)?'选择项目将打开一条新任务。':'选择此草稿的工作目录。'):'选择会话以读取主机上的历史记录。';
      const focusedKey=panel.contains(document.activeElement)?document.activeElement.dataset.projectOption:null;
      if(!cursor){panel.replaceChildren();seen.clear();appendSaved()}
      appendItems(page.items);
      if(cursor)visited.add(cursor);
      if(page.cursor&&visited.has(page.cursor))throw Error('主机返回了重复的目录游标');
      if(page.cursor){
        const more=row('加载更多','chevron-down',()=>{more.remove();moreProjects=null;void load(page.cursor)});
        panel.append(more);if(projects)moreProjects=more
      }
      loading=false;filterProjects();
      if(!cursor&&focusedKey){const match=Array.from(panel.children).find(el=>el.dataset.projectOption===focusedKey&&!el.hidden);(match||search)?.focus()}
      if(!panel.children.length)status.textContent='此主机没有返回会话。'
    }catch(e){
      if(!body.contains(panel))return;
      loading=false;failed=true;empty.hidden=true;
      status.textContent=panel.children.length?'刷新失败，当前目录仍可浏览。':'读取失败：'+e.message;
      const retry=row('重试','server',()=>{retry.remove();load(cursor)});panel.append(retry)
    }
  }
  await load(null)
}

$('send').addEventListener('click',async e=>{
  const c=current(),turn=c.pending?c.turn:c.activeTurn;if(!turn||c.stopping===turn||c.draft.trim()||c.files.length)return;
  if(isAntigravity(c)){e.preventDefault();c.stopping=turn;resize();try{await agyRequest('stop',{id:c.pending})}catch(error){c.stopping=false;toast(error.message);if(current()===c)resize()}return}
  e.preventDefault();const path=c.pending?'/api/interrupt/'+c.pending:'/api/thread-interrupt/'+c.thread+'/'+turn;
  c.stopping=turn;resize();
  try{const res=await deviceFetch(path,{method:'POST'});const data=await res.json();
    if(res.status===409&&path.startsWith('/api/thread-interrupt/')){
      const check=await deviceFetch('/api/thread-activity/'+c.thread,{method:'POST'});
      const snapshot=check.ok?await check.json():null;
      if(snapshot?.turn===turn&&snapshot.turnStatus==='interrupted'){
        toast('该轮次已停止');
        if(c.activeTurn===turn&&!c.pending){
          c.activeTurn=null;c.externalWait=null;c.stopping=false;save();
          if(c===current()){composer();messages(false);await refreshCurrentHistory(c,true)}
        }
        return
      }
    }
    if(!res.ok)throw Error(data.error);toast('主机已接收停止请求')
  }catch(e){toast(e.message);c.stopping=false}
  if(c===current())resize()
});
function effortName(value){return Object.hasOwn(effortNames,value)?effortNames[value]:value||''}
function ordinaryEfforts(model){return model?.efforts.filter(e=>Object.hasOwn(effortNames,e)&&e!=='persistent')||[]}
function effortOnModelChange(model,currentEffort){
  const steps=ordinaryEfforts(model);
  const preferred=currentEffort==='persistent'?Object.keys(effortNames).findLast(e=>model.efforts.includes(e)):currentEffort;
  return steps.includes(preferred)?preferred:steps.includes(model.defaultEffort)?model.defaultEffort:steps[0]||null
}
function composerModel(c){
  if(c.selectedForNext&&c.model)return {model:c.model,effort:c.effort};
  const inherited=c.threadConfig||c.effective;
  if(inherited)return inherited;
  if(c.model)return {model:c.model,effort:c.effort};
  return db.projectModelDefaults?.[c.cwd||'']?.defaults||{}
}
function turnModelOptions(c){
  const config=composerModel(c);
  const serviceTier=c.speedChoice?.model===config.model?c.speedChoice?.id||null:null;
  // A resumed thread inherits the host configuration until the user overrides it.
  const override=c.selectedForNext||serviceTier||(!c.threadConfig&&!c.effective&&c.model);
  return {model:override?config.model||null:null,effort:override?config.effort||null:null,serviceTier}
}
function projectCatalog(cwd){
  if(projectCatalogs.has(cwd))return projectCatalogs.get(cwd);
  const cached=db.modelCatalog?.cwd===cwd?db.modelCatalog:undefined;
  const stored=readStoredObject(chatStorage.getItem(catalogPrefix+cwd));
  const hasStored=stored?.cwd===cwd&&Array.isArray(stored.models)&&stored.models.length>0;
  const catalog=hasStored&&(!cached||(stored.updated||0)>=(cached.updated||0))?stored:cached;
  if(!catalog)return;
  projectCatalogs.set(cwd,catalog);
  if(catalog.defaults&&!(db.projectModelDefaults?.[cwd]?.updated>=catalog.updated)){
    (db.projectModelDefaults||={})[cwd]={defaults:catalog.defaults,updated:catalog.updated}
  }
  return catalog
}
function persistProjectCatalog(catalog,scope=deviceScope){
  try{
    const storage=browserStorage('localStorage'),name=(scope?'receiver:'+scope+':':'')+catalogPrefix+catalog.cwd;
    const value=JSON.stringify(catalog),budget=128*1024;
    if(value.length>budget)return;
    const prior=Object.keys(storage).filter(k=>k!==name&&k.replace(/^receiver:[a-f0-9]{64}:/,'').startsWith(catalogPrefix))
      .map(key=>{const raw=storage.getItem(key);return {key,size:raw?.length||0,updated:readStoredObject(raw)?.updated||0}});
    prior.sort((a,b)=>b.updated-a.updated);
    let used=value.length,kept=0;
    for(const entry of prior){
      if(kept>=7||used+entry.size>budget)storage.removeItem(entry.key);
      else{kept++;used+=entry.size}
    }
    storage.setItem(name,value)
  }catch{/* In-memory catalogs remain usable when browser storage is full. */}
}
function catalogNeedsRefresh(cwd){
  const catalog=projectCatalog(cwd);
  const cutoff=Date.now()-300000;
  return !catalog?.models?.length||!(catalog.updated>cutoff)||
    !(db.projectModelDefaults?.[cwd]?.updated>cutoff)
}
function resumeModelCatalog(event){
  const c=current();
  if(!c||document.hidden||!$('receiver-setup').hidden)return;
  const cwd=c.cwd||'';
  if(event.type==='online')catalogRetryAfter.delete(cwd);
  if(Date.now()<(catalogRetryAfter.get(cwd)||0))return;
  const retry=document.querySelector('dialog.model-menu[open] [data-retry-catalog]');
  if(retry){
    if(catalogNeedsRefresh(cwd))retry.click();
    else if(menuAnchor?.matches('.side-model-picker'))void modelPicker(false,false,visibleSideChat.chat,menuAnchor);
    else void modelPicker(false,$('dialog').classList.contains('model-command-menu'))
  }else if(!catalogRequests.has(cwd)&&catalogNeedsRefresh(cwd))modelLabel(c)
}
window.addEventListener('online',resumeModelCatalog);
document.addEventListener('visibilitychange',resumeModelCatalog);
function fetchModelCatalog(cwd=''){
  if(catalogRequests.has(cwd))return catalogRequests.get(cwd);
  const request=(async()=>{
    const signal=AbortSignal.timeout(45000);
    const res=await deviceFetch('/api/models'+(cwd?'?cwd='+encodeURIComponent(cwd):''),{method:'POST',signal}),fresh=await res.json();
    if(!res.ok||!fresh.models?.length)throw Error(fresh.error||'主机没有返回模型');
    const catalog={cwd,canSetServiceTier:fresh.canSetServiceTier,defaults:fresh.defaults,models:fresh.models,recentConfigurations:fresh.recentConfigurations||[],updated:Date.now()};
    projectCatalogs.set(cwd,catalog);persistProjectCatalog(catalog);
    const defaults=fresh.defaults;
    if(defaults?.model){
      for(const c of db.chats.flatMap(owner=>[owner,...(owner.sideChats||(owner.sideChat?[owner.sideChat]:[]))])){
        if((c.cwd||'')!==cwd||!c.selectedForNext||!followsProjectDefault(c))continue;
        c.model=defaults.model;c.effort=defaults.effort||null;
        c.modelName=fresh.models.find(m=>m.id===c.model)?.name||c.model;
        c.pickerChoice={mode:'default',model:c.model,effort:c.effort}
      }
    }
    (db.projectModelDefaults||={})[cwd]={defaults:fresh.defaults,updated:Date.now()};save();
    catalogRetryAfter.delete(cwd);modelLabel(current());
    if(visibleSideChat?.form.isConnected)visibleSideChat.sync();
    return catalog
  })().catch(error=>{
    catalogRetryAfter.set(cwd,Date.now()+30000);
    if(error.name==='TimeoutError')throw Error('等待主机模型目录超时');
    throw error
  })
    .finally(()=>{catalogRequests.delete(cwd)});
  catalogRequests.set(cwd,request);return request
}
function tierIcon(id){return id==='ultrafast'?'speed-ultrafast':id==='priority'?'speed-fast':'speed'}
function displayedSpeed(c,model){
  if(!model)return;
  const selected=c.speedChoice&&c.speedChoice.model===model.id?c.speedChoice.id:null;
  const project=db.projectModelDefaults?.[c.cwd||'']?.defaults?.serviceTier;
  const id=selected??(c.thread?c.threadServiceTier:null)??project??model.defaultServiceTier;
  return model?.serviceTiers?.find(tier=>tier.id===id)
}
function modelLabel(c,trigger=$('model-picker')){
  if(trigger===$('model-picker'))renderContextUsage(c.usage);
  if(isAntigravity(c)){
    renderedModelLabels.delete(trigger);const name=c.agyModelName||c.agyModel||'Antigravity 默认';
    trigger.querySelector('.model-trigger-content > span').replaceChildren(element('span','model-trigger-name',name));
    trigger.title=name;trigger.setAttribute('aria-description',name);return
  }
  const {model,effort}=composerModel(c);
  const cwd=c.cwd||'';
  const entry=projectCatalog(cwd)?.models?.find(entry=>entry.id===model);
  if(catalogNeedsRefresh(cwd)&&!catalogRequests.has(cwd)&&Date.now()>=(catalogRetryAfter.get(cwd)||0))
    void fetchModelCatalog(cwd).catch(()=>{});
  const name=entry?.name||(c.model===model&&c.modelName)||model;
  const display=name?.replace(/^gpt-6\.2-(astra|sol)$/i,(_,family)=>'GPT-6.2 '+(family.toLowerCase()==='sol'?'Sol':'Astra'))||'主机默认';
  const strength=effortName(effort),label=trigger.querySelector('.model-trigger-content > span');
  const speed=displayedSpeed(c,entry);
  const signature=JSON.stringify([display,strength,speed?.id,speed?.name]);
  if(signature===renderedModelLabels.get(trigger))return;
  renderedModelLabels.set(trigger,signature);
  label.replaceChildren(element('span','model-trigger-name',display));
  if(strength)label.append(element('span','model-strength',' '+strength));
  if(speed&&speed.id!=='default'){
    const indicator=icon(tierIcon(speed.id));indicator.classList.add('model-speed-icon');label.prepend(indicator)
  }
  const description=[label.textContent,speed?.name].filter(Boolean).join(' · ');
  trigger.title=description;
  trigger.setAttribute('aria-description',description);
  trigger.disabled=false
}
function positionCommandMenu(panel){
  const rect=$('composer').getBoundingClientRect(),view=window.visualViewport;
  const left=view?.offsetLeft||0,top=view?.offsetTop||0,width=view?.width||innerWidth,height=view?.height||innerHeight;
  const aboveGap=8,belowGap=4,viewportMargin=12,minimumHeight=160;
  const visibleTop=top+viewportMargin,visibleBottom=top+height-viewportMargin;
  const aboveEdge=Math.min(rect.top-aboveGap,visibleBottom);
  const belowEdge=Math.max(rect.bottom+belowGap,visibleTop);
  const above=Math.max(0,aboveEdge-Math.max(46+viewportMargin,visibleTop));
  const below=Math.max(0,visibleBottom-belowEdge);
  const down=below>=minimumHeight||below>=above;
  const size=Math.min(rect.width,width-16);
  panel.style.setProperty('--command-x',Math.max(left+8,Math.min(rect.left,left+width-size-8))+'px');
  panel.style.setProperty('--command-width',size+'px');
  panel.style.setProperty('--command-top',down?belowEdge+'px':'auto');
  panel.style.setProperty('--command-bottom',down?'auto':innerHeight-aboveEdge+'px');
  panel.style.setProperty('--command-room',(down?below:above)+'px');
}
function modelViewportConstrained(view){
  return !!view&&(view.scale>1.01||view.height<innerHeight-1||view.width<document.documentElement.clientWidth-1||view.offsetTop>1||view.offsetLeft>1)
}
function positionModelMenu(){
  const dialog=$('dialog');
  if(!dialog.open||!dialog.classList.contains('model-menu'))return;
  if(dialog.classList.contains('model-command-menu')){
    positionCommandMenu(dialog);
    return
  }
  const anchor=(menuAnchor||$('model-picker')).getBoundingClientRect();
  const view=window.visualViewport,zoomed=modelViewportConstrained(view);
  dialog.classList.toggle('model-zoomed',zoomed);
  if(zoomed){
    const left=view.offsetLeft+8,right=view.offsetLeft+view.width-8;
    const top=view.offsetTop+8,bottom=view.offsetTop+view.height-8;
    const edge=Math.max(top,Math.min(anchor.top-6,bottom));
    const below=Math.min(bottom,Math.max(top,anchor.bottom+6));
    const down=edge-top<120&&bottom-below>edge-top;
    dialog.style.setProperty('--zoom-width',Math.max(0,right-left)+'px');
    const menuRight=Math.min(right,Math.max(left+dialog.offsetWidth,anchor.right));
    dialog.style.setProperty('--zoom-right',innerWidth-menuRight+'px');
    dialog.style.setProperty('--zoom-top',down?below+'px':'auto');
    dialog.style.setProperty('--zoom-bottom',down?'auto':innerHeight-edge+'px');
    dialog.style.setProperty('--zoom-room',(down?bottom-below:edge-top)+'px');
    return
  }
  dialog.style.setProperty('--picker-right',Math.max(8,innerWidth-anchor.right)+'px');
  dialog.style.setProperty('--picker-bottom',Math.max(8,innerHeight-anchor.top+6)+'px')
}
function positionSpeedMenu(menu){
  const trigger=menu.parentElement.querySelector('.speed-trigger');
  const view=window.visualViewport;
  const left=(view?.offsetLeft||0)+8,top=(view?.offsetTop||0)+8;
  const width=Math.max(0,(view?.width??innerWidth)-16);
  const height=Math.max(0,(view?.height??innerHeight)-16);
  menu.style.maxWidth=width+'px';menu.style.maxHeight=height+'px';
  const anchor=trigger.getBoundingClientRect(),box=menu.getBoundingClientRect();
  const parent=$('dialog').getBoundingClientRect();
  const rightRoom=left+width-parent.right,leftRoom=parent.left-left;
  const side=rightRoom>=box.width+4||rightRoom>=leftRoom?parent.right+4:parent.left-box.width-4;
  menu.style.left=Math.max(left,Math.min(side,left+width-box.width))+'px';
  const inset=parseFloat(getComputedStyle(menu).paddingTop)||0;
  menu.style.top=Math.max(top,Math.min(anchor.top-inset,top+height-box.height))+'px'
}
const modelAnchorSupported=CSS.supports('position-area','top span-left');
function repositionModelMenus(){
  if(mention?.command)positionCommandMenu(mentionBox);
  if(!$('dialog').open||!$('dialog').classList.contains('model-menu'))return;
  if(!modelAnchorSupported||modelViewportConstrained(window.visualViewport)||$('dialog').matches('.model-command-menu,.model-zoomed'))positionModelMenu();
  const speed=$('dialog').querySelector('.speed-flyout');
  if(WorkbenchComponents.speedMenuOpen(speed))positionSpeedMenu(speed)
}
let modelTransitionFrame=0;
function followLayoutTransition(){
  if(modelTransitionFrame||(!mention?.command&&!$('dialog').open))return;
  modelTransitionFrame=requestAnimationFrame(()=>{
    modelTransitionFrame=0;repositionModelMenus();
    if(typeof CSSTransition!=='undefined'&&document.getAnimations?.().some(animation=>animation instanceof CSSTransition&&animation.playState==='running'))
      followLayoutTransition()
  })
}
document.addEventListener('transitionrun',followLayoutTransition);
document.addEventListener('transitionend',repositionModelMenus);
function resizeModelMenus(){
  repositionModelMenus();
  const row=document.activeElement;
  if(!row?.matches('dialog.model-menu [role="menuitemradio"]'))return;
  requestAnimationFrame(()=>{
    if(row!==document.activeElement||!row.isConnected)return;
    const menu=row.closest('dialog').getBoundingClientRect(),box=row.getBoundingClientRect();
    if(box.top<menu.top||box.bottom>menu.bottom)row.scrollIntoView({block:'nearest',inline:'nearest'})
  })
}
window.addEventListener('resize',resizeModelMenus);
window.visualViewport?.addEventListener('resize',resizeModelMenus);
window.visualViewport?.addEventListener('scroll',repositionModelMenus);
document.addEventListener('scroll',repositionModelMenus,true);
new ResizeObserver(repositionModelMenus).observe($('composer'));
async function modelPicker(force=false,openList=false,c=current(),trigger=$('model-picker')){
  if(isAntigravity(c))return agyOptions(c,false,trigger);
  const dialog=$('dialog');
  const retrying=force&&dialog.open&&dialog.classList.contains('model-menu');
  const body=retrying?$('dialog-body'):modal('模型与推理强度',trigger);
  const panel=element('div','results'),status=element('p','quiet',('正在读取 '+receiverName+' 的模型目录…'));
  status.setAttribute('role','status');
  if(retrying)body.replaceChildren();
  delete trigger.dataset.view;
  dialog.classList.add('model-menu');dialog.classList.toggle('model-command-menu',openList);trigger.setAttribute('aria-expanded','true');
  positionModelMenu();
  body.append(status,panel);
  try{
    const projectKey=c.cwd||'';
    let data=projectCatalog(projectKey);
    let stale=false;
    let projectDefaults=db.projectModelDefaults?.[projectKey];
    let background;
    if(force||catalogNeedsRefresh(projectKey)){
      if(data?.models?.length&&!force){
        stale=true;background=fetchModelCatalog(projectKey)
      }else{
        data=await fetchModelCatalog(projectKey);projectDefaults=db.projectModelDefaults?.[projectKey]
      }
    }
    if(!body.contains(panel))return;
    function explicitlySelected(modelId){
      if(!modelId)return false;
      if(c.pickerChoice?.model===modelId)return c.pickerChoice.mode==='model';
      return !!projectDefaults?.defaults?.model&&modelId!==projectDefaults.defaults.model
    }
    const recentKey=key+'.recentModels';
    function activeConfiguration(){
      const {model,effort}=composerModel(c);
      return {model,effort:effort||null,tier:c.speedChoice?.model===model?c.speedChoice.id:null}
    }
    function recentConfigurations(){
      try{const rows=JSON.parse(chatStorage.getItem(recentKey)||'[]');return Array.isArray(rows)?rows.filter(row=>typeof row?.model==='string'):[]}catch{return []}
    }
    const {sameConfiguration,recentModelChoices}=WorkbenchComponents;
    function rememberConfiguration(){
      const active=activeConfiguration();
      const recent=recentConfigurations().filter(item=>!sameConfiguration(item,active));
      try{chatStorage.setItem(recentKey,JSON.stringify([active,...recent].slice(0,3)))}catch{}
    }
    function finishChoice(model){
      if(openList){closeDialog();promptBox.focus();return}
      simple(model);panel.querySelector('.model-view-toggle')?.focus()
    }
    function resetToDefault(){
      const defaults=projectDefaults?.defaults;
      if(!defaults?.model||stale){toast('请刷新项目配置后再恢复默认模型');return}
      delete c.speedChoice;
      c.pickerChoice={mode:'default',model:defaults.model,effort:defaults.effort||null};c.selectionDuringTurn=c.pending;c.selectedForNext=true;c.model=defaults.model;c.effort=defaults.effort||null;
      c.modelName=data.models.find(m=>m.id===defaults.model)?.name||defaults.model;
      rememberConfiguration();save();modelLabel(c,trigger);finishChoice(data.models.find(m=>m.id===defaults.model))
    }
    function startingHeight(switching){
      if(!switching||matchMedia('(prefers-reduced-motion: reduce)').matches)return 0;
      const height=dialog.getBoundingClientRect().height;
      for(const animation of dialog.getAnimations?.()||[])if(animation.id==='model-view-size')animation.cancel();
      return height
    }
    function resizeView(from){
      if(!from)return;
      const to=dialog.getBoundingClientRect().height;
      if(Math.abs(from-to)<1)return;
      dialog.animate([{height:from+'px'},{height:to+'px'}],{
        id:'model-view-size',duration:320,easing:'cubic-bezier(.19,1,.22,1)'
      })
    }
    function animateViewEntry(node,distance,delay){
      if(!node||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
      const timing={delay,fill:'backwards'};
      node.animate([{opacity:0},{opacity:1}],{...timing,duration:200,easing:'cubic-bezier(.23,1,.32,1)'});
      node.animate([{translate:'0 '+distance+'px'},{translate:'0 0'}],{...timing,duration:320,easing:'cubic-bezier(.19,1,.22,1)'})
    }
    function simple(model){
      const fromList=panel.getAttribute('role')==='menu'&&!openList;
      const height=startingHeight(fromList);
      if(fromList)for(const animation of panel.getAnimations?.()||[])animation.cancel();
      panel.removeAttribute('role');panel.removeAttribute('aria-label');panel.onkeydown=null;WorkbenchComponents.clearModelOptions(panel);panel.replaceChildren();status.textContent='';
      const toggle=btn('选择模型','chevron-down',list,'modal-row model-view-toggle');
      const name=element('span','model-view-name',model?.name||composerModel(c).model||'默认');
      const effort=element('span','model-view-effort');
      toggle.dataset.explicit=String(explicitlySelected(model?.id));
      trigger.dataset.view='simple';
      trigger.querySelector('.model-open-label').textContent=toggle.dataset.explicit==='true'?'选择推理强度':'选择模型';
      toggle.prepend(effort,name);
      const header=element('div','model-view-header');header.append(toggle);panel.append(header);
      if(fromList)animateViewEntry(header,-10,56);
      if(model?.serviceTiers?.length){
        WorkbenchComponents.renderSpeedMenu(header,{
          unavailable:data.canSetServiceTier===false||(nativePermissionMode===true&&data.canSetServiceTier!==true),
          tiers:model.serviceTiers,choice:c.speedChoice?.model===model.id?c.speedChoice.id:undefined,
          effective:displayedSpeed(c,model),iconFor:tierIcon,position:positionSpeedMenu,
          select(id){
            if(id){
              c.speedChoice={model:model.id,id};
              c.effort=composerModel(c).effort||model.defaultEffort;c.model=model.id;c.modelName=model.name;
              c.selectedForNext=true;c.selectionDuringTurn=c.pending
            }else delete c.speedChoice;
            rememberConfiguration();save();modelLabel(c,trigger);simple(model);panel.querySelector('.speed-trigger').focus()
          }
        });
      }
      if(explicitlySelected(model?.id)&&projectDefaults?.defaults?.model){
        const reset=btn('重置为默认','reset-model',resetToDefault,'icon model-reset');
        reset.dataset.projectDefault='';reset.disabled=stale;header.append(reset)
      }
      const steps=ordinaryEfforts(model);
      if(!steps.length){resizeView(height);return}
      const currentEffort=composerModel(c).effort||model.defaultEffort;
      const control=WorkbenchComponents.renderEffortControl(panel,{
        steps,initial:currentEffort,label:effortName,
        preview(value){const name=effortName(value);effort.textContent=name;toggle.title='选择模型 · '+model.name+' · '+name},
        commit(value){
          c.selectionDuringTurn=c.pending;c.selectedForNext=true;c.model=model.id;
          c.modelName=model.name;c.effort=value;rememberConfiguration();save();modelLabel(c,trigger)
        },
        confirm(){closeDialog();trigger.focus()}
      });
      if(fromList)animateViewEntry(control,-10,40);
      resizeView(height)
    }
    function list(){
      trigger.dataset.view='list';
      const fromSlider=!!panel.querySelector('.model-view-header')&&!openList;
      const height=startingHeight(fromSlider);
      WorkbenchComponents.clearModelOptions(panel);panel.replaceChildren();status.textContent='选择模型';
      const config=composerModel(c),selected=config.model,defaults=projectDefaults?.defaults;
      const matchesDefault=!!defaults?.model&&selected===defaults.model&&!explicitlySelected(selected);
      panel.setAttribute('role','menu');panel.setAttribute('aria-label','选择模型');
      const options=[];
      const keepModel=()=>finishChoice(data.models.find(model=>model.id===selected));
      if(!openList){
        const restore=!matchesDefault||config.effort!==defaults?.effort||c.speedChoice;
        options.push({key:'default',name:'默认',projectDefault:true,checked:matchesDefault,disabled:stale||!defaults?.model,
          description:defaults?.model?'项目默认 · '+(data.models.find(m=>m.id===defaults.model)?.name||defaults.model):'',
          select:restore?resetToDefault:keepModel})
      }
      function choose(model,effort,tier){
        if(tier)c.speedChoice={model:model.id,id:tier};else delete c.speedChoice;
        c.effort=effort;c.pickerChoice={mode:'model',model:model.id};
        c.selectionDuringTurn=c.pending;c.selectedForNext=true;c.model=model.id;c.modelName=model.name;
        rememberConfiguration();save();modelLabel(c,trigger);finishChoice(model)
      }
      if(openList){
        const active=activeConfiguration();
        const history=[...recentConfigurations(),...(data.recentConfigurations||[])];
        const choices=recentModelChoices(data.models,history,active,data.canSetServiceTier===false||(nativePermissionMode===true&&data.canSetServiceTier!==true));
        for(const [index,{model,configuration:cfg}] of choices.entries()){
          const tierName=cfg.tier==='default'?'标准':model.serviceTiers?.find(t=>t.id===cfg.tier)?.name;
          const description=effortName(cfg.effort);
          const checked=sameConfiguration(cfg,active);
          options.push({key:'recent:'+index,name:model.name,shortcut:index+1,tier:tierName,description,checked,
            select:checked?keepModel:()=>choose(model,cfg.effort,cfg.tier)})
        }
      }
      for(const model of data.models){
        const checked=!matchesDefault&&model.id===selected;
        options.push({key:'model:'+model.id,modelId:model.id,name:model.name,description:model.description,
          retirementAt:model.retirementAt,checked,select:checked?keepModel:()=>{
            const active=activeConfiguration();
            choose(model,effortOnModelChange(model,active.effort),active.model===model.id?active.tier:null)
          }})
      }
      WorkbenchComponents.renderModelOptions(panel,options,openList);
      const visibleOptions=()=>Array.from(panel.querySelectorAll('button:enabled:not([hidden])'));
      const enabled=visibleOptions();
      let search;
      if(openList){
        search=WorkbenchComponents.renderModelSearch(status,panel,e=>{
          if(isCompositionKey(e))return;
          const rows=visibleOptions();
          if(!search.value&&!e.repeat&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&/^[1-3]$/.test(e.key)){
            const shortcut=rows[Number(e.key)-1];
            if(shortcut){e.preventDefault();shortcut.click();return}
          }
          if(e.key==='ArrowDown'||e.key==='ArrowUp'||e.key==='Enter'){
            e.preventDefault();const row=e.key==='ArrowUp'?rows.at(-1):rows[0];
            if(e.key==='Enter')row?.click();else row?.focus()
          }
        });
        search.focus()
      }else {
        (enabled.find(item=>item.getAttribute('aria-checked')==='true')||enabled[0])?.focus();
        if(fromSlider)animateViewEntry(panel,10,40);
        resizeView(height)
      }
      panel.onkeydown=e=>{
        const enabled=visibleOptions();
        const i=enabled.indexOf(document.activeElement);
        if(i<0)return;
        if(search&&((i===0&&(e.key==='ArrowUp'||(e.key==='Tab'&&e.shiftKey)))||(i===enabled.length-1&&e.key==='Tab'&&!e.shiftKey))){
          e.preventDefault();search.focus();return
        }
        const forward=(i+1)%enabled.length,backward=(i+enabled.length-1)%enabled.length;
        const next={ArrowDown:forward,ArrowUp:backward,Tab:e.shiftKey?backward:forward,Home:0,End:enabled.length-1}[e.key];
        if(next!==undefined){
          e.preventDefault();e.stopPropagation();
          for(const motion of dialog.getAnimations?.()||[])if(motion.id==='model-view-size')motion.finish();
          for(const motion of panel.getAnimations?.()||[])motion.finish();
          enabled[next].focus();
          enabled[next].scrollIntoView({block:'nearest',inline:'nearest'})
        }
      }

    }
    function showCurrent(){
      const selected=composerModel(c).model;
      simple(selected?data.models.find(m=>m.id===selected):data.models.find(m=>m.isDefault));
      if(dialog.open){
        const initial=panel.querySelector('.effort-slider:enabled')||panel.querySelector('.model-view-toggle');
        initial?.focus({preventScroll:true})
      }
    }
    if(openList)list();else showCurrent();
    if(background){
      const note=element('p','quiet','正在更新主机模型目录…');note.setAttribute('role','status');panel.after(note);
      let interacted=false;
      const track=()=>{interacted=true};
      for(const type of ['pointerdown','keydown','focusin','input'])body.addEventListener(type,track,true);
      async function refresh(request,manual=false){
        try{
          const fresh=await request;
          if(!dialog.open||!body.contains(panel))return;
          const defaults=db.projectModelDefaults?.[projectKey];
          const editing=panel.contains(document.activeElement)||status.contains(document.activeElement);
          if(!interacted||(manual&&!editing)){
            const query=status.querySelector('.model-command-search')?.value;
            const listing=trigger.dataset.view==='list';
            data=fresh;projectDefaults=defaults;stale=false;
            if(listing||openList){
              list();
              if(query){
                const field=status.querySelector('.model-command-search');
                field.value=query;field.dispatchEvent(new Event('input'))
              }
            }else showCurrent();
            note.remove()
          }else{
            const changed=JSON.stringify([data.models,data.recentConfigurations,projectDefaults?.defaults])!==JSON.stringify([fresh.models,fresh.recentConfigurations,defaults?.defaults]);
            if(changed)note.textContent='主机目录已更新，重新打开可查看。';
            else{stale=false;note.remove();const reset=panel.querySelector('[data-project-default]');if(reset)reset.disabled=!defaults?.defaults?.model}
          }
        }catch{
          if(!dialog.open||!body.contains(panel))return;
          note.textContent='主机目录暂时无法更新，显示上次读取的模型。';
          const retry=element('button','mode','重试更新');retry.type='button';retry.dataset.retryCatalog='';
          retry.onclick=event=>{
            if(retry.disabled)return;
            interacted=true;retry.disabled=true;retry.textContent='正在更新…';
            void refresh(fetchModelCatalog(projectKey),event.isTrusted)
          };
          note.append(retry)
        }
      }
      try{await refresh(background)}
      finally{for(const type of ['pointerdown','keydown','focusin','input'])body.removeEventListener(type,track,true)}
    }
  }catch(e){
    if(!dialog.open||!body.contains(panel))return;
    status.textContent='无法加载模型：'+e.message;
    const retry=row('重试加载模型','server',()=>modelPicker(true,openList,c,trigger));
    retry.dataset.retryCatalog='';
    panel.append(retry);retry.focus({preventScroll:true})
  }
}

function chatPermissionMode(c){
  return c.sandbox||'danger-full-access'
}
function supportsNativePermission(c){
  const mode=chatPermissionMode(c);
  return ['remote-workspace','auto-review'].includes(mode)||mode==='danger-full-access'&&c.approvalPolicy!=='untrusted'
}
function chatPermissionLabel(c){
  const mode=chatPermissionMode(c);
  return isAntigravity(c)?(c.agyModeName||c.agyMode||'自动模式'):
    nativePermissionMode&&!supportsNativePermission(c)?'选择任务权限':
    mode==='host-default'?'沿用主机权限':WorkbenchComponents.permissionLabel(mode)
}
function updatePermissionLabel(c){
  const next=chatPermissionLabel(c);
  const running=!!(c.pending||c.activeTurn),label=$('sandbox-label');
  const visible=running?'下轮 · '+next:next;
  const mode=chatPermissionMode(c);
  label.classList.toggle('full-access',!isAntigravity(c)&&mode==='danger-full-access');
  const triggerIcon=label.parentElement.querySelector('use');
  triggerIcon?.setAttribute('href','/icons.svg#'+(isAntigravity(c)?'shield':WorkbenchComponents.permissionIcon(mode)));
  if(label.textContent!==visible)label.textContent=visible;
  const hint='下一轮权限 · '+next;
  if(label.parentElement.title!==hint)label.parentElement.title=hint;
  const report=$('active-turn-policy');
  if(!report)return;
  const turn=c.pending?c.turn:c.activeTurn;
  const policy=turn&&c.permissions?.turn===turn?c.permissions.requested:null;
  const sandbox=policy?.sandboxPolicy?.type;
  const currentMode=({workspaceWrite:'工作区写入',readOnly:'只读',dangerFullAccess:'完全访问'})[sandbox]||sandbox;
  const text=!running?'':currentMode?'当前轮次已启动 · '+currentMode+' / '+policy.approvalPolicy:'当前轮次权限尚未回报';
  if(report.textContent!==text)report.textContent=text;
  if(report.hidden!==!running)report.hidden=!running
}
async function permissionView(beforeSend=false,c=current(),trigger=$('sandbox-label').parentElement){
  if(isAntigravity(c))return agyOptions(c,true,trigger);
  const body=modal('任务权限',trigger);
  if(menuAnchor){
    $('dialog').classList.add('composer-menu');positionComposerPopup()
  }
  const activeReport=element('p','quiet');activeReport.id='active-turn-policy';activeReport.setAttribute('role','status');
  body.append(activeReport,element('div','preference-label','应如何批准 Codex 操作？'));
  if(current()===c)updatePermissionLabel(c);else activeReport.hidden=true;
  const loading=element('p','quiet','正在读取主机权限…');body.append(loading);
  const openingFocus=document.activeElement;
  function focusPermission(){
    enableMenuNavigation(body);
    if(document.activeElement===openingFocus){
      const choice=body.querySelector('[aria-pressed=true]:not(:disabled)')||body.querySelector('button:not(:disabled)');
      choice?.focus({preventScroll:true})
    }
  }
  let native;
  try{native=await nativePermissions()}catch(error){
    if(body.contains(loading))loading.textContent=error.message;
    return
  }
  let autoReview=false;
  try{
    const response=await deviceFetch('/api/capabilities');
    autoReview=response.ok&&(await response.json()).autoReview===true;
  }catch{}
  if(!body.contains(loading)||!$('dialog').open||!composerChatVisible(c))return;
  loading.remove();
  const selected=chatPermissionMode(c);
  if(selected==='host-default')body.append(element('p','quiet','已沿用主机会话权限'));
  const ask=c.approvalPolicy==='untrusted';
  WorkbenchComponents.renderPermissionChoices(body,{native,selected,ask,beforeSend,autoReview,
    async select(mode){
      if(!native&&mode==='danger-full-access'){
        try{
          const response=await deviceFetch('/api/capabilities');
          if(!response.ok||!(await response.json()).fullAccess)throw Error('当前接收端版本不支持完全访问');
        }catch(e){if(body.contains(activeReport)&&$('dialog').open)toast(e.message);return}
        if(!composerChatVisible(c)||!$('dialog').open||!body.contains(activeReport))return;
      }
      function apply(){
        if(!composerChatVisible(c))return;
        if(native||['ask-for-approval','auto-review','danger-full-access'].includes(mode))c.approvalPolicy='never';
        c.sandbox=mode;save();closeDialog();syncChatComposer(c);
      }
      if(mode==='danger-full-access'&&(selected!==mode||ask)){
        const confirm=modal('要开启完整访问权限吗？');
        confirm.append(element('p','quiet','Codex 将能够在主机上执行命令、访问网络，以及读取、修改或删除工作区以外的文件。'),
          row('取消','x',()=>permissionView(beforeSend,c,trigger)),row('确认','permission-full',apply));
        confirm.querySelector('button')?.focus();
      }else apply();
    }
  });
  if(native){focusPermission();return}
  if(['read-only','workspace-write','danger-full-access'].includes(selected))body.append(row('命令与文件审批','shield',async()=>{
    try{
      const r=await deviceFetch('/api/capabilities');
      if(!r.ok||!(await r.json()).commandApproval)throw Error('当前接收端版本不支持命令审批');
      if(!composerChatVisible(c)||!$('dialog').open||!body.contains(activeReport))return;
      c.approvalPolicy=ask?'never':'untrusted';save();void permissionView(false,c,trigger)
    }catch(e){toast(e.message)}
  },ask?'询问':'关闭'));
  if(c.permissions?.requested){
    const policy=c.permissions.requested;
    if(policy.sandboxPolicy?.type&&(!(c.pending||c.activeTurn)||c.permissions.turn!==(c.pending?c.turn:c.activeTurn)))
      body.append(element('p','quiet','最近已启动轮次 · '+policy.sandboxPolicy.type+' / '+policy.approvalPolicy));
    if(c.permissions.threadSandbox&&typeof c.permissions.threadApproval==='string')
      body.append(element('p','quiet','主机报告的会话设置 · '+c.permissions.threadSandbox+' / '+c.permissions.threadApproval))
  }
  focusPermission()
}
const usageButton=$('usage-button'),usageTooltip=$('context-usage-detail');
let contextUsagePinned=false;
function renderContextUsage(usage){
  usageButton.hidden=db.showContextWindowUsage!==true||!Number.isFinite(usage?.total)||usage.total<0||
    !Number.isFinite(usage.contextWindow)||usage.contextWindow<=0;
  if(usageButton.hidden){hideContextUsage();return}
  const used=Math.min(usage.total,usage.contextWindow),percent=used/usage.contextWindow*100,rounded=Math.round(percent);
  const arc=$('context-usage-arc');
  arc.setAttribute('stroke-dashoffset',String(100-percent));arc.setAttribute('opacity',percent===0?'0':'1');
  usageButton.setAttribute('aria-label','上下文用量：'+rounded+'%');
  $('context-usage-percent').textContent=rounded+'% 已用'+(rounded<50?'（剩余 '+(100-rounded)+'%）':'');
  $('context-usage-percent').classList.toggle('muted',rounded>=50);
  const thousands=value=>Math.round(value/1000).toLocaleString('zh-CN');
  $('context-usage-tokens').textContent='已用 '+thousands(used)+'k 标记，共 '+thousands(usage.contextWindow)+'k';
  if(!usageTooltip.hidden)positionContextUsage()
}
function positionContextUsage(){
  if(usageTooltip.hidden)return;
  const anchor=usageButton.getBoundingClientRect();
  const left=anchor.left+(anchor.width-usageTooltip.offsetWidth)/2;
  usageTooltip.style.left=Math.max(4,Math.min(left,innerWidth-usageTooltip.offsetWidth-4))+'px';
  usageTooltip.style.top=Math.max(4,anchor.top-usageTooltip.offsetHeight-4)+'px'
}
function showContextUsage(){
  if(usageButton.hidden)return;
  usageTooltip.hidden=false;usageButton.setAttribute('aria-describedby',usageTooltip.id);positionContextUsage()
}
function hideContextUsage(){
  contextUsagePinned=false;usageTooltip.hidden=true;usageButton.removeAttribute('aria-describedby')
}
function usageView(){
  if(contextUsagePinned){hideContextUsage();return}
  contextUsagePinned=true;showContextUsage()
}
usageButton.addEventListener('pointerenter',event=>{if(event.pointerType==='mouse')showContextUsage()});
usageButton.addEventListener('pointerleave',event=>{if(event.pointerType==='mouse'&&!contextUsagePinned)hideContextUsage()});
usageButton.addEventListener('focus',showContextUsage);
usageButton.addEventListener('blur',hideContextUsage);
document.addEventListener('pointerdown',event=>{
  if(!usageTooltip.hidden&&!usageButton.contains(event.target))hideContextUsage()
},true);
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!usageTooltip.hidden){hideContextUsage();event.preventDefault();event.stopImmediatePropagation()}
},true);
window.addEventListener('resize',positionContextUsage);
window.visualViewport?.addEventListener('resize',positionContextUsage);
new ResizeObserver(positionContextUsage).observe($('composer'));

function renameChat(c){
  const body=modal('重命名聊天'),field=element('input','field'),status=element('p','quiet');
  $('dialog').classList.add('rename-dialog');
  const cancel=element('button','','取消'),actions=element('div','rename-actions');
  cancel.type='button';cancel.onclick=closeDialog;
  field.value=c.title;field.maxLength=120;field.placeholder='添加标题…';field.setAttribute('aria-label','聊天标题');
  const submit=element('button','','保存');submit.type='button';
  submit.onclick=async()=>{
    const name=field.value.trim();if(!name||submit.disabled)return;
    submit.disabled=true;field.disabled=true;cancel.disabled=true;
    try{
      if(c.thread){
        status.textContent=('正在同步到 '+receiverName+'…');
        const res=await deviceFetch('/api/thread-name',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({thread:c.thread,name})});
        const record=await res.json();if(!res.ok)throw Error(record.error||'重命名失败');c.title=record.name;
        syncSideTitles([{thread:c.thread,threadName:record.name}]);
        for(const list of [db.chats,db.hostIndex,db.pinnedThreads]){const copy=list?.find(item=>item.thread===c.thread);if(copy)copy.title=record.name}
      }else if(c.parent||c.pending){throw Error('请从“主机会话”打开此任务后重命名。')}
      else{c.title=name}
      save();renderSidebarHistory();if(body.contains(field))closeDialog();if(current()===c)messages(false)
    }catch(e){status.textContent=e.message;submit.disabled=false;field.disabled=false;cancel.disabled=false}
  };
  field.onkeydown=e=>{if(e.key==='Enter'&&!isCompositionKey(e))submit.click()};
  status.setAttribute('role','status');actions.append(cancel,submit);
  body.append(element('p','quiet','保持简短且易于识别'),field,status,actions);
  field.oninput=()=>{submit.disabled=!field.value.trim()};field.oninput();field.focus();field.select()
}

const loadedVersion=document.querySelector('meta[name="client-version"]')?.content;
let checkingClientVersion=false;
async function checkClientVersion(){
  if(!loadedVersion||document.visibilityState!=='visible'||checkingClientVersion||!$('client-update').hidden)return;
  checkingClientVersion=true;
  try{
    const res=await deviceFetch('/api/client-version',{cache:'no-store'});
    if(!res.ok)return;
    const {version}=await res.json();
    if(/^[a-f0-9]{16}$/.test(version)&&version!==loadedVersion)$('client-update').hidden=false
  }catch{/* Check again when the local receiver is available. */}
  finally{checkingClientVersion=false}
}
$('client-update').querySelector('button').onclick=()=>location.reload();
document.addEventListener('visibilitychange',checkClientVersion);
window.addEventListener('pageshow',e=>{if(e.persisted)void checkClientVersion()});
setInterval(checkClientVersion,60000);

{
  const symbol=document.querySelector('.home-symbol'),motion=symbol.querySelector('.home-motion');
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  let spin=null,rotation=0;
  symbol.addEventListener('pointerenter',event=>{
    if(event.pointerType==='touch'||reduced.matches||symbol.dataset.motion)return;
    const name=Math.random()<.5?'hello':'loader',frames=name==='hello'?373:721,start=performance.now();
    symbol.dataset.motion=name;
    function draw(now){
      const frame=Math.max(0,Math.floor((now-start)*.03));
      if(frame*2>=frames||reduced.matches||!symbol.getClientRects().length){delete symbol.dataset.motion;return}
      motion.style.maskPosition=(-56*(frame%16))+'px '+(-56*Math.floor(frame/16))+'px';
      requestAnimationFrame(draw)
    }
    draw(start)
  });
  symbol.addEventListener('pointerup',event=>{
    if(event.button!==0||reduced.matches)return;
    const from=getComputedStyle(symbol).transform;
    spin?.cancel();rotation-=360;
    spin=symbol.animate([{transform:from==='none'?'rotate(0deg)':from},
      {transform:'rotate('+rotation+'deg) scale(1.18)',offset:.65},
      {transform:'rotate('+rotation+'deg)'}],{duration:550,easing:'ease-out'});
    rotation%=360
  })
}

const sessionPreparations=new WeakMap();
let agyAvailable,agyDirectoryRequest,agyDirectoryChecked=0;
const agyProjectRequests=new Map(),agyProjectChecked=new Map();
async function startWorkbench(){
await initializeChatStorage();
const previousHarness=chatStorage.getItem('assistant');
if(previousHarness==='antigravity'&&!isAntigravity(current())){
  let selected;try{selected=JSON.parse(chatStorage.getItem('antigravity:selected'))}catch{}
  const target=db.chats.find(c=>isAntigravity(c)&&c.id===selected)||db.chats.find(isAntigravity);
  if(target)db.active=target.id
}
if(devicePath)chatStorage.removeItem('assistant');
theme();$('layout').classList.toggle('collapsed',!!db.collapsed);
if(location.hash==='#new-window'){
  browserHistory.replaceState(null,'',location.pathname+location.search);
  const chat=newChat();db.chats.push(chat);select(chat);$('prompt').focus()
}else {
  void openCachedChat(db.chats.find(chat=>chat.id===deviceHistoryEntry(browserHistory.state)?.id)||current()||db.chats[0],true)
}
restoreDestination(deviceHistoryEntry(browserHistory.state)?.destination);
for(const chat of db.chats){
  if(chat.pending)void poll(chat);
  else if(chat.agyQueueWaitingForHost)watchAgyQueue(chat);
  for(const side of attachedSideChats(chat))if(side.pending)void poll(side)
}
void refreshSidebar();
if(devicePath){
  setInterval(()=>{if(!document.hidden)void refreshActivity()},30000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refreshActivity()})
}
watchDispatches();document.addEventListener('visibilitychange',watchDispatches);
setInterval(()=>{if(!document.hidden&&dispatches.size)dispatchTimes()},1000);
mobile.addEventListener('change',renderWorkspaceSwitcher);
syncDirectoryEvents();
setInterval(checkDirectoryHead,30000);
document.addEventListener('visibilitychange',checkDirectoryHead);
document.addEventListener('visibilitychange',refreshAgyDirectory);
window.addEventListener('focus',checkDirectoryHead);
setTimeout(checkForegroundTurn,12000);
}
void startWorkbench();


async function agyRequest(action,body={}){
  const response=await deviceFetch('/api/antigravity/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(action==='history'?120000:45000)});
  const data=await response.json();
  if(!response.ok)throw Object.assign(Error(data.error||'无法连接 Antigravity'),{status:response.status});
  return data
}
// History replay can omit live plan updates, structured results, exit codes and stop markers.
function mergeAgyHistory(local,history){
  function turns(rows){
    const groups=[];
    for(const row of rows){
      if(!groups.length||row.role==='user')groups.push([]);
      groups.at(-1).push(row)
    }
    return groups
  }
  const cached=turns(local),remote=turns(history);
  return remote.flatMap((rows,i)=>{
    const old=cached[i+cached.length-remote.length];
    if(!old||old[0].role!=='user'||rows[0].role!=='user'||(old[0].agyPrompt??old[0].text)!==rows[0].text)return rows;
    const answer=group=>group.filter(r=>r.role==='assistant').map(r=>r.text).join('');
    const records=group=>group.flatMap(r=>r.items||[]);
    const known=records(old);
    if(!known.length&&!old.some(r=>r.role==='steps'||r.interrupted||r.status==='interrupted'))return rows;
    if(answer(old)!==answer(rows)||!records(rows).every(item=>known.some(k=>k.type==='agyThought'&&item.type==='agyThought'?k.output===item.output:k.id===item.id)))return rows;
    return [rows[0],...old.slice(1)]
  })
}
async function* agyUpdates(c,id){
  while(c.pending===id){
    try{
      const outbox=c.agyOutbox;
      let job;
      if(outbox){
        if(outbox.attempted){
          try{job=await agyRequest('status',{id})}catch(error){if(error.status!==404)throw error}
        }
        if(!job){
          if(c.pending!==id)return;
          const {fromQueue,attempted,draft,files,...payload}=outbox;
          outbox.attempted=true;save();
          await saveTail;if(c.pending!==id)return;
          await agyRequest('submit',payload)
        }
      }
      job??=await agyRequest('status',{id});
      if(c.pending!==id)return;
      if(outbox?.fromQueue&&['paused','cancelled'].includes(job.status)){
        // A paused receiver job keeps its original ID for idempotent submissions.
        const nextId=crypto.randomUUID();
        const message=c.messages.find(m=>m.submissionId===id);
        if(message)message.submissionId=nextId;
        c.agyOutbox={...outbox,id:nextId,fromQueue:false,attempted:false};c.pending=nextId;
        save();void poll(c);return
      }
      if(outbox){delete c.agyOutbox;save()}
      if(job.session&&c.agySession!==job.session){c.agySession=job.session;save()}
      const a=job.approval;
      const status=a?'waiting':({stopped:'interrupted',disconnected:'error',paused:'error',cancelled:'error'})[job.status]||job.status;
      if(status==='preparing'||status==='running'||status==='waiting')registerAgyQueue(c,id);
      yield {status,turn:job.session?id:null,answer:job.text,error:job.error,usage:job.usage,
        reconnecting:job.reconnecting,changedFiles:job.changedFiles,turnDurationMs:job.turnDurationMs,
        phase:a?'等待审批':job.activity||(status==='preparing'?'正在连接 Antigravity…':'等待 Antigravity 响应…'),
        activityRows:job.rows?.map(row=>({...row,turn:id})),
        progress:{message:job.text,started:true},inputRequests:a?{[a.token]:[{id:'decision',question:a.title,
          commandReview:{command:a.detail,cwd:c.cwd},options:[{label:'允许一次'},{label:'拒绝'}]}]}:{}};
      if(['done','interrupted','error'].includes(status))return
    }catch(error){
      if(error.status>=400&&error.status<500&&error.status!==429){
        if(c.agyOutbox?.id===id){
          const {draft,prompt,files,images}=c.agyOutbox;
          c.draft=[draft??prompt,c.draft].filter(Boolean).join('\n');
          c.files=[...(files??images.map((url,i)=>({name:'图片 '+(i+1),url}))),...c.files];
          c.messages=c.messages.filter(m=>m.submissionId!==id);delete c.agyOutbox
        }
        yield {status:'error',error:error.message};return
      }
      yield {syncOnly:'offline'}
    }
    await new Promise(resolve=>setTimeout(resolve,650))
  }
}
async function discoverAgyChats(cwd){
  if(!devicePath||!cwd||agyAvailable===false)return;
  const key=projectDirectoryKey(cwd);
  if(agyProjectRequests.has(key))return agyProjectRequests.get(key);
  if(Date.now()-(agyProjectChecked.get(key)||0)<30000)return;
  const request=agyRequest('sessions',{cwd}).then(({items})=>{
    let changed=false,startedCurrentDraft=false;
    const sessions=new Map(db.chats.filter(c=>c.agySession).map(c=>[c.agySession,c]));
    for(const item of items){
      if(!item.conversationId)continue;
      const updated=item.updatedAt||item.createdAt||0,title=item.title||'未命名会话';
      const existing=sessions.get(item.conversationId);
      if(existing){
        if(existing.agySessionPrecreated){
          delete existing.agySessionPrecreated;changed=true;
          if(existing===current())startedCurrentDraft=true
        }
        if(existing.agyCatalogTitle&&title!==existing.agyCatalogTitle){
          if(existing.title===existing.agyCatalogTitle)existing.title=title;
          existing.agyCatalogTitle=title;changed=true
        }
        if(!existing.pending&&updated>existing.updated){existing.updated=updated;changed=true}
        continue
      }
      const chat={...newChat(),harness:'antigravity',cwd,agySession:item.conversationId,title,agyCatalogTitle:title,updated};
      sessions.set(item.conversationId,chat);db.chats.push(chat);changed=true
    }
    if(changed){
      save();renderSidebarHistory();
      if($('plugin-page').hidden){
        if(startedCurrentDraft){messages(false);void refreshAgyHistory(current())}
        else renderChatTitle(current())
      }
    }
    agyProjectChecked.set(key,Date.now())
  }).catch(()=>{}).finally(()=>agyProjectRequests.delete(key));
  agyProjectRequests.set(key,request);return request
}
function agyHostProjectRoots(){
  const folded=new Set(db.foldedProjects||[]);
  return (db.hostProjects||[]).flatMap(project=>project.roots.filter(cwd=>!folded.has(project.id||cwd)))
}
async function refreshAgyDirectory(){
  if(!devicePath||document.hidden)return;
  if(agyDirectoryRequest)return agyDirectoryRequest;
  if(Date.now()-agyDirectoryChecked<30000)return;
  agyDirectoryRequest=(async()=>{
    const capability=await agyRequest('availability');
    agyAvailable=capability.available===true;
    composer();renderSidebarHistory();visibleSideChat?.sync();
    if(!agyAvailable){agyDirectoryChecked=Date.now();return}
    const workspaces=await agyRequest('workspaces');
    const paths=workspaces.map(w=>w.path).filter(Boolean);
    agyDirectoryChecked=Date.now();
    db.agyWorkspacePaths=paths;save();renderSidebarHistory();
    if(paths.length)void Promise.resolve(activityRequest).then(()=>refreshActivity());
    const roots=new Map();
    for(const cwd of [current()?.cwd,...paths,...agyHostProjectRoots()]){
      if(cwd&&!roots.has(projectDirectoryKey(cwd)))roots.set(projectDirectoryKey(cwd),cwd)
    }
    for(const cwd of roots.values())void discoverAgyChats(cwd)
  })().catch(()=>{}).finally(()=>{agyDirectoryRequest=null});
  return agyDirectoryRequest
}
async function agyOptions(c,mode,trigger){
  if(!c.cwd){await chooseComposerProject(c);return}
  if(c.pending){toast('任务结束后可更改模型和模式');return}
  const body=modal(mode?'任务权限':'选择模型',trigger),status=element('p','quiet','正在读取 Antigravity 设置…');
  $('dialog').classList.add(mode?'composer-menu':'model-menu');
  if(mode)positionComposerPopup();else positionModelMenu();body.append(status);
  const cwd=c.cwd;
  try{
    if(!c.agySession){
      let prep=sessionPreparations.get(c);
      if(!prep){
        prep=agyRequest('session',{cwd}).then(r=>{
          if(sessionPreparations.get(c)!==prep)return;
          if(!hasStartedSession(c))c.agySessionPrecreated=true;
          c.agySession=r.sessionId;save()
        }).finally(()=>{if(sessionPreparations.get(c)===prep)sessionPreparations.delete(c)});
        sessionPreparations.set(c,prep)
      }
      await prep
    }
    if(!status.isConnected||!$('dialog').open||!composerChatVisible(c)||!isAntigravity(c)||c.cwd!==cwd)return;
    const session=c.agySession,data=await agyRequest('options',{session});
    if(!status.isConnected||!$('dialog').open||!composerChatVisible(c)||c.agySession!==session)return;
    const options=mode?data.modes.availableModes:data.models.groups.flatMap(g=>g.models);
    const defaultMode=mode&&options.some(item=>item.id==='auto')?'auto':data.modes?.currentModeId;
    const selected=mode?(c.agyMode||defaultMode):(c.agyModel||data.models.current?.model);
    if(!mode||options.length)status.remove();else status.textContent='主机未提供可选权限模式';
    function apply(item){
      if(mode){c.agyMode=item.id;c.agyModeName=item.name}else{c.agyModel=item.id;c.agyModelName=item.name}
      save();closeDialog();syncChatComposer(c)
    }
    if(mode){
      for(const item of options){
        const choice=row(item.name||item.id,selected===item.id?'check':'shield',()=>apply(item));
        choice.setAttribute('aria-pressed',String(selected===item.id));body.append(choice)
      }
    }else{
      const panel=element('div','results');panel.setAttribute('role','menu');panel.setAttribute('aria-label','选择模型');body.append(panel);
      WorkbenchComponents.renderModelOptions(panel,options.map(item=>({key:item.id,modelId:item.id,name:item.name||item.id,checked:selected===item.id,select:()=>apply(item)})),false);
      positionModelMenu()
    }
  }catch(error){status.textContent=error.message}
}
