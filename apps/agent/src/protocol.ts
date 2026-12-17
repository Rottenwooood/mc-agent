// Resident <-> bridge/plugin wire protocol (newline-delimited JSON over a Unix socket).

export function socketPath(): string {
  return process.env.MCAGENT_SOCK ?? '/tmp/opencode/mc-agent.sock';
}

export interface ListReq {
  id: number;
  op: 'list';
}

export interface CallReq {
  id: number;
  op: 'call';
  name: string;
  args?: Record<string, unknown>;
}

export interface CancelReq {
  id: number;
  op: 'cancel';
  targetId: number;
}

export interface AckInterruptReq {
  id: number;
  op: 'ack_interrupt';
  captureFrame?: boolean;
}

export interface L4BriefReq {
  id: number;
  op: 'l4_brief';
  includeSession?: boolean;
}

export interface SessionResetReq {
  id: number;
  op: 'session_reset';
  sessionId?: string;
}

export type Req = ListReq | CallReq | CancelReq | AckInterruptReq | L4BriefReq | SessionResetReq;

export interface ToolSummary {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ListRes {
  id: number;
  ok: true;
  tools: ToolSummary[];
}

export interface CallRes {
  id: number;
  ok: true;
  result: unknown;
}

export interface ErrRes {
  id: number;
  ok: false;
  error: string;
}

export interface AckInterruptRes {
  id: number;
  ok: true;
  tick: number;
  reflexActive: boolean;
  framePath?: string;
}

export interface L4BriefRes {
  id: number;
  ok: true;
  brief: import('./runtime.js').L4Brief;
}

export interface SessionResetRes {
  id: number;
  ok: true;
  flowsCleared: number;
  guardsCleared: number;
}

export type Res = ListRes | CallRes | AckInterruptRes | L4BriefRes | SessionResetRes | ErrRes;

/** Server-initiated (resident → bridge): the tool list changed; re-list and notify the client. */
export interface ToolsChangedMsg {
  op: 'tools_changed';
}

export interface RuntimeEventMsg {
  op: 'event';
  event: import('./runtime.js').RuntimeEvent;
}

export type ResidentMsg = Res | ToolsChangedMsg | RuntimeEventMsg | { op: 'progress'; id: number };
