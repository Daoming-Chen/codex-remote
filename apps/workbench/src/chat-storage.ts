const databaseName = 'codex-remote-workbench-v1';
const stores = ['sessions', 'bodies', 'local'] as const;
type StoreName = typeof stores[number];
type Chat = Record<string, any>;
type Row = {scope: string; id: string; value: Chat};
type Index = Row & {
  lastAccessedAt: number; sizeBytes: number; archived: boolean; pinned: boolean; hasLocalUnsent: boolean;
};
type Limits = {maxBytes?: number; maxSessions?: number; failCacheWrites?: boolean; readDelayMs?: number};

function request<T>(operation: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}
function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

const localFields = ['files','pending','outbox','agyQueue','agyOutbox','agyPromoteNextId','agyQueueWaitingForHost',
  'steerRequest','forkRequest','forkRequests','goalRequest','receiptUnknown','inputRequests','preview','items','turn','stopping','phase'];
const indexFields = ['id','title','harness','thread','agySession','agySessionPrecreated','cwd','projectId','updated',
  'archived','shared','unreadReply','readState','sectionId','activeTurn','externalWait'];
const fields = (chat: Chat, names: string[]) => Object.fromEntries(names.filter(key => Object.hasOwn(chat,key)).map(key => [key,chat[key]]));
const childChats = (chat: Chat): Chat[] => chat.sideChats || (chat.sideChat ? [chat.sideChat] : []);
const hasHost = (chat: Chat) => !!(chat.thread || chat.agySession && !chat.agySessionPrecreated);
const encoder = new TextEncoder(),decoder = new TextDecoder();

export function hasUnsentChat(chat: Chat): boolean {
  return !hasHost(chat) || !!(chat.draft || chat.files?.length || chat.pending || chat.outbox || chat.agyQueue?.length ||
    chat.agyOutbox || chat.steerRequest || chat.forkRequest || Object.keys(chat.forkRequests||{}).length || chat.goalRequest || chat.receiptUnknown)
    || childChats(chat).some(hasUnsentChat);
}

