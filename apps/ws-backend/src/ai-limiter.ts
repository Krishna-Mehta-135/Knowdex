import type { Redis } from "ioredis";

const MAX_PER_DOCUMENT = 1;
const MAX_PER_USER = 3;
// A stream that outlives its lease is assumed to belong to a crashed server.
const DEFAULT_LEASE_MS = 5 * 60_000;

const DOCUMENT_LIMITED =
  "RATE_LIMITED: Max 1 concurrent AI request per document";
const USER_LIMITED = "RATE_LIMITED: Max 3 concurrent AI requests per user";

export type Release = () => Promise<void>;

export interface AILimiter {
  /** Reserves a stream slot, or throws a RATE_LIMITED error. */
  acquire(docId: string, userId: string, requestId: string): Promise<Release>;
}

export class MemoryAILimiter implements AILimiter {
  private readonly documents = new Map<string, number>();
  private readonly users = new Map<string, number>();

  public async acquire(docId: string, userId: string): Promise<Release> {
    const documentCount = this.documents.get(docId) ?? 0;
    if (documentCount >= MAX_PER_DOCUMENT) throw new Error(DOCUMENT_LIMITED);
    const userCount = this.users.get(userId) ?? 0;
    if (userCount >= MAX_PER_USER) throw new Error(USER_LIMITED);

    this.documents.set(docId, documentCount + 1);
    this.users.set(userId, userCount + 1);

    return async () => {
      decrement(this.documents, docId);
      decrement(this.users, userId);
    };
  }
}

function decrement(counts: Map<string, number>, key: string): void {
  const next = (counts.get(key) ?? 1) - 1;
  if (next <= 0) counts.delete(key);
  else counts.set(key, next);
}

// Sorted sets scored by expiry time, checked and updated in one atomic step.
// Returns 0 on success, 1 for the document limit, 2 for the user limit.
const ACQUIRE_SCRIPT = `
local now = redis.call('TIME')
local ms = now[1] * 1000 + math.floor(now[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ms)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ms)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 1 end
if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[4]) then return 2 end
for i = 1, 2 do
  redis.call('ZADD', KEYS[i], ms + tonumber(ARGV[2]), ARGV[1])
  redis.call('PEXPIRE', KEYS[i], ARGV[2])
end
return 0
`;

interface WarningLogger {
  warn(ctx: Record<string, unknown>, msg: string): void;
}

/**
 * Enforces the limits across all server instances. If Redis cannot be reached,
 * each instance applies the same limits on its own rather than blocking AI use.
 */
export class RedisAILimiter implements AILimiter {
  private readonly fallback = new MemoryAILimiter();

  constructor(
    private readonly redis: Redis,
    private readonly logger: WarningLogger,
    private readonly leaseMs = DEFAULT_LEASE_MS,
  ) {}

  public async acquire(
    docId: string,
    userId: string,
    requestId: string,
  ): Promise<Release> {
    const documentKey = `ai-limit:doc:${docId}`;
    const userKey = `ai-limit:user:${userId}`;
    let result: unknown;

    try {
      result = await this.redis.eval(
        ACQUIRE_SCRIPT,
        2,
        documentKey,
        userKey,
        requestId,
        this.leaseMs,
        MAX_PER_DOCUMENT,
        MAX_PER_USER,
      );
    } catch (error) {
      this.warn(error);
      return this.fallback.acquire(docId, userId);
    }

    if (result === 1) throw new Error(DOCUMENT_LIMITED);
    if (result === 2) throw new Error(USER_LIMITED);

    return async () => {
      try {
        await Promise.all([
          this.redis.zrem(documentKey, requestId),
          this.redis.zrem(userKey, requestId),
        ]);
      } catch (error) {
        // The lease expires on its own.
        this.warn(error);
      }
    };
  }

  private warn(error: unknown): void {
    this.logger.warn({ error: String(error) }, "ai-limiter:redis-unavailable");
  }
}
