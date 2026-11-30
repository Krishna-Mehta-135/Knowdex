import { DocumentRepository } from "./repository.js";

const DEBOUNCE_MS = 2_000;
// Upper bound on how long continuous editing can postpone a save.
const MAX_WAIT_MS = 10_000;
const MAX_RETRY_ATTEMPTS = 3;
const INITIAL_RETRY_DELAY_MS = 1_000;

export interface PersistenceLogger {
  info(ctx: Record<string, unknown>, msg: string): void;
  warn(ctx: Record<string, unknown>, msg: string): void;
  error(ctx: Record<string, unknown>, msg: string): void;
}

export class PersistenceService {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly dirtyDocs = new Set<string>();
  private readonly dirtySince = new Map<string, number>();
  private readonly revisions = new Map<string, number>();
  // Last state that failed to save, kept in case the document leaves memory.
  private readonly unsaved = new Map<string, Uint8Array>();
  // Tail of each document's save chain, so writes land in the order requested.
  private readonly saving = new Map<string, Promise<void>>();
  private readonly repository: DocumentRepository;
  private readonly logger: PersistenceLogger;

  constructor(repository: DocumentRepository, logger: PersistenceLogger) {
    this.repository = repository;
    this.logger = logger;
  }

  public scheduleWrite(docId: string, getState: () => Uint8Array): void {
    this.dirtyDocs.add(docId);
    this.revisions.set(docId, (this.revisions.get(docId) ?? 0) + 1);

    const now = Date.now();
    const since = this.dirtySince.get(docId) ?? now;
    this.dirtySince.set(docId, since);
    const delay = Math.max(0, Math.min(DEBOUNCE_MS, since + MAX_WAIT_MS - now));

    const existing = this.timers.get(docId);
    if (existing) {
      clearTimeout(existing);
    }

    this.timers.set(
      docId,
      setTimeout(async () => {
        await this.flush(docId, getState);
      }, delay),
    );
  }

  public async flush(docId: string, getState: () => Uint8Array): Promise<void> {
    const current = getState();
    const state = current.length > 0 ? current : this.unsaved.get(docId);
    const updatedAt = Date.now();
    const revision = this.revisions.get(docId);
    this.clearTimer(docId);

    // An empty array means the document is gone; never overwrite with it.
    if (!state) return;

    const previous = this.saving.get(docId) ?? Promise.resolve();
    const next = previous.then(() =>
      this.write(docId, state, updatedAt, revision),
    );
    this.saving.set(docId, next);
    await next;
    if (this.saving.get(docId) === next) this.saving.delete(docId);
  }

  private async write(
    docId: string,
    state: Uint8Array,
    updatedAt: number,
    revision: number | undefined,
  ): Promise<void> {
    if (!(await this.saveWithRetry(docId, state, updatedAt))) {
      this.dirtyDocs.add(docId);
      this.unsaved.set(docId, state);
      return;
    }

    this.unsaved.delete(docId);
    // Stay dirty if an edit arrived while the save was running.
    if (this.revisions.get(docId) === revision) {
      this.dirtyDocs.delete(docId);
      this.revisions.delete(docId);
    }
  }

  public async flushAll(
    getState: (docId: string) => Uint8Array | null,
  ): Promise<void> {
    const pending = Array.from(this.dirtyDocs);
    this.logger.info({ count: pending.length }, "persistence:flush-all-start");

    await Promise.allSettled(
      pending.map((docId) => {
        const stateGetter = () => getState(docId) ?? new Uint8Array();
        return this.flush(docId, stateGetter);
      }),
    );

    this.logger.info({}, "persistence:flush-all-complete");
  }

  private clearTimer(docId: string): void {
    const timer = this.timers.get(docId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(docId);
    }
    this.dirtySince.delete(docId);
  }

  private async saveWithRetry(
    docId: string,
    state: Uint8Array,
    updatedAt: number,
    attempts = MAX_RETRY_ATTEMPTS,
  ): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
      try {
        await this.repository.save(docId, state, updatedAt);
        this.logger.info({ docId, attempt: i + 1 }, "persistence:saved");
        return true;
      } catch (err) {
        this.logger.warn(
          { docId, attempt: i + 1, error: String(err) },
          "persistence:retry",
        );

        if (i === attempts - 1) {
          this.logger.error(
            { docId, error: String(err) },
            "persistence:failed-all-attempts",
          );
          return false;
        }

        const delay = Math.pow(2, i) * INITIAL_RETRY_DELAY_MS;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    return false;
  }
}
