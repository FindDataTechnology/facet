/**
 * acp-init-gate — 单 harness 的 ACP 初始化闸。
 *
 * 为什么要有它（doubao 实测 2027-01-02 00:47–00:51，sprint loop 18 并发）：
 * 18 个 `facet chat` 同时 initialize 时，doubao CLI 的共享 js-service 起不来
 * （native 日志：bootstrap_check_in … Permission denied (1100) / 连接共享服务超时 /
 * launch.conflict exit_code=7），16 个拿到
 * `ACP initialize failed: ACP agent exited (code 3)`，一轮只剩 1–2 个会话活下来。
 * 把同一 harness 的 initialize 放成一个一个来（会话文件落盘即放行下一个），
 * 会话起来之后并发数照旧 18。
 *
 * 只对画像里声明了 initGate 的 harness 生效（lib/harness-failure-profiles.js），
 * 其它 harness 不加闸（limit = null → 立即返回空 release）。
 *
 * 纯内存、零 IO：所有 sprint worker 都在同一个 loop 进程里，进程内计数就够了。
 */

export function createAcpInitGate() {
  const lanes = new Map(); // key -> { active, waiters: [] }

  function laneOf(key) {
    let lane = lanes.get(key);
    if (!lane) {
      lane = { active: 0, waiters: [] };
      lanes.set(key, lane);
    }
    return lane;
  }

  /**
   * 申请一个初始化名额。limit 为 null/0 时直接放行（返回空函数）。
   * 返回幂等的 release()。
   */
  async function acquire(key, limit) {
    const max = Number(limit);
    if (!Number.isFinite(max) || max <= 0) return () => {};
    const lane = laneOf(key);
    if (lane.active < max) lane.active += 1;
    else await new Promise((resolve) => lane.waiters.push(resolve)); // 上一个持有者把名额直接交接过来
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = lane.waiters.shift();
      if (next) next();
      else lane.active = Math.max(0, lane.active - 1);
    };
  }

  function snapshot() {
    const out = {};
    for (const [key, lane] of lanes) out[key] = { active: lane.active, waiting: lane.waiters.length };
    return out;
  }

  return { acquire, snapshot };
}