function compactMessage(row: Chat, chat: Chat, trimImages: boolean) {
  const confirmed = !chat.receiptUnknown&&(!chat.pending || (row.submissionId !== chat.pending && (!chat.turn || row.turn !== chat.turn)));
  let result = row;
  if (trimImages && confirmed && row.role === 'user' && (row.turn || row.submissionId || row.hostImageCache)) {
    const images: string[] = [], paths: unknown[] = [];
    for (const [index, image] of (row.images || []).entries()) {
      if (typeof image === 'string' && /^data:image\//i.test(image)) continue;
      images.push(image);
      paths.push(row.imagePaths?.[index] ?? null);
    }
    if (images.length !== (row.images?.length ?? 0)) result = {...row, images, imagePaths: paths,
      cachedImagesOmitted: (row.cachedImagesOmitted || 0) + row.images.length - images.length};
  }
  if (!row.items?.some((item: Chat) => item.changes?.some((change: Chat) => typeof change.diff === 'string'))) return result;
  return {...result, items: row.items.map((item: Chat) => {
    if (!item.changes?.length) return item;
    let budget = 128 * 1024;
    return {...item, changes: item.changes.map((change: Chat) => {
      if (typeof change.diff !== 'string') return change;
      const limit = Math.min(budget,64 * 1024);
      const bytes = encoder.encode(change.diff);
      budget -= Math.min(bytes.length,limit);
      if(bytes.length<=limit)return change;
      let end=limit;
      while(end>0&&(bytes[end]&0xc0)===0x80)end--;
      return {...change,diff:decoder.decode(bytes.subarray(0,end)),diffTruncated:true};
    })};
  })};
}

export function splitChat(chat: Chat, trimImages = false, migration = false) {
  const index = fields(chat,indexFields);
  const cache = {...chat};
  for (const field of [...localFields,'draft','sideChat','sideChats']) delete cache[field];
  const images : string[] = (chat.messages||[]).flatMap((row:Chat)=>row.role==='user'?row.images||[]:[]);
  const trim = trimImages&&hasHost(chat)&&images.reduce((size,image)=>size+(typeof image==='string'&&image.startsWith('data:image/')?image.length:0),0)>512*1024;
  cache.messages = migration ? chat.messages || [] : (chat.messages || []).map((row: Chat) => compactMessage(row,chat,trim));
  const protectedChat = hasUnsentChat(chat);
  const local = protectedChat ? {...index,...fields(chat,localFields)} : null;
  if (local) {
    if (migration && chat.draft) local.migrationDraft = chat.draft;
    if (!hasHost(chat)) Object.assign(local,cache,{messages:chat.messages||[]});
    else if (chat.pending || chat.receiptUnknown)
      local.localMessages = (chat.messages || []).filter((row: Chat) => chat.pending&&row.submissionId===chat.pending ||
        (chat.turn && row.turn===chat.turn) || (row.role==='user' && !row.turn &&
          (chat.pending&&!row.submissionId||row.submissionId&&(row.submissionId===chat.parent||chat.receiptUnknown))));
  }
  const children = childChats(chat).map(side => splitChat(side,trimImages,migration));
  if (children.length) {
    index.sideChats = children.map(side => side.index);
    cache.sideChats = children.map(side => side.cache);
    if (local) local.sideChats = hasHost(chat) ? children.map(side => side.local || side.index) : childChats(chat);
  }
  return {index, cache, local, protectedChat,cacheEligible:hasHost(chat)};
}

export function joinChat(index: Chat, cache?: Chat, local?: Chat): Chat {
  const {sideChats: childrenIndex, ...directory} = index;
  const {sideChats: cached, ...body} = cache || {};
  const {sideChats: exclusive, localMessages, ...latest} = local || {};
  const chat: Chat = {...body,...directory,...latest};
  chat.messages ||= [];
  if (localMessages?.length) {
    const key = (row: Chat) => row.submissionId || (row.id && row.turn ? row.turn+':'+row.id : JSON.stringify(row));
    const localKeys = new Set(localMessages.map(key));
    chat.messages = chat.messages.filter((row: Chat) => !localKeys.has(key(row))).concat(localMessages);
  }
  if (childrenIndex?.length || cached?.length || exclusive?.length) {
    const summaries = new Map<string,Chat>((childrenIndex || []).map((side: Chat) => [side.id,side]));
    const bodies = new Map<string,Chat>((cached || []).map((side: Chat) => [side.id,side]));
    const owned = new Map<string,Chat>((exclusive || []).map((side: Chat) => [side.id,side]));
    chat.sideChats = [...new Set([...summaries.keys(),...bodies.keys(),...owned.keys()])]
      .map(id=>joinChat(summaries.get(id)||{},bodies.get(id),owned.get(id)));
  }
  return chat;
}

export function openChatStore(options: Limits = {}) {
  const db = (async () => {
    const opening = indexedDB.open(databaseName,1);
    opening.onupgradeneeded = () => {
      for (const name of stores) opening.result.createObjectStore(name,{keyPath:['scope','id']}).createIndex('scope','scope');
    };
    const connection = await new Promise<IDBDatabase>((resolve,reject)=>{
      opening.onsuccess=()=>resolve(opening.result);
      opening.onerror=()=>reject(opening.error);
      opening.onblocked=()=>reject(new Error('IndexedDB open is blocked'));
    });
    connection.onversionchange = () => connection.close();
    return connection;
  })();
  // Callers may use the in-memory fallback before their first IndexedDB operation.
  void db.catch(() => {});
  async function read(scope: string,id: string) {
    if(options.readDelayMs)await new Promise(resolve=>setTimeout(resolve,options.readDelayMs));
    const tx = (await db).transaction(stores);
    const key = [scope,id];
    const [index,body,local] = await Promise.all(stores.map(name => request(tx.objectStore(name).get(key))));
    return index ? {index:index as Index, body:body?.value as Chat|undefined, local:local?.value as Chat|undefined} : null;
  }
  async function list(scope: string): Promise<Index[]> {
    const tx = (await db).transaction('sessions');
    return request(tx.objectStore('sessions').index('scope').getAll(scope));
  }
  async function write(scope: string,id: string,parts: ReturnType<typeof splitChat>,lastAccessedAt: number,pinned: boolean,writeCache = true) {
    const connection = await db;
    const key = [scope,id], tx = connection.transaction(['sessions','local'],'readwrite');
    const saved = committed(tx);
    const store = tx.objectStore('sessions');
    const prior = store.get(key);
    prior.onsuccess = () => store.put({scope,id,value:parts.index,lastAccessedAt:Math.max(lastAccessedAt,prior.result?.lastAccessedAt||0),
      sizeBytes:prior.result?.sizeBytes||0,archived:!!parts.index.archived,pinned,hasLocalUnsent:parts.protectedChat});
    const local = tx.objectStore('local');
    if (parts.local) local.put({scope,id,value:parts.local});else local.delete(key);
    await saved;
    if (!writeCache || !parts.cacheEligible) return true;
    if (options.failCacheWrites) return false;
    try {
      const sizeBytes = new Blob([JSON.stringify(parts.cache)]).size;
      const bodyTx = connection.transaction(['sessions','bodies'],'readwrite'),done = committed(bodyTx);
      const hasBody = parts.cache.messages.length || parts.cache.sideChats?.length || parts.cache.workView;
      if (hasBody) bodyTx.objectStore('bodies').put({scope,id,value:parts.cache});
      else bodyTx.objectStore('bodies').delete(key);
      const index = bodyTx.objectStore('sessions'), current = index.get(key);
      current.onsuccess = () => {if(current.result)index.put({...current.result,sizeBytes:hasBody?sizeBytes:0})};
      await done;return true;
    } catch { return false }
  }
  async function evict(active: Map<string,Set<string>>) {
    const tx = (await db).transaction(['sessions','bodies'],'readwrite'),done = committed(tx);
    const index = tx.objectStore('sessions'),body = tx.objectStore('bodies'),all = index.getAll();
    all.onsuccess = () => {
      const cached = (all.result as Index[]).filter(row=>row.sizeBytes>0);
      let bytes=cached.reduce((sum,row)=>sum+row.sizeBytes,0),count=cached.length;
      cached.sort((a,b)=>Number(b.archived)-Number(a.archived)||a.lastAccessedAt-b.lastAccessedAt);
      for(const row of cached){
        if(bytes<=(options.maxBytes??150*1024*1024)&&count<=(options.maxSessions??120))break;
        if(row.hasLocalUnsent||active.get(row.scope)?.has(row.id))continue;
        body.delete([row.scope,row.id]);
        index.put({...row,sizeBytes:0});
        bytes-=row.sizeBytes;count--;
      }
    };
    await done;
  }
  return {read,list,write,evict};
}
