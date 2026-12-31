# Changelog

## 0.1.4 (2026-12-31)

- Windows 下 node 子进程用绝对路径（宿主 PATH 可能没有 node），失败回落 PATH；403/502 写调试日志到临时目录

## 0.1.3 (2026-12-31)

- 代理出口被分组拒/不可达时去代理直连重试（mao 实测代理 403、直连 200）

## 0.1.2 (2026-12-31)

- TLS 指纹门适配：生成请求改走 node 子进程传输（Bun/Schannel 指纹被部分池内账号拒，Node/OpenSSL 放行），node 不可用回落 fetch

## 0.1.1 (2026-12-31)

- 池子轮换兜底：所选模型不在当前分组池内（model_not_found/分组已停用/客户端版本类 403）时，拉实时模型列表改用池内模型重试一次

## 0.1.0 (2026-12-31)

- 首版：改自 magpie-keyruo-auth，适配星驰门禁
  - UA `codex_cli_rs/0.178.0`（0.150.0 被 403）
  - system/developer 提升为 instructions（网关丢弃 input 里的该角色）
  - 剥掉 previous_response_id / conversation（网关不支持续链）
  - 模型列表实时拉取，额度卡解析星驰 `/v1/usage`（balance + daily_usage）
  - 上下文报 1M、输出 128K
