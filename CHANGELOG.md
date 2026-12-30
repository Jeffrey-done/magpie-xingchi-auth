# Changelog

## 0.1.0 (2026-12-31)

- 首版：改自 magpie-keyruo-auth，适配星驰门禁
  - UA `codex_cli_rs/0.178.0`（0.150.0 被 403）
  - system/developer 提升为 instructions（网关丢弃 input 里的该角色）
  - 剥掉 previous_response_id / conversation（网关不支持续链）
  - 模型列表实时拉取，额度卡解析星驰 `/v1/usage`（balance + daily_usage）
  - 上下文报 1M、输出 128K
