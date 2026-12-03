export type AgentKind = 'codex' | 'antigravity';
export interface SessionRef {
  agent: AgentKind;
  sessionId: string;
  cwd: string;
  projectId?: string | null;
  title?: string;
}
export type DispatchStatus = 'awaiting_confirm' | 'queued' | 'running' | 'waiting_approval'
  | 'returning' | 'done' | 'stopped' | 'failed' | 'rejected';
export type CodexDispatchPermission = 'danger-full-access' | 'auto-review' | 'host-default' | 'ask';
export const codexEfforts = ['none','minimal','low','medium','high','xhigh','max','ultra'] as const;
export const codexServiceTiers = ['default','priority','ultrafast'] as const;
export interface CodexWorkerSettings {
  model?: string;
  effort?: typeof codexEfforts[number];
  serviceTier?: typeof codexServiceTiers[number];
}
export function validCodexWorkerSettings(value: unknown): value is CodexWorkerSettings {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const {model,effort,serviceTier}=value as CodexWorkerSettings;
  return Object.keys(value).every(key=>['model','effort','serviceTier'].includes(key))&&
    (model===undefined||typeof model==='string'&&!!model.trim()&&model.length<=128)&&
    (effort===undefined||codexEfforts.includes(effort))&&
    (serviceTier===undefined||codexServiceTiers.includes(serviceTier));
}
export interface DispatchPolicy {
  maxThreads?: number;
  maxDepth?: number;
  defaultUseGoal?: boolean;
  defaultOnBusy?: 'interrupt'|'steer'|'queue';
  mode: 'auto' | 'confirm';
  maxHops: number;
  singleWriterLock: boolean;
  codexPermission: CodexDispatchPermission;
}
export interface DispatchRequest {
  codexSettings?: CodexWorkerSettings;
  workerId?: string;
  resumeDispatchId?: string;
  writePaths?: string[];
  useGoal?: boolean;
  tokenBudget?: number|null;
  onBusy?: 'interrupt'|'steer'|'queue';
  operationId?: string|null;
  depth?: number;
  blockedByDispatchId?: string|null;
  goalStatus?: 'active'|'paused'|'blocked'|'usage_limited'|'budget_limited'|'complete'|'failed'|'cancelled'|null;
  liveActivity?: string|null;
  changedFiles?: string[];
  from: SessionRef;
  to: Omit<SessionRef, 'sessionId'> & {sessionId?: string | null};
  objective: string;
  prompt: string;
  autoReturn?: boolean;
  parentDispatchId?: string | null;
}
export interface DispatchRecord extends Omit<DispatchRequest, 'autoReturn'|'resumeDispatchId'> {
  id: string;
  coordinator?: 'host';
  chainId: string;
  hop: number;
  autoReturn: boolean;
  status: DispatchStatus;
  permission?: CodexDispatchPermission;
  targetJobId?: string;
  notifyOrigin?: boolean;
  question?: string;
  followup?: string;
  delivery?: {id:string;kind:string;text:string;sent?:boolean;error?:string;retryAt?:number};
  returnJobId?: string;
  returnStarted?: boolean;
  summary?: string;
  cancelRequested?: boolean;
  dispatchNotice?: string;
  approval?: {agent: AgentKind; jobId: string; token: string; title: string; detail: string; canAnswer: boolean} | null;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}
export function isAgent(value: unknown): value is AgentKind {
  return value === 'codex' || value === 'antigravity';
}
export function validSessionId(agent: AgentKind, value: unknown): value is string {
  return typeof value === 'string' && (agent === 'codex'
    ? /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
    : /^[A-Za-z0-9_-]{1,256}$/).test(value);
}
export function validPolicy(value: DispatchPolicy): boolean {
  return [ [value.maxThreads,8],[value.maxDepth,4] ].every(([n,max])=>n===undefined||Number.isInteger(n)&&n>=1&&n<=max!)
    && (value.defaultUseGoal===undefined||typeof value.defaultUseGoal==='boolean')
    && (value.defaultOnBusy===undefined||['interrupt','steer','queue'].includes(value.defaultOnBusy))
    && ['confirm','auto'].includes(value.mode) && Number.isSafeInteger(value.maxHops)
    && value.maxHops >= 1 && value.maxHops <= 32 && typeof value.singleWriterLock === 'boolean'
    && ['danger-full-access','auto-review','host-default','ask'].includes(value.codexPermission);
}


export interface RuntimeTool {
  type: string;
  title?: string;
  command?: string;
  status?: string;
  exitCode?: number;
  locations?: string[];
  changes?: {path: string}[];
}
export interface RuntimeTurn {
  cwd?: string;
  selection?: {projectId?: string | null};
  progress?: {items?: RuntimeTool[]};
  rows?: {items?: RuntimeTool[]}[];
  id: string;
  status: string;
  session?: string | null;
  thread?: string | null;
  turn?: string | null;
  changedFiles?: string[];
  answer?: string;
  text?: string;
  error?: string;
  approval?: Pick<NonNullable<DispatchRecord['approval']>, 'token' | 'title' | 'detail'>
    & {canAnswer?: boolean} | null;
}
export interface AgentRuntimeAdapter {
  sessions(target: Pick<SessionRef,'cwd'>): Promise<SessionRef[]>;
  startTurn(input: Omit<SessionRef,'sessionId'> & {sessionId?: string | null; id: string; prompt: string;
    mode?: string; model?: string; effort?: string; serviceTier?: string; sandbox?: string; approvalPolicy?: string;
    queue: boolean; allowProjectRegistration?: true}): Promise<unknown>;
  setGoal?(session:string,objective:string,budget?:number|null):Promise<unknown>;
  steerTurn?(id:string,prompt:string):Promise<unknown>;
  getTurnStatus(id: string): Promise<RuntimeTurn>;
  cancelTurn(id: string, job: RuntimeTurn): Promise<unknown>;
  answerApproval(id: string, token: string, decision: 'allow-once' | 'reject-once'): Promise<unknown>;
}
