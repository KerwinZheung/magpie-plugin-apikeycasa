# magpie-plugin-apikeycasa

magpie 的 provider 插件，对接 [APIKey.Casa（福利站，apikey.casa）](https://apikey.casa/keys)。这是一个 Sub2API 架构的 OpenAI 兼容网关。

## 功能

- **邮箱密码登录**：用站点账号密码直接换面板 JWT。该站未开启 Turnstile / 腾讯验证码 / 阿里云验证码 / TOTP，可纯 HTTP 登录。
- **自动创建 key 到 magpie**：登录后保证账号下有一把 `magpie-` 前缀的专用 API key。
  - 已有可用的 `magpie-*` key 就**复用，不重建**（并会真探 `/v1/models` 确认 key 确实可用）。
  - 没有才新建一把，并自动挂到第一个可用分组。
  - 不会碰你自己在面板里手动创建的 key。
- **同步模型列表**：登录后用这把 key 拉网关 `/v1/models`，把模型清单交给 magpie。
- **余额显示**：从 `/auth/me` 读取余额和并发上限。

> 说明：apikey.casa 目前**没有每日签到功能**（前端无签到入口、后端无签到接口），因此本插件不提供签到能力。

## 安装

非官方 GitHub 插件，直接安装：

```bash
magpie plugin add github:KerwinZheung/magpie-plugin-apikeycasa
```

然后在 magpie 中登录该 provider：

```bash
magpie plugin login apikeycasa
```

按提示输入邮箱（明文）和密码即可。

也可以在 magpie 的「插件 → 发现 → 非官方插件 / GitHub」里搜索 `apikeycasa` 或 `APIKey.Casa` 找到后安装。

## 验证

```bash
magpie provider test apikeycasa
```

## 工作原理

- 面板 API：`https://apikey.casa/api/v1`
  - `POST /auth/login` → `{ access_token, refresh_token, user }`
  - `GET /auth/me` → 用户信息 / 余额
  - `GET /keys?page=1&page_size=200` → key 列表（分页接口）
  - `POST /keys` body `{ name, group_id }` → 新建 key
  - `GET /groups/available` → 可用分组
- 网关 API：`https://apikey.casa/v1`
  - `GET /v1/models`（Bearer key）→ 模型列表

## 已知限制

- 站点未启用 model-plaza，公开接口拿不到模型清单；兜底使用一组常见模型 ID，登录后会被 `/v1/models` 真实结果覆盖。
- 若面板里残留「分组已删除」的 key（status 仍为 active，但调用返回 `403 GROUP_DELETED`），插件会真探后跳过，不会误用。
- 若账号开启两步验证（2FA），本插件的账号密码登录暂不支持，请改用「API key」方式登录。

## License

MIT
