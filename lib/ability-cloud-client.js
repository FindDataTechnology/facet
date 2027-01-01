// ── 本机怎么调云端能力：设备侧客户端（ability-cloud-client/1）────────────────
//
// 背景（2027-01-02 用户裁决）：客户本机必须能调云端 ability——重件（手机/电脑农场、
// 几十 GB 的库、长批处理）本地装不下；而且要"至少登录"，不能登录即全通。
//
// 服务端那半条链已经在了（`facet/ability-cloud-access-routes.js`：挑战 → 配对 → 授权
// 五元组 → 短期令牌 → 裁决 → 唤醒/释放 → 计量）。缺的是**设备侧**：本机怎么拿一个
// 设备身份、怎么签挑战、怎么换一个短期收窄令牌、怎么在令牌过期后重新换。
//
// 纪律（与服务端同一套）：
//   · 私钥不出本机，落在 0600 文件里；上传给云端的只有公钥。
//   · 令牌短期（≤3600s）且按能力+工具收窄；本模块**不缓存令牌**，每次要用就现换，
//     过期不是异常而是常态。
//   · 调用云端要带平台身份（bearer）——这就是"至少要登录"。没有 bearer 时不发请求，
//     直接抛 `ability_login_required`，不靠服务端 401 才发现。
//   · 错误一律带 `code`（服务端码原样透出），不把 403 混成"网络失败"。

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { deviceAttestationMessage } from "./ability-device-challenge.js";

export const ABILITY_CLOUD_CLIENT_SCHEMA = "ability-cloud-client/1";
export const ABILITY_CLOUD_BASE = "/api/abilities/cloud-access";

/** 设备侧错误：`code` 与服务端错误码同名（ability_grant_missing / ability_tool_not_granted …）。 */
export class AbilityCloudError extends Error {
  constructor(code, message, { status = null, body = null, path: where = null } = {}) {
    super(message || code);
    this.name = "AbilityCloudError";
    this.code = code;
    this.status = status;
    this.body = body;
    this.path = where;
  }
}

function trimBase(baseUrl) {
  const s = String(baseUrl ?? "").trim();
  if (!s) throw new AbilityCloudError("ability_cloud_url_missing", "缺少云端地址（--url 或 FACET_CLOUD_URL）");
  return s.replace(/\/+$/, "");
}

/**
 * 读或生成设备密钥（Ed25519）。私钥写 0600，公钥随配对一起上传。
 * 返回 `{ file, privateKey, publicKeyB64, created }`。
 */
export function loadOrCreateDeviceKey({ file, fs = { readFileSync, writeFileSync, mkdirSync, chmodSync } } = {}) {
  if (!file) throw new AbilityCloudError("ability_device_key_missing", "缺少设备密钥路径");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof raw?.privateKeyPem === "string" && raw.privateKeyPem.includes("PRIVATE KEY")) {
      const privateKey = raw.privateKeyPem;
      const publicKeyB64 =
        typeof raw.publicKeyB64 === "string" && raw.publicKeyB64 ? raw.publicKeyB64 : derivePublicKeyB64(privateKey);
      return { file, privateKey, publicKeyB64, created: false };
    }
  } catch {
    /* 不存在或坏文件：下面重建，不静默用半坏的密钥 */
  }
  const keys = generateKeyPairSync("ed25519");
  const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" });
  const publicKeyB64 = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ schema: "ability-device-key/1", publicKeyB64, privateKeyPem: privateKey }, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* 非 POSIX 平台保持原样 */
  }
  return { file, privateKey, publicKeyB64, created: true };
}

function derivePublicKeyB64(privateKeyPem) {
  const pub = createPublicKey(createPrivateKey(privateKeyPem));
  return pub.export({ type: "spki", format: "der" }).toString("base64");
}

/** 对服务端下发的挑战签名（绑定 deviceId + nonce + expiresAt）。 */
export function signDeviceChallenge({ challenge, privateKey }) {
  const message = deviceAttestationMessage({
    deviceId: challenge?.deviceId,
    nonce: challenge?.nonce,
    expiresAt: challenge?.expiresAt,
  });
  return cryptoSign(null, Buffer.from(message, "utf8"), privateKey).toString("base64");
}

/**
 * 设备侧客户端。所有方法都返回服务端 JSON（`ok:true` 的那份），失败抛 AbilityCloudError。
 * 令牌不缓存：`mintToken` 每次现换，调用方拿着它去 `decide` / `wake`。
 */
