// magpie-plugin-apikeycasa
//
// apikey.casa（站名「福利站」）是 Sub2API 架构的 AI 网关：
//   - 面板 API：https://apikey.casa/api/v1   （登录、key 管理、用量）
//   - 网关 API：https://apikey.casa/v1        （OpenAI 兼容，模型列表也在这一侧）
//
// 这个插件做四件事：
//   1. 用邮箱 + 密码直接换面板 JWT（该站 Turnstile / 腾讯 / 阿里云验证码、TOTP 全部关闭，
//      可纯 HTTP 登录）
//   2. 登录后找 key：账号下只要有 key 就直接复用（不局限名字），一把都没有才新建
//      一把固定名 magpie-1 的 key；探测 /v1/models 只挑优先级，不判定有无
//   3. 用这把 key 拉 /v1/models，把模型清单交给 magpie
//   4. 每日签到：签到入口是 /redeem 页面，接口在 /api/v1/redeem/checkin
//
// 签到的调度由 magpie 负责（auth.checkin 钩子，每个北京日调一次），插件只实现
// 「怎么签」，不做定时器。

import { limitFor, withWindows, DEFAULT_CONTEXT, DEFAULT_OUTPUT } from "./contexts.mjs";

const PROVIDER = "apikeycasa";
const DEFAULT_BASE = "https://apikey.casa";

// 动态拉取失败时的兜底模型。该站 model-plaza 未启用，无法从公开接口取列表，
// 所以这里给一组网关常见 ID；正常登录后会被 /v1/models 的真实结果覆盖。
const FALLBACK_MODELS = [
  "gpt-4o",
  "gpt-4o-mini",
  "claude-sonnet-4-20250514",
  "gemini-2.5-pro",
  "deepseek-chat",
];

// ---------------------------------------------------------------- HTTP

async function httpJson(url, { method = "GET", token, body, timeout = 15000 } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });

  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { ok: res.ok, status: res.status, json, text };
}

// Sub2API 统一用 {code, message, data} 包一层，这里拆掉
function unwrap(json) {
  if (json && typeof json === "object" && !Array.isArray(json) && "data" in json) {
    return json.data;
  }
  return json;
}

function errText(r) {
  const j = r?.json;
  return (
    j?.message ||
    j?.error?.message ||
    j?.error ||
    (r?.text ? String(r.text).slice(0, 160) : `HTTP ${r?.status ?? "?"}`)
  );
}

// ---------------------------------------------------------------- 面板接口

async function login(panelBase, email, password) {
  const r = await httpJson(`${panelBase}/auth/login`, {
    method: "POST",
    body: { email, password },
  });
  if (!r.ok) return { error: errText(r) };

  const data = unwrap(r.json) ?? {};
  // 开了两步验证时只会给 temp_token，没有 access_token
  if (!data.access_token) {
    if (data.temp_token) {
      return { error: "该账号开启了两步验证（2FA），本插件暂不支持，请改用 API key 方式登录" };
    }
    return { error: "登录响应里没有 access_token" };
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? "",
    user: data.user ?? null,
    expiresIn: data.expires_in ?? null,
  };
}

async function refreshSession(panelBase, refreshToken) {
  if (!refreshToken) return null;
  const r = await httpJson(`${panelBase}/auth/refresh`, {
    method: "POST",
    body: { refresh_token: refreshToken },
  });
  if (!r.ok) return null;
  const data = unwrap(r.json) ?? {};
  return data.access_token ? data : null;
}

async function currentUser(panelBase, token) {
  const r = await httpJson(`${panelBase}/auth/me`, { token });
  if (!r.ok) return null;
  return unwrap(r.json) ?? null;
}

// /keys 是分页接口：GET /keys?page=&page_size= → {items, total, pages}
async function listKeys(panelBase, token) {
  const r = await httpJson(`${panelBase}/keys?page=1&page_size=200`, { token });
  if (!r.ok) return { keys: [], error: errText(r) };
  const data = unwrap(r.json);
  const keys = Array.isArray(data)
    ? data
    : Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.keys)
        ? data.keys
        : [];
  return { keys, total: data?.total ?? keys.length };
}

function keyString(record) {
  if (!record || typeof record !== "object") return "";
  return String(record.key ?? record.api_key ?? record.apiKey ?? record.token ?? "").trim();
}

