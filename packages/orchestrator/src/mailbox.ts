export class SessionMailbox<T> {
  private tails=new Map<string,Promise<unknown>>();
  private ledger=new Map<string,{fingerprint:string,result:Promise<T>}>();
  deliver(key:string,options:{operationId?:string|null,fingerprint:string,onBusy:'interrupt'|'steer'|'queue'},host:{
    busy():boolean;interrupt():Promise<unknown>;steer():Promise<T>;queue():Promise<T>;send():Promise<T>
  }):Promise<T>{
    const id=options.operationId&&JSON.stringify([key,options.operationId]);
    const previous=id&&this.ledger.get(id);
    if(previous){
      if(previous.fingerprint!==options.fingerprint)throw Object.assign(Error('Operation ID conflict'),{code:'OPERATION_ID_CONFLICT',httpStatus:409});
      return previous.result;
    }
    const result=(this.tails.get(key)||Promise.resolve()).catch(()=>{}).then(async()=>{
      if(host.busy()){
        if(options.onBusy==='queue')return host.queue();
        if(options.onBusy==='steer')return host.steer();
        await host.interrupt();
      }
      return host.send();
    });
    this.tails.set(key,result);
    if(id)this.ledger.set(id,{fingerprint:options.fingerprint,result});
    result.catch(()=>{if(id)this.ledger.delete(id)}).finally(()=>{if(this.tails.get(key)===result)this.tails.delete(key)});
    return result;
  }
}
