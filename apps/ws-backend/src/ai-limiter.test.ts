import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { Redis } from "ioredis";

import {
  type AILimiter,
  MemoryAILimiter,
  RedisAILimiter,
} from "./ai-limiter.js";

const url = process.env.REDIS_URL;
const clients: Redis[] = [];

async function connect(): Promise<Redis> {
  const client = new Redis(url as string);
  clients.push(client);
  await client.ping();
  return client;
}

const warnings: string[] = [];
const logger = { warn: (_: unknown, msg: string) => warnings.push(msg) };

describe("MemoryAILimiter", () => {
  it("allows one stream per document and three per user", async () => {
    const limiter: AILimiter = new MemoryAILimiter();
    const release = await limiter.acquire("doc", "user", "r1");
    await assert.rejects(limiter.acquire("doc", "other", "r2"), /per document/);
    await limiter.acquire("doc2", "user", "r3");
    await limiter.acquire("doc3", "user", "r4");
    await assert.rejects(limiter.acquire("doc4", "user", "r5"), /per user/);
    await release();
    await limiter.acquire("doc", "user", "r6");
  });
});

describe("RedisAILimiter", { skip: !url }, () => {
  after(() => clients.forEach((client) => client.disconnect()));

  it("shares limits between two server instances", async () => {
    const first = new RedisAILimiter(await connect(), logger);
    const second = new RedisAILimiter(await connect(), logger);
    const doc = randomUUID();
    const user = randomUUID();

    const release = await first.acquire(doc, user, "r1");
    await assert.rejects(second.acquire(doc, user, "r2"), /per document/);
    await release();
    await (
      await second.acquire(doc, user, "r3")
    )();
  });

  it("enforces the per-user limit across instances", async () => {
    const first = new RedisAILimiter(await connect(), logger);
    const second = new RedisAILimiter(await connect(), logger);
    const user = randomUUID();

    await first.acquire(randomUUID(), user, "r1");
    await second.acquire(randomUUID(), user, "r2");
    await first.acquire(randomUUID(), user, "r3");
    await assert.rejects(second.acquire(randomUUID(), user, "r4"), /per user/);
  });

  it("expires a lease left behind by a crashed server", async () => {
    const limiter = new RedisAILimiter(await connect(), logger, 50);
    const doc = randomUUID();

    await limiter.acquire(doc, randomUUID(), "r1");
    await new Promise((resolve) => setTimeout(resolve, 80));

    await limiter.acquire(doc, randomUUID(), "r2");
  });
});

describe("RedisAILimiter without Redis", () => {
  it("falls back to per-instance limits and says so", async () => {
    const down = new Redis("redis://127.0.0.1:1", {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    down.on("error", () => {});
    const limiter = new RedisAILimiter(down, logger);

    await limiter.acquire("doc", "user", "r1");
    await assert.rejects(limiter.acquire("doc", "user", "r2"), /per document/);

    assert.ok(warnings.includes("ai-limiter:redis-unavailable"));
    down.disconnect();
  });
});
