/* Shapes of the gateway ops API (services/gateway/ops.ts). Summaries that the services own are read defensively (see derive.ts). */

export type ComponentKind = 'service' | 'worker' | 'simulator';

export interface ProbeRow {
  name: string;
  ok: boolean;
  readiness?: 'ready' | 'not-ready' | 'unknown';
  /** A combined process can serve requests and consume its worker queues at the same address. */
  hostedBy?: string;
  /** probe round trip in ms */
  ms: number;
  role?: string;
  instance?: string;
  /** `paused` when chaos has stopped the process (HTTP 503) */
  status?: string;
  error?: string;
  kind: ComponentKind;
}
export interface ServicesResp {
  services: ProbeRow[];
}

export interface ConsumerRow {
  service: string;
  instance: string;
  queue: string;
  bindings: Record<string, number[]>;
  /** last announcement (ms since epoch); replicas announce every 10 s and are forgotten after 45 s */
  at: number;
}
export interface ConsumersResp {
  consumers: ConsumerRow[];
}

export interface QueueRow {
  name: string;
  kind: 'main' | 'retry' | 'dead-letter';
  ready: number;
  unacked: number;
  consumers: number;
  publishRate: number;
  deliverRate: number;
}
export interface QueuesResp {
  queues: QueueRow[];
  totals: { backlog: number; retrying: number; deadLettered: number };
}

export interface ClockResp {
  examId: string;
  offsetMs: number;
  now: string;
}

/** recent history of the backlog and of messages sent and handled per minute, oldest first (broker samples) */
export interface ThroughputResp {
  stepSeconds: number;
  samples: Array<{ t: number; waiting: number; sentPerMin: number; handledPerMin: number }>;
}

export interface InvCheck {
  id: string;
  name: string;
  ok: boolean;
  detail?: unknown;
}
export interface InvService {
  service: string;
  status: 'ok' | 'unreachable' | 'no-endpoint';
  checks: InvCheck[];
  error?: string;
}
export interface InvResp {
  examId: string;
  ok: boolean;
  checked: number;
  failed: Array<InvCheck & { service: string }>;
  unreachable: string[];
  services: InvService[];
}

export interface EventConsumer {
  service: string;
  queue: string;
  instance: string;
  versions: number[];
}
export interface EventVersionRow {
  type: string;
  producer: string;
  current: number;
  versions: number[];
  dualPublish: number[];
  consumers: EventConsumer[];
}
export interface EventVersionsResp {
  events: EventVersionRow[];
}

export interface DlqMessage {
  body: unknown;
  headers: Record<string, unknown>;
}

/** one row of the merged trace timeline (libs/ledger routes) */
export interface TraceRow {
  at: string;
  kind: 'event' | 'http' | 'job';
  service: string;
  name: string;
  id: string;
  parentId?: string | null;
  outcome?: 'ok' | 'error' | 'retry' | 'dead' | 'duplicate';
  durationMs?: number;
  attempt?: number;
}
export interface TraceEvent {
  seq: number;
  id: string;
  type: string;
  version: number;
  wireVersion: number;
  examId: string;
  occurredAt: string;
  producer: string;
  traceId: string;
  causationId: string | null;
  key: string | null;
  payload: unknown;
}
export interface TraceResp {
  traceId: string;
  services: string[];
  timeline: TraceRow[];
  events: TraceEvent[];
}

export interface JourneyEntry {
  at: string;
  kind: string;
  title: string;
  detail?: unknown;
  traceId?: string | null;
}
export interface JourneyResp {
  rollNo: string;
  candidate?: { candidateId: string; name: string };
  card?: unknown;
  result?: { state: string; revision: number | null };
  answers?: { whereIsMyAdmitCard?: string; whyDidMyMarksChange?: string };
  count: number;
  entries: JourneyEntry[];
}

export interface ChaosSnapshot {
  service?: string;
  instance?: string;
  role?: string;
  relayLeader?: boolean;
  paused?: boolean;
  crashAfter?: number | null;
  crashWhere?: 'before-handler' | 'after-handler';
  handled?: number;
  dying?: boolean;
}
