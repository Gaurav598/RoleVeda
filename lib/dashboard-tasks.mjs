// @ts-check
/**
 * lib/dashboard-tasks.mjs — Lightweight in-process Task Manager (no Redis/PostgreSQL).
 *
 * Guarantees:
 *   - Persists bounded recent task records to `data/dashboard/tasks.json`.
 *   - On startup, recovers any task left `running`/`pending` from a previous
 *     crash as `failed` ("Interrupted by server restart") — never marked complete!
 *   - Enforces at most ONE active generative AI task at a time (`isAi: true`).
 *   - Supports safe cooperative cancellation via `AbortController`.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

export const DEFAULT_DASHBOARD_DIR = join('data', 'dashboard');
const MAX_RETAINED_TASKS = 100;

export const TASK_STATES = Object.freeze(['pending', 'running', 'completed', 'failed', 'cancelled']);

function tasksFile(dashboardDir) {
  return join(resolve(dashboardDir), 'tasks.json');
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  for (let i = 0; i < 4; i++) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') {
        try { unlinkSync(tmp); } catch {}
        throw err;
      }
    }
  }
  try { unlinkSync(tmp); } catch {}
}

export function createTaskManager({ dashboardDir = DEFAULT_DASHBOARD_DIR } = {}) {
  const file = tasksFile(dashboardDir);
  /** @type {Array<any>} */
  let tasks = [];
  /** @type {Map<string, AbortController>} */
  const controllers = new Map();

  // Ensure safe non-symlink storage directory and recover interrupted tasks
  mkdirSync(resolve(dashboardDir), { recursive: true });
  if (lstatSync(resolve(dashboardDir)).isSymbolicLink()) {
    throw new Error('Dashboard data directory must not be a symlink.');
  }
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const raw = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
      let recovered = false;
      tasks = raw.slice(0, MAX_RETAINED_TASKS).map((t) => {
        if (t.state === 'running' || t.state === 'pending') {
          recovered = true;
          return {
            ...t,
            state: 'failed',
            finished_at: new Date().toISOString(),
            error: 'Interrupted by server restart.',
          };
        }
        return t;
      });
      if (recovered) persist();
    } catch {
      tasks = [];
    }
  }

  function persist() {
    writeAtomic(file, JSON.stringify({
      schema_version: 1,
      updated_at: new Date().toISOString(),
      tasks: tasks.slice(0, MAX_RETAINED_TASKS),
    }, null, 2) + '\n');
  }

  function findActiveAiTask() {
    return tasks.find((t) => t.is_ai && (t.state === 'pending' || t.state === 'running')) ?? null;
  }

  function findActiveByType(type) {
    return tasks.find((t) => t.type === type && (t.state === 'pending' || t.state === 'running')) ?? null;
  }

  return {
    list({ limit = 50 } = {}) {
      return tasks.slice(0, Math.max(1, Math.min(Number(limit) || 50, MAX_RETAINED_TASKS)));
    },
    get(taskId) {
      return tasks.find((t) => t.task_id === taskId) ?? null;
    },
    activeAiTask() {
      return findActiveAiTask();
    },
    queueSummary() {
      const running = tasks.filter((t) => t.state === 'running').length;
      const pending = tasks.filter((t) => t.state === 'pending').length;
      const ai = findActiveAiTask();
      return {
        running,
        pending,
        ai_busy: Boolean(ai),
        active_ai_task_id: ai?.task_id ?? null,
        active_ai_type: ai?.type ?? null,
      };
    },
    /**
     * Launch an async background task inside the process with bounded concurrency.
     * Throws 409 conflict error if an AI task is already active.
     */
    start({ type, label, isAi = false, allowConcurrentSameType = true, run }) {
      if (isAi && findActiveAiTask()) {
        const busy = findActiveAiTask();
        const err = new Error(`Local AI is busy with task "${busy.label}" (${busy.task_id}). Only one generative AI task runs at a time.`);
        // @ts-ignore
        err.status = 409;
        // @ts-ignore
        err.code = 'AI_BUSY';
        throw err;
      }
      if (!allowConcurrentSameType && findActiveByType(type)) {
        const busy = findActiveByType(type);
        const err = new Error(`Task "${busy.label}" (${busy.task_id}) is already running.`);
        // @ts-ignore
        err.status = 409;
        // @ts-ignore
        err.code = 'TASK_BUSY';
        throw err;
      }

      const taskId = `task_${randomBytes(6).toString('hex')}`;
      const controller = new AbortController();
      controllers.set(taskId, controller);

      const record = {
        task_id: taskId,
        type: String(type || 'generic'),
        label: String(label || type || 'Task').slice(0, 120),
        is_ai: Boolean(isAi),
        state: 'running',
        progress: null,
        message: 'Starting...',
        started_at: new Date().toISOString(),
        finished_at: null,
        result_summary: null,
        error: null,
      };

      tasks = [record, ...tasks].slice(0, MAX_RETAINED_TASKS);
      persist();

      const updateProgress = (pct, message) => {
        if (record.state !== 'running') return;
        record.progress = Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : null;
        if (message !== undefined) record.message = String(message).slice(0, 200);
        persist();
      };

      Promise.resolve()
        .then(() => run({ signal: controller.signal, updateProgress, taskId }))
        .then((result) => {
          if (controller.signal.aborted || record.state === 'cancelled') {
            record.state = 'cancelled';
            record.message = 'Cancelled by user.';
          } else {
            record.state = 'completed';
            record.progress = 100;
            record.message = 'Completed.';
            record.result_summary = result ?? null;
          }
        })
        .catch((err) => {
          if (controller.signal.aborted || record.state === 'cancelled' || err?.name === 'AbortError' || err?.code === 'ABORTED') {
            record.state = 'cancelled';
            record.message = 'Cancelled by user.';
          } else {
            record.state = 'failed';
            record.error = String(err?.message || err).slice(0, 400);
            record.message = 'Failed.';
          }
        })
        .finally(() => {
          record.finished_at = new Date().toISOString();
          controllers.delete(taskId);
          persist();
        });

      return { ...record };
    },
    cancel(taskId) {
      const record = tasks.find((t) => t.task_id === taskId);
      if (!record) return null;
      if (record.state !== 'running' && record.state !== 'pending') return record;
      const ctrl = controllers.get(taskId);
      record.state = 'cancelled';
      record.message = 'Cancellation requested...';
      if (ctrl) ctrl.abort();
      persist();
      return { ...record };
    },
    shutdown() {
      let changed = false;
      for (const t of tasks) {
        if (t.state === 'running' || t.state === 'pending') {
          const ctrl = controllers.get(t.task_id);
          if (ctrl) ctrl.abort();
          t.state = 'failed';
          t.finished_at = new Date().toISOString();
          t.error = 'Interrupted by server shutdown.';
          changed = true;
        }
      }
      if (changed) persist();
    },
  };
}