function keyUsable(record) {
  const k = keyString(record);
  if (!k) return false;
  const status = String(record.status ?? record.state ?? "").toLowerCase();
  if (status && status !== "active" && status !== "enabled" && status !== "normal") return false;
  // 有明确过期时间且已过期就不算
  const exp = record.expires_at ?? record.expired_at ?? null;
  if (exp) {
    const t = Date.parse(exp);
    if (Number.isFinite(t) && t < Date.now()) return false;
  }
  return true;
}

async function listGroups(panelBase, token) {
  const r = await httpJson(`${panelBase}/groups/available`, { token });
  if (!r.ok) return [];
  const data = unwrap(r.json);
  return Array.isArray(data) ? data : [];
}

// POST /keys  body: { name, group_id, ... }
async function createKey(panelBase, token, name, groupId) {
  const body = { name };
  if (Number.isFinite(Number(groupId)) && Number(groupId) > 0) {
    body.group_id = Number(groupId);
  }
  const r = await httpJson(`${panelBase}/keys`, {
    method: "POST",
    token,
    body,
  });
  if (!r.ok) return { error: errText(r) };
  const data = unwrap(r.json) ?? {};
  const key = keyString(data) || keyString(data?.api_key_record);
  if (!key) return { error: "创建成功但响应里没有 key 字段" };
  return { key, record: data };
}

// 找一把能用的 key。
//
// 规则：账号下只要有 key（不局限名字前缀）就复用，绝不因为探测失败而新建。
// 只有账号下一把 key 都没有时才新建一把固定名 magpie-1 的 key，并挂到第一个可用分组。
//
// 注意：面板里可能存在「分组已被删除」的 key —— status 仍是 active，但调用
// 会返回 403 GROUP_DELETED；真探只用于挑一把优先的，探测失败仍复用已有 key。
async function ensureKey(panelBase, apiBase, token, email) {
  const { keys, total } = await listKeys(panelBase, token);

  // 账号下只要有 key 就直接复用，绝不新建。探测 /v1/models 只用来挑一把
  // 优先的；探测失败也照样复用（那把可能只是分组临时不可用），不是「没有 key」。
  const candidates = keys.filter((r) => keyUsable(r));
  if (candidates.length > 0) {
    let chosen = candidates[0];
    for (const record of candidates) {
      const k = keyString(record);
      try {
        const probe = await listModels(apiBase, k);
        if (probe.models.length > 0) { chosen = record; break; }
      } catch {
        // 这把探测失败，试下一把；都不行就用第一把，绝不新建
      }
    }
    return {
      key: keyString(chosen),
      created: false,
      verified: true,
      total: total ?? keys.length,
      name: String(chosen.name ?? ""),
    };
  }

  // 账号下一把 key 都没有 → 新建一把固定名 magpie-1 的 key
  let groupId = null;
  try {
    const groups = await listGroups(panelBase, token);
    const usable = groups.filter(
      (g) => g && (g.status === undefined || g.status === "active"),
    );
    const first = usable[0] ?? groups[0];
    groupId = first ? (first.id ?? first.group_id ?? null) : null;
  } catch {
    groupId = null;
  }

  // 固定名 magpie-1，不用邮箱前缀（避免带个人信息的名字）
  const keyName = "magpie-1";
  const made = await createKey(panelBase, token, keyName, groupId);
  if (made.error) return { error: made.error };

  try {
    const probe = await listModels(apiBase, made.key);
    if (probe.models.length > 0) {
      return {
        key: made.key,
        created: true,
        verified: true,
        total: (total ?? keys.length) + 1,
        name: keyName,
      };
    }
  } catch {
    // 落到下面统一报错
  }

  return {
    key: made.key,
    created: true,
    verified: false,
    name: keyName,
    warning: `已创建 ${keyName}，但未能通过 /v1/models 探测，可能需要在 apikey.casa 面板里给它绑定分组`,
    total: (total ?? keys.length) + 1,
  };
}

// ---------------------------------------------------------------- 网关接口

async function listModels(apiBase, key) {
  const r = await httpJson(`${apiBase}/models`, { token: key });
  if (!r.ok) return { models: [], error: errText(r) };
  const data = unwrap(r.json);
  const arr = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
  const ids = arr
    .map((m) => (typeof m === "string" ? m : (m?.id ?? m?.name)))
    .filter((s) => typeof s === "string" && s.trim())
    .map((s) => s.trim());
  return { models: [...new Set(ids)] };
}

