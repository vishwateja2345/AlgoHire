import { z } from 'zod';

/**
 * Event registry: the single source of truth for every message that crosses a service boundary.
 *
 * - `schemas[v]` validates the payload at wire version v.
 * - `upcasts[v]` turns a v payload into a v+1 payload (consumers read old messages / replay history).
 * - `downcasts[v]` turns a v payload into a v-1 payload (producers dual-publish during a migration).
 * Routing keys are `<type>.v<version>`; a consumer binds exactly the versions it understands.
 */
export interface EventDefinition<S extends z.ZodType = z.ZodType> {
  type: string;
  producer: string;
  description: string;
  current: number;
  /** Current-version schema. */
  schema: S;
  /** Schemas of every historic version (includes the current one). */
  schemas: Record<number, z.ZodType>;
  upcasts: Record<number, (payload: any) => any>;
  downcasts: Record<number, (payload: any) => any>;
  /** Business identifiers (candidate ids...) this event is about; indexes the history per subject. */
  subjects?: (payload: any) => string[];
  /** True when the payload is `{ items: [...] }` shaped for bulk pipelines. */
  bulk: boolean;
}

export interface DefineEventOptions<S extends z.ZodType> {
  type: string;
  producer: string;
  description: string;
  schema: S;
  /** Older versions: { 1: schemaV1 } together with `upcast` / `downcast` converters. */
  history?: Record<number, z.ZodType>;
  current?: number;
  upcast?: Record<number, (payload: any) => any>;
  downcast?: Record<number, (payload: any) => any>;
  subjects?: (payload: any) => string[];
  bulk?: boolean;
}

export function defineEvent<S extends z.ZodType>(o: DefineEventOptions<S>): EventDefinition<S> {
  const current = o.current ?? 1;
  const schemas: Record<number, z.ZodType> = { ...(o.history ?? {}), [current]: o.schema };
  for (let v = 1; v < current; v++) {
    if (!schemas[v]) throw new Error(`event ${o.type}: missing schema for v${v}`);
    if (!o.upcast?.[v]) throw new Error(`event ${o.type}: missing upcast v${v}->v${v + 1}`);
  }
  return {
    type: o.type,
    producer: o.producer,
    description: o.description,
    current,
    schema: o.schema,
    schemas,
    upcasts: o.upcast ?? {},
    downcasts: o.downcast ?? {},
    subjects: o.subjects,
    bulk: o.bulk ?? false,
  };
}

export const EnvelopeSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  version: z.number().int().positive(),
  examId: z.string().min(1),
  occurredAt: z.string(),
  producer: z.string(),
  traceId: z.string(),
  causationId: z.string().nullish(),
  key: z.string().nullish(),
  payload: z.unknown(),
});

export interface Envelope<P = unknown> {
  id: string;
  type: string;
  version: number;
  examId: string;
  occurredAt: string;
  producer: string;
  traceId: string;
  causationId?: string | null;
  key?: string | null;
  payload: P;
}

export class UnknownEventError extends Error {
  constructor(type: string) {
    super(`unknown event type: ${type}`);
  }
}
export class UnsupportedVersionError extends Error {
  constructor(type: string, version: number) {
    super(`unsupported version ${version} for event ${type}`);
  }
}

export type EventTable = Record<string, EventDefinition<any>>;

export class EventRegistry {
  constructor(private readonly table: EventTable) {}

  has(type: string): boolean {
    return type in this.table;
  }

  get(type: string): EventDefinition {
    const def = this.table[type];
    if (!def) throw new UnknownEventError(type);
    return def;
  }

  types(): string[] {
    return Object.keys(this.table);
  }

  versions(type: string): number[] {
    const def = this.get(type);
    return Array.from({ length: def.current }, (_, i) => i + 1);
  }

  routingKey(type: string, version: number): string {
    return `${type}.v${version}`;
  }

  /** Validates a payload at the wire version and converts it to the current shape. */
  toCurrent(type: string, version: number, payload: unknown): any {
    const def = this.get(type);
    const schema = def.schemas[version];
    if (!schema) throw new UnsupportedVersionError(type, version);
    let p: any = schema.parse(payload);
    for (let v = version; v < def.current; v++) p = def.upcasts[v]!(p);
    return def.schema.parse(p);
  }

  /** Converts a current-shape payload to an older wire version (for dual publishing). */
  toVersion(type: string, version: number, payload: unknown): any {
    const def = this.get(type);
    if (version === def.current) return payload;
    let p: any = payload;
    for (let v = def.current; v > version; v--) {
      const fn = def.downcasts[v];
      if (!fn) throw new Error(`event ${type}: missing downcast v${v}->v${v - 1}`);
      p = fn(p);
    }
    return p;
  }

  subjectsOf(type: string, payload: unknown): string[] {
    const def = this.get(type);
    try {
      return def.subjects ? def.subjects(payload) : [];
    } catch {
      return [];
    }
  }
}
