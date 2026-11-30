import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { PersistenceService } from "@repo/db";

const silent = { info() {}, warn() {}, error() {} };

/** Lets promise continuations run between mocked timer ticks. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function advance(ms: number, step = 500): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    mock.timers.tick(step);
    await settle();
  }
}

function createRepository() {
  const saved: number[][] = [];
  const repository = {
    failing: false,
    gate: null as Promise<void> | null,
    save: async (_docId: string, state: Uint8Array) => {
      if (repository.gate) await repository.gate;
      if (repository.failing) throw new Error("database down");
      saved.push([...state]);
    },
    load: async () => null,
  };
  return { repository, saved };
}

function createService() {
  const { repository, saved } = createRepository();
  const service = new PersistenceService(repository as never, silent);
  return { service, repository, saved };
}

describe("PersistenceService", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"] }));
  afterEach(() => mock.timers.reset());

  it("saves during continuous editing instead of waiting for a pause", async () => {
    const { service, saved } = createService();

    for (let edit = 0; edit < 30; edit += 1) {
      service.scheduleWrite("doc", () => new Uint8Array([edit]));
      await advance(500);
    }

    assert.ok(saved.length >= 1, "expected a save within 15 s of typing");
  });

  it("keeps a document dirty when every retry fails", async () => {
    const { service, repository, saved } = createService();
    repository.failing = true;
    service.scheduleWrite("doc", () => new Uint8Array([7]));
    await advance(10_000);

    repository.failing = false;
    await service.flushAll(() => new Uint8Array([7]));

    assert.deepEqual(saved, [[7]]);
  });

  it("saves the last known state when the document is no longer in memory", async () => {
    const { service, repository, saved } = createService();
    repository.failing = true;
    service.scheduleWrite("doc", () => new Uint8Array([9]));
    await advance(10_000);

    repository.failing = false;
    await service.flushAll(() => null);

    assert.deepEqual(saved, [[9]]);
  });

  it("saves an edit made while an earlier save is in flight", async () => {
    const { service, repository, saved } = createService();
    let open = () => {};
    repository.gate = new Promise<void>((resolve) => (open = resolve));
    let value = 1;
    service.scheduleWrite("doc", () => new Uint8Array([value]));
    await advance(2_000);

    value = 2;
    service.scheduleWrite("doc", () => new Uint8Array([value]));
    repository.gate = null;
    open();
    await settle();
    await service.flushAll(() => new Uint8Array([value]));

    assert.deepEqual(saved, [[1], [2]]);
  });

  it("never lets a slow older save finish after a newer one", async () => {
    const { service, repository, saved } = createService();
    let open = () => {};
    repository.gate = new Promise<void>((resolve) => (open = resolve));
    const older = service.flush("doc", () => new Uint8Array([1]));
    repository.gate = null;
    const newer = service.flush("doc", () => new Uint8Array([2]));
    await settle();
    open();
    await Promise.all([older, newer]);

    assert.deepEqual(saved, [[1], [2]]);
  });
});
