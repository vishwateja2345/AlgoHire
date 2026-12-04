import type { Redis } from '@ph/kernel';
import { STAGING_TTL_SEC } from './domain';

/**
 * Chunks of a resumable upload are staged in Redis under `upload:<id>` (TTL 24 h). Redis is the single
 * source of truth for "how many bytes does the server have": the offset is STRLEN, so a lost key simply
 * means "start from 0" and a hub can never believe in bytes the server does not hold.
 *
 * The compare-and-append is ONE Lua script: two requests carrying the same offset (a retry racing the
 * original that the hub already gave up on) cannot both append; the loser learns the new offset.
 */
const APPEND_LUA = `
local cur = redis.call('STRLEN', KEYS[1])
if cur ~= tonumber(ARGV[1]) then return {0, cur} end
if cur + string.len(ARGV[2]) > tonumber(ARGV[3]) then return {-1, cur} end
local n = redis.call('APPEND', KEYS[1], ARGV[2])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
return {1, n}`;

export type AppendResult = { ok: true; offset: number } | { ok: false; reason: 'OFFSET_MISMATCH' | 'OVERFLOW'; offset: number };

type ScriptedRedis = Redis & { phScanAppend: (key: string, offset: number, data: Buffer, max: number, ttl: number) => Promise<[number, number]> };

export class Staging {
  private readonly r: ScriptedRedis;
  constructor(redis: Redis) {
    this.r = redis as ScriptedRedis;
    if (typeof this.r.phScanAppend !== 'function') redis.defineCommand('phScanAppend', { numberOfKeys: 1, lua: APPEND_LUA });
  }

  static key(uploadId: string): string {
    return `upload:${uploadId}`;
  }

  async offset(uploadId: string): Promise<number> {
    return this.r.strlen(Staging.key(uploadId));
  }

  /** Appends `data` iff the staged length equals `expected`; `max` is the declared total size. */
  async append(uploadId: string, expected: number, data: Buffer, max: number): Promise<AppendResult> {
    const [code, offset] = await this.r.phScanAppend(Staging.key(uploadId), expected, data, max, STAGING_TTL_SEC);
    if (code === 1) return { ok: true, offset };
    return { ok: false, reason: code === -1 ? 'OVERFLOW' : 'OFFSET_MISMATCH', offset };
  }

  async read(uploadId: string): Promise<Buffer | null> {
    return this.r.getBuffer(Staging.key(uploadId));
  }

  async clear(uploadId: string): Promise<void> {
    await this.r.del(Staging.key(uploadId));
  }
}
