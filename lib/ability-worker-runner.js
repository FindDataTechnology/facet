// ── worker 唤醒 runner（ability-worker-runner/1）──────────────────────────────
//
// 唤醒执行器只认「runner.start() 给一个 handle」。这个 runner 把 handle 做成一条
// **真实可执行通道**：起一个 worker 子进程，用行分隔 JSON 收发请求——于是"云端
// ability 能干活"是可测的真事，不是 wake 起个空转进程假装在跑。
//
// 协议（ability-worker-channel/1，一行一个 JSON）：
//   请求  {"schema":"ability-worker-request/1","id":"r1","tool":"echo","args":{...}}
//   响应  {"schema":"ability-worker-response/1","id":"r1","ok":true,"result":{...}}
//         {"schema":"ability-worker-response/1","id":"r1","ok":false,"code":"ability_tool_error","message":"..."}
//
// 纪律：
//   · 工具不在 worker 白名单里 → `ability_tool_not_found`，不执行任何东西；
//   · 超时 → `ability_invoke_timeout`（并直接把 worker 停掉：半死的进程比没有更危险）；
//   · worker 退出 → `ability_worker_exited`，执行器会销毁该槽；
//   · stdout 里的非协议行不丢：作为 note 附在响应上，方便排查"能力打了日志"。

import { spawn as nodeSpawn } from "node:child_process";

export const WORKER_RUNNER_SCHEMA = "ability-worker-runner/1";
export const WORKER_REQUEST_SCHEMA = "ability-worker-request/1";
export const WORKER_RESPONSE_SCHEMA = "ability-worker-response/1";

function isObj(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

class WorkerError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "WorkerError";
    this.code = code;
  }
}

/**
 * @param {object} opts
 * @param {string} opts.script  worker 脚本绝对路径
 * @param {string[]} [opts.args]
 * @param {string} [opts.command] 默认 node
 * @param {function} [opts.spawn] 便于测试注入
 * @param {number} [opts.timeoutMs] 单次请求默认超时
 */
export function createWorkerWakeRunner({
  script,
  args = [],
  command = process.execPath,
  spawn = nodeSpawn,
  timeoutMs = 15_000,
} = {}) {
  if (!script) throw new Error("createWorkerWakeRunner requires script");
  if (typeof spawn !== "function") throw new Error("createWorkerWakeRunner requires spawn()");

  const children = new Map();

  return {
    schema: WORKER_RUNNER_SCHEMA,

    start({ sessionId, meta = null }) {
      const child = spawn(command, [script, ...args], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
      const pending = new Map();
      const notes = [];
      let seq = 0;
      let exited = false;

      const failAll = (code, message) => {
        for (const [, entry] of pending) {
          clearTimeout(entry.timer);
          entry.reject(new WorkerError(code, message));
        }
        pending.clear();
      };

      let buffer = "";
      child.stdout.setEncoding?.("utf8");
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
          if (!line) continue;
          let msg = null;
          try {
            msg = JSON.parse(line);
          } catch {
            notes.push(line.slice(0, 200));
            continue;
          }
          if (msg?.schema !== WORKER_RESPONSE_SCHEMA) {
            notes.push(line.slice(0, 200));
            continue;
          }
          const entry = pending.get(msg.id);
          if (!entry) continue;
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) {
            if (notes.length) msg.result = { ...(isObj(msg.result) ? msg.result : { value: msg.result }), notes: notes.splice(0) };
            entry.resolve(msg.result);
          } else {
            entry.reject(new WorkerError(msg.code || "ability_tool_error", msg.message || "worker 报错"));
          }
        }
      });

      child.stderr?.setEncoding?.("utf8");
      child.stderr?.on("data", (chunk) => {
        notes.push(String(chunk).trim().slice(0, 200));
      });

      child.on("exit", (code, signal) => {
        exited = true;
        children.delete(sessionId);
        failAll("ability_worker_exited", `worker 退出（code=${code}, signal=${signal ?? "无"}）`);
      });

      const handle = {
        pid: child.pid,
        alive: () => !exited,
        stop() {
          children.delete(sessionId);
          exited = true;
          failAll("ability_worker_stopped", "worker 被停止");
          try {
            child.kill("SIGTERM");
          } catch {
            // 已退出
          }
        },
        request({ tool, args: callArgs = null, timeoutMs: perCallTimeout = null }) {
          if (exited) return Promise.reject(new WorkerError("ability_worker_exited", "worker 已退出"));
          if (typeof tool !== "string" || !tool) return Promise.reject(new WorkerError("ability_tool_missing", "缺少 tool"));
          seq += 1;
          const id = `r${seq}`;
          const limit = Number.isFinite(perCallTimeout) && perCallTimeout > 0 ? perCallTimeout : timeoutMs;
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(new WorkerError("ability_invoke_timeout", `工具 ${tool} 超过 ${limit}ms 未返回`));
              // 超时把 worker 停掉：留着它继续跑，账就会记到别人头上
              handle.stop();
            }, limit);
            pending.set(id, { resolve, reject, timer });
            try {
              child.stdin.write(
                `${JSON.stringify({ schema: WORKER_REQUEST_SCHEMA, id, tool, args: callArgs, ability: meta ?? null })}\n`,
              );
            } catch (err) {
              pending.delete(id);
              clearTimeout(timer);
              reject(new WorkerError("ability_worker_exited", String(err?.message || err)));
            }
          });
        },
      };
      children.set(sessionId, child);
      return handle;
    },

    livePids: () => [...children.values()].map((c) => c.pid),

    /** 测试/关停用：把所有仍活着的 worker 停掉（生产里由执行器 sweep 负责，这里只兜底）。 */
    stopAll() {
      for (const [sessionId, child] of children) {
        try {
          child.kill("SIGTERM");
        } catch {
          // 已退出
        }
        children.delete(sessionId);
      }
    },
  };
}