// ---------------------------------------------------------------- 模型条目

function isClaude(id) {
  return /claude|sonnet|opus|haiku|fable/i.test(id);
}

// magpie 的 models 钩子读的是内部形状：能力放 capabilities，发给厂商的名字放 api.id
function modelEntry(id, context = DEFAULT_CONTEXT) {
  return {
    id,
    name: id,
    limit: { context, output: DEFAULT_OUTPUT },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"] },
    variants: {},
    api: { id, npm: isClaude(id) ? "@ai-sdk/anthropic" : "@ai-sdk/openai" },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: false,
      toolcall: true,
      input: { text: true },
      output: { text: true },
    },
  };
}

function buildModelMap(ids, provider = null, limits = {}) {
  provider = withWindows(provider, PROVIDER);
  const out = {};
  for (const id of ids) {
    // magpie 里你设的（单模型或 provider/*）优先；没设时 200K 默认（contexts.mjs）
    const { context } = limitFor(provider, id, id, limits);
    out[id] = modelEntry(id, context);
  }
  return out;
}

// ---------------------------------------------------------------- 插件主体

export const ApikeycasaPlugin = async (input, options) => {
  const baseUrl = String(options?.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
  const panelBase = `${baseUrl}/api/v1`;
  // 插件选项的默认上下文（magpie 的用户设置在 models 钩子里经 provider 读，优先级更高）
  const limits = {
    contextWindow: options?.contextWindow,
    outputWindow: options?.outputWindow,
    contexts: options?.contexts,
  };

  // --- sign-in renewal fix -------------------------------------------------
  // Sub2API rotates refresh tokens on every refresh. Spending one without
  // storing the new pair turns every later renewal into REFRESH_TOKEN_INVALID.
  const persistRefreshed = async (auth, next) => {
    if (!next?.access_token || !auth) return;
    const updated = {
      ...auth,
      metadata: {
        ...(auth?.metadata ?? {}),
        accessToken: next.access_token,
        refreshToken: next.refresh_token || auth?.metadata?.refreshToken || "",
      },
    };
    let last;
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, 100 * i));
      try {
        if (typeof input?.client?.auth?.set === "function") {
          await input.client.auth.set({ path: { id: PROVIDER }, body: updated });
          return;
        }
        if (typeof input?.setAuth === "function") {
          await input.setAuth(updated);
          return;
        }
        if (typeof input?.auth?.set === "function") {
          await input.auth.set({ path: { id: PROVIDER }, body: updated });
          return;
        }
      } catch (e) { last = e; }
    }
    try {
      await input?.client?.app?.log?.({
        body: { service: PROVIDER, level: "error",
          message: `saving renewed panel token: ${last?.message ?? last}` },
      });
    } catch {}
  };

  const isPanelTokenExpired = (token) => {
    try {
      const p = String(token).split(".")[1];
      if (!p) return true;
      const payload = JSON.parse(Buffer.from(p, "base64url").toString());
      return payload.exp ? Date.now() >= payload.exp * 1000 - 60_000 : true;
    } catch { return true; }
  };

  const ensureFreshPanelAuth = async (auth) => {
    const md = auth?.metadata ?? {};
    const access = String(md.accessToken ?? auth?.access ?? auth?.accessToken ?? "").trim();
    const refresh = String(md.refreshToken ?? "").trim();
    if (!access || !refresh || !isPanelTokenExpired(access)) return auth;
    const next = await refreshSession(panelBase, refresh);
    if (!next?.access_token) return auth;
    await persistRefreshed(auth, next);
    return { ...auth, metadata: { ...md,
      accessToken: next.access_token,
      refreshToken: next.refresh_token || refresh } };
  };
  const apiBase = `${baseUrl}/v1`;

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "APIKey.Casa",
        npm: "@ai-sdk/openai",
        api: apiBase,
        models: buildModelMap(FALLBACK_MODELS),
      };
    },

    auth: {
      provider: PROVIDER,

      methods: [
        {
          // apikey.casa 没开 Turnstile / 腾讯验证码 / 阿里云验证码 / TOTP，
          // 可以直接用账号密码换 JWT
          type: "api",
          label: "APIKey.Casa 账号登录（邮箱 + 密码，自动创建 key）",
          prompts: [
            {
              type: "text",
              key: "email",
              message: "APIKey.Casa 登录邮箱（明文输入，方便核对）",
              placeholder: "you@example.com",
            },
            {
              type: "password",
              key: "password",
              message: "APIKey.Casa 登录密码",
              placeholder: "••••••••",
            },
          ],
          async authorize(inputs) {
            const email = String(inputs?.email ?? "").trim();
            const password = String(inputs?.password ?? "");
            if (!email || !password) {
              return { type: "failed", error: "需要填写邮箱和密码" };
            }

            let session;
            try {
              session = await login(panelBase, email, password);
            } catch (err) {
              return { type: "failed", error: `无法连接 APIKey.Casa：${String(err?.message ?? err)}` };
            }
            if (session.error) return { type: "failed", error: session.error };

            const accessToken = session.accessToken;
            const refreshToken = session.refreshToken;

            // 顺手拿一下账号信息，确认令牌可用并取回余额
            let me = null;
            try {
              me = await currentUser(panelBase, accessToken);
            } catch {
              me = null;
            }
            if (!me) {
              return { type: "failed", error: "登录成功但令牌校验失败（/auth/me 未通过）" };
            }

            let keyInfo;
            try {
              keyInfo = await ensureKey(panelBase, apiBase, accessToken, email);
            } catch (err) {
              return { type: "failed", error: `获取 API key 失败：${String(err?.message ?? err)}` };
            }
            if (keyInfo.error) {
              return { type: "failed", error: `获取 API key 失败：${keyInfo.error}` };
            }
            if (keyInfo.verified === false && keyInfo.warning) {
              return { type: "failed", error: keyInfo.warning };
            }

            return {
              type: "success",
              key: keyInfo.key,
              accountId: email,
              metadata: {
                email,
                accessToken,
                refreshToken,
                keyCreated: Boolean(keyInfo.created),
                userId: me?.id ?? null,
              },
            };
          },
        },
        {
          type: "api",
          label: "APIKey.Casa API key",
          placeholder: "sk-…",
        },
      ],

      // 余额 / 用量。Sub2API 的 /auth/me 带余额字段，直接读它。
      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) return { windows: [] };

        let token = String(auth?.metadata?.accessToken ?? "").trim();
        if (!token) return { windows: [] };

        let me = null;
        try {
          me = await currentUser(panelBase, token);
        } catch {
          me = null;
        }

        // 令牌过期就用 refresh_token 续一次
        if (!me && auth?.metadata?.refreshToken) {
          try {
            const next = await refreshSession(panelBase, auth.metadata.refreshToken);
            if (next?.access_token) {
              token = next.access_token;
              me = await currentUser(panelBase, token);
              // one-shot refresh token: persist the rotated pair
              await persistRefreshed(auth, next);
            }
          } catch {
            me = null;
          }
        }
        if (!me) {
          // the panel session is gone and could not be renewed: ask for a
          // fresh sign-in rather than silently showing nothing.
          return { windows: [], error: "登录已过期，请重新登录", signIn: "expired" };
        }

        const windows = [];
        const balance = Number(me.balance ?? me.quota?.remaining ?? me.wallet?.balance);
        const unit = String(me.unit ?? me.quota?.unit ?? "USD");

        if (Number.isFinite(balance)) {
          windows.push({
            name: "余额",
            display: `${balance.toFixed(2)} ${unit}`,
            aside: true,
          });
        }

        const concurrency = Number(me.concurrency);
        if (Number.isFinite(concurrency) && concurrency > 0) {
          windows.push({ name: "并发上限", display: String(concurrency), aside: true });
        }

        const out = { plan: null, windows };
        if (Number.isFinite(balance)) out.balance = `${balance.toFixed(2)} ${unit}`;
        return out;
      },

      // 每日签到。
      //
      // apikey.casa 的签到入口是 /redeem 页面（CharityPanel），走面板 API：
      //   GET  /api/v1/redeem/checkin → { checked_in, reward }
      //   POST /api/v1/redeem/checkin → { checked_in, reward }
      // 鉴权用面板 access_token（和 key 管理同一套 JWT）。按北京时间每天一次，
      // reward<=0 表示站点未开启签到。
      // magpie renews the panel session before the JWT expires and writes
      // the returned sign-in back, so one-shot refresh tokens stay usable.
      refreshLead: 5 * 60 * 1000,
      async refresh(stored) {
        const refreshToken = String(stored?.metadata?.refreshToken ?? stored?.refresh ?? "").trim();
        const signInExpired = () => {
          const e = new Error("登录已过期，请重新登录");
          e.signIn = "expired";
          return e;
        };
        if (!refreshToken) throw signInExpired();
        const r = await httpJson(`${panelBase}/auth/refresh`, {
          method: "POST",
          body: { refresh_token: refreshToken },
        });
        if (!r.ok) {
          // 400/401/403: the refresh token itself is spent -> ask to sign in
          // again. Anything else (network, 5xx) is transient: leave it alone.
          if (r.status === 400 || r.status === 401 || r.status === 403) throw signInExpired();
          return {};
        }
        const data = unwrap(r.json) ?? {};
        if (!data.access_token) return {};
        return {
          ...stored,
          metadata: {
            ...(stored?.metadata ?? {}),
            accessToken: data.access_token,
            refreshToken: data.refresh_token || refreshToken,
          },
        };
      },

      async checkin(getAuth) {
        let auth = await getAuth();
        try { auth = (await ensureFreshPanelAuth(auth)) || auth; } catch {}
        const token = String(
          auth?.metadata?.accessToken ?? auth?.access ?? auth?.accessToken ?? "",
        ).trim();
        if (!token) {
          return { outcome: "failed", message: "未登录，无法签到（先 magpie plugin login apikeycasa）" };
        }

        let status;
        try {
          const r = await httpJson(`${panelBase}/redeem/checkin`, { token });
          if (!r.ok) {
            const em = errText(r);
            if (/expired|过期|401|invalid token/i.test(String(em))) {
              return { outcome: "failed", message: `登录已过期，请重新登录（magpie plugin login ${PROVIDER}）` };
            }
            return { outcome: "failed", message: `读取签到状态失败：${em}` };
          }
          status = unwrap(r.json) ?? {};
        } catch (err) {
          return { outcome: "failed", message: `无法访问签到接口：${String(err?.message ?? err)}` };
        }

        const reward = Number(status.reward);

        if (status.checked_in === true) {
          return {
            outcome: "done",
            message: "今日已签到",
          };
        }

        // reward<=0 表示签到未开启，没必要 POST
        if (Number.isFinite(reward) && reward <= 0) {
          return { outcome: "inactive", message: "APIKey.Casa 当前未开启每日签到" };
        }

        let claimed;
        try {
          const r = await httpJson(`${panelBase}/redeem/checkin`, { method: "POST", token });
          if (!r.ok) {
            const msg = errText(r);
            if (/已签|already|重复/i.test(msg)) {
              return { outcome: "done", message: `今日已签到（${msg}）` };
            }
            return { outcome: "failed", message: `签到失败：${msg}` };
          }
          claimed = unwrap(r.json) ?? {};
        } catch (err) {
          return { outcome: "failed", message: `签到请求失败：${String(err?.message ?? err)}` };
        }

        const amount = Number(claimed.reward);
        return {
          outcome: "claimed",
          ...(Number.isFinite(amount) && amount > 0 ? { credit: amount } : {}),
          message: `签到成功，获得 $${Number.isFinite(amount) ? amount.toFixed(2) : "?"} 额度`,
        };
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const key = String(
          auth?.key ?? auth?.apiKey ?? auth?.metadata?.apiKey ?? "",
        ).trim();
        if (!key) return provider.models;

        try {
          const { models } = await listModels(apiBase, key);
          if (!models.length) return provider.models;
          return buildModelMap(models, provider, limits);
        } catch {
          return provider.models;
        }
      },
    },
  };
};

// magpie 扫描导出时取函数，命名导出和默认导出都给一份，避免加载方式差异
export default ApikeycasaPlugin;

export const _internal = {
  PROVIDER,
  DEFAULT_BASE,
  httpJson,
  unwrap,
  login,
  refreshSession,
  currentUser,
  listKeys,
  keyUsable,
  keyString,
  listGroups,
  createKey,
  ensureKey,
  listModels,
  modelEntry,
  buildModelMap,
};