export function createAbilityCloudClient({
  baseUrl,
  bearer = null,
  deviceId,
  deviceKey,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = 15_000,
} = {}) {
  const base = trimBase(baseUrl);
  if (typeof fetchImpl !== "function") throw new AbilityCloudError("ability_cloud_fetch_missing", "当前运行时没有 fetch");

  async function request(method, sub, body, { auth = true, token = null } = {}) {
    if (auth && !bearer) {
      throw new AbilityCloudError("ability_login_required", "调用云端能力需要先登录（缺平台身份 bearer）", { path: sub });
    }
    const url = `${base}${ABILITY_CLOUD_BASE}${sub}`;
    const headers = { "content-type": "application/json" };
    if (bearer) headers.authorization = /^Bearer\s+/i.test(bearer) ? bearer : `Bearer ${bearer}`;
    // ability 令牌走专用头：平台身份占着 Authorization，两个凭据要能同时带。
    if (token) headers["x-ability-token"] = token;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller?.signal,
      });
    } catch (err) {
      throw new AbilityCloudError("ability_cloud_unreachable", `连不上云端：${err?.message || err}`, { path: sub });
    } finally {
      if (timer) clearTimeout(timer);
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok) {
      const code = json?.code || json?.error || `ability_cloud_http_${res.status}`;
      throw new AbilityCloudError(code, json?.error ? `${code}: ${json.error}` : code, { status: res.status, body: json, path: sub });
    }
    return json;
  }

  return {
    baseUrl: base,
    deviceId,
    schema: ABILITY_CLOUD_CLIENT_SCHEMA,

    /** 挑战 → 本机签名 → 配对。私钥不出本机，上传的只有公钥与签名。 */
    async pair({ name = null, device = deviceId } = {}) {
      if (!device) throw new AbilityCloudError("ability_device_required", "缺少 deviceId");
      if (!deviceKey?.privateKey) throw new AbilityCloudError("ability_device_key_missing", "缺少设备私钥");
      const ch = await request("POST", "/devices/challenge", { deviceId: device });
      const challenge = { schema: "ability-device-challenge/1", ...ch.challenge };
      const signature = signDeviceChallenge({ challenge, privateKey: deviceKey.privateKey });
      return request("POST", "/devices", {
        deviceId: device,
        name,
        nonce: challenge.nonce,
        signature,
        publicKey: deviceKey.publicKeyB64,
      });
    },

    listDevices() {
      return request("GET", "/devices");
    },

    revokeDevice({ device = deviceId } = {}) {
      return request("POST", "/devices/revoke", { deviceId: device });
    },

    setGrant({ ability, tools, quota = null, expiresAt = null }) {
      return request("PUT", "/grants", { ability, tools, quota, expiresAt });
    },

    listGrants() {
      return request("GET", "/grants");
    },

    revokeGrant({ abilityId }) {
      return request("DELETE", "/grants", { abilityId });
    },

    /** 现换一个短期令牌（默认 300s，上限 3600s，按能力+工具收窄）。 */
    mintToken({ ability, tools, ttlSec = 300, device = deviceId } = {}) {
      return request("POST", "/token", { deviceId: device, ability, tools, ttlSec });
    },

    decide({ ability, tool, token, device = deviceId, auth: anonymous = false } = {}) {
      return request("POST", "/decide", { deviceId: device, ability, tool, auth: anonymous ? "none" : undefined }, { token });
    },

    /** 调用到达才唤醒。门在服务端：令牌不覆盖这个工具时 403，执行器不会被调用。 */
    wake({ sessionId, ability, tool, token, device = deviceId } = {}) {
      return request("POST", "/wake", { sessionId, deviceId: device, ability, tool }, { token });
    },

    /**
     * 真调用一次：门 → 唤醒（或复用）→ 执行 → 续命。**不需要先 wake**——调用本身就是唤醒。
     * 返回值里 `lease.coldStart` 说明这次有没有冷启（本机可以据此判断"唤醒延迟"付了没）。
     */
    invoke({ sessionId, ability, tool, args = null, token, device = deviceId, timeoutMs = null } = {}) {
      return request(
        "POST",
        "/invoke",
        { sessionId, deviceId: device, ability, tool, args, ...(Number(timeoutMs) > 0 ? { timeoutMs: Number(timeoutMs) } : {}) },
        { token },
      );
    },

    releaseWake({ sessionId }) {
      return request("POST", "/wake/release", { sessionId });
    },

    report({ from = null, to = null } = {}) {
      const qs = new URLSearchParams();
      if (from) qs.set("from", String(from));
      if (to) qs.set("to", String(to));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return request("GET", `/metering/report${suffix}`);
    },

    /** 现在（毫秒）。暴露出来便于上层算令牌剩余寿命，不用自己猜时钟。 */
    now,
  };
}

/** 平台身份凭证（`rbac1.<payload>.<sig>`）的离线自检：**只读 payload，不验签**（客户端没有 secret）。 */
export function inspectPlatformIdentity(token) {
  const value = String(token ?? "").trim().replace(/^Bearer\s+/i, "");
  if (!value) return { present: false, isPlatformIdentity: false };
  if (!/^rbac1\./.test(value)) return { present: true, isPlatformIdentity: false, kind: null };
  const parts = value.split(".");
  if (parts.length !== 3) return { present: true, isPlatformIdentity: true, malformed: true };
  try {
    const pad = parts[1].length % 4 === 0 ? "" : "=".repeat(4 - (parts[1].length % 4));
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/") + pad, "base64").toString("utf8"));
    const exp = Number.isFinite(payload?.exp) ? payload.exp : null;
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      present: true,
      isPlatformIdentity: true,
      malformed: false,
      kind: payload?.kind ?? null,
      id: payload?.id ?? null,
      exp,
      expired: exp === null ? null : nowSec >= exp,
      secondsLeft: exp === null ? null : exp - nowSec,
    };
  } catch {
    return { present: true, isPlatformIdentity: true, malformed: true };
  }
}
