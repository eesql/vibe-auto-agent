import { runLarkCli, type ExecFn } from "../lark/cli-runner.js";
import type { LedgerStore, TaskRecord } from "./state-machine.js";

export interface BaseMirrorOptions {
  appToken?: string;
  tableId?: string;
  execFn?: ExecFn;
  store?: LedgerStore;
}

/**
 * Async, non-blocking one-way mirror from the local SQLite ledger to Feishu Base (Q2 Option A).
 * Failures are captured in the versioned outbox and never block or throw into state transitions.
 */
export class BaseMirror {
  private readonly appToken?: string;
  private readonly tableId?: string;
  private readonly execFn?: ExecFn;
  private readonly store?: LedgerStore;

  constructor(options: BaseMirrorOptions = {}) {
    this.appToken = options.appToken;
    this.tableId = options.tableId;
    this.execFn = options.execFn;
    this.store = options.store;
  }

  async syncTaskSnapshot(task: TaskRecord): Promise<void> {
    this.store?.enqueueBaseOutbox(task);

    if (!this.appToken || !this.tableId) {
      return;
    }

    try {
      const recordPayload = {
        task_id: task.taskId,
        app_id: task.appId,
        title: task.title,
        state: task.state,
        level: task.level ?? "",
        version: task.version,
        updated_at_ms: task.updatedAtMs,
      };

      await runLarkCli(
        [
          "base",
          "+record-upsert",
          "--app-token",
          this.appToken,
          "--table-id",
          this.tableId,
          "--record",
          JSON.stringify(recordPayload),
        ],
        {
          identity: "bot",
          execFn: this.execFn,
        },
      );

      this.store?.markBaseOutboxSynced(task.taskId, task.version);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store?.markBaseOutboxFailed(task.taskId, task.version, message);
    }
  }

  async retryPendingOutbox(): Promise<{ synced: number; failed: number }> {
    if (!this.store) {
      return { synced: 0, failed: 0 };
    }

    const pending = this.store.getPendingBaseOutbox();
    let synced = 0;
    let failed = 0;

    for (const item of pending) {
      const latestTask = this.store.getTask(item.taskId);
      const snapshot =
        latestTask && latestTask.version > item.version
          ? latestTask
          : (JSON.parse(item.payloadJson) as TaskRecord);

      await this.syncTaskSnapshot(snapshot);
      const stillPending = this.store
        .getPendingBaseOutbox()
        .some((row) => row.taskId === item.taskId);
      if (stillPending) {
        failed += 1;
      } else {
        synced += 1;
      }
    }

    return { synced, failed };
  }
}
