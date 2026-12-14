import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Some Magpie hosts pass only catalog fields. Read one snapshot per catalog,
// never write the settings or retain any unrelated provider fields.
export function withWindows(provider, id, root = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')) {
  const live = provider?.contexts;
  if (live && typeof live === 'object' && Object.keys(live).length) return provider;
  try {
    const file = join(root, 'magpie', 'providers.json');
    const saved = JSON.parse(readFileSync(file, 'utf8')).providers?.find(p => p.id === id)?.contexts;
    if (saved && typeof saved === 'object') return { ...provider, contexts: saved };
  } catch { /* No saved settings or a concurrent write: use plugin defaults. */ }
  return provider;
}

// 共用：上下文窗口解析。
//
// 规则（对应 magpie 的 windowIn）：
//   1. 你在 magpie 里给某个模型设的上下文（provider.contexts[模型id]）永远优先，多大都算数
//   2. 其次是「所有模型」的设置（provider.contexts["*"]）
//   3. 都没有 → 插件默认 200K（DEFAULT_CONTEXT）
//
// 插件选项（magpie plugin options）可给默认值，优先级介于 2 和 3 之间：
//   { "contextWindow": 512000, "contexts": { "gpt-6.3-astra": 1000000 }, "outputWindow": 64000 }
//   contextWindow：全部模型的插件默认（不设则 200K）
//   contexts：按真实模型名逐个指定
//   outputWindow：最大输出默认（不设则 32000）
//
// 这样：不设置时列表显示 200K；你一旦在 magpie 界面里设置（单个模型或整站），
// 显示与生效的都是你设置的值，不会再被插件的默认值压回去。

export const DEFAULT_CONTEXT = 200000;
export const DEFAULT_OUTPUT = 32000;

// 读取插件选项里配置的默认上下文（不是 magpie 的用户设置）
export function optionContext(model, limits = {}) {
  limits = limits ?? {};
  const byModel = limits.contexts && typeof limits.contexts === "object" ? limits.contexts : {};
  const configured = byModel[model];
  if (Number.isSafeInteger(configured) && configured > 0) return configured;
  if (Number.isSafeInteger(limits.contextWindow) && limits.contextWindow > 0) return limits.contextWindow;
  return DEFAULT_CONTEXT;
}

// 解析一个模型最终声明的 context：
// magpie 的用户设置（provider.contexts）优先，其次是插件选项，最后 200K。
// provider 是 models 钩子收到的 provider 对象（含 contexts 字段，"*" 与按模型 id）。
// 注意：magpie 里 contexts 的键是**显示模型 id**（用户在界面上看到的名字，如
// "JV-cc-gpt-6.3-astra"），不是上游真实模型名——两个都查，先显示 id。
export function resolveContext(provider, model, displayId, limits = {}) {
  const mine = provider?.contexts && typeof provider.contexts === "object" ? provider.contexts : {};
  const tryKeys = [displayId, model].filter((k) => typeof k === "string" && k);
  for (const key of tryKeys) {
    const v = Number(mine[key]);
    if (Number.isSafeInteger(v) && v > 0) return v;
  }
  const mineAll = Number(mine["*"]);
  if (Number.isSafeInteger(mineAll) && mineAll > 0) return mineAll;
  return optionContext(model, limits);
}

// 解析一个模型最终声明的最大输出。magpie 的用户设置优先，其余回默认。
export function resolveOutput(provider, model, limits = {}) {
  limits = limits ?? {};
  void provider; void model; // magpie 的 output 用户设置走 Provider.Outputs，不在 contexts 里
  if (Number.isSafeInteger(limits.outputWindow) && limits.outputWindow > 0) return limits.outputWindow;
  return DEFAULT_OUTPUT;
}

// 生成 limit 字段。model 为真实模型名（不带前缀），displayId 为 magpie 里显示的模型 id。
export function limitFor(provider, model, displayId, limits = {}) {
  limits = limits ?? {};
  const context = resolveContext(provider, model, displayId, limits);
  const output = resolveOutput(provider, model, limits);
  return { context, output };
}
