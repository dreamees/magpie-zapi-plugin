# Z-API for Magpie

用 Z-API 账号在 Magpie 中选择模型、查看余额、管理 API 和每日签到。模型选择器同时显示模型、API 类别和倍率，例如 `Claude Opus 5.5 · Claude 高智商0.55x · ZAPI`。本项目是独立社区插件。

## 安装与注册

1. 下载预发布条目里的 `.tgz` 安装包并解压。[GitHub Releases](https://github.com/dreamees/magpie-zapi-plugin/releases)
2. 在 Magpie 的「插件 → 添加插件」选择解压后的 `package` 文件夹，或在含 `package.json` 的目录运行 `magpie plugin add .`。
3. 在 Magpie 的「供应商 → Z-API」登录已有账号。新用户可通过维护者的邀请链接注册，也可直接注册。[邀请注册](https://api.zicc.cc/register?aff=S6HWZVHQ8SGP) · [直接注册](https://api.zicc.cc/register)

## 在哪里看余额

| 使用位置 | 查看方式 |
| --- | --- |
| Magpie | 在「供应商 → Z-API」打开账号卡片。多账号各自显示余额。 |
| Claude Code | 运行 `magpie claude statusline on` 后重新打开客户端。已有自定义状态栏时，可在原脚本调用 `magpie statusline zapi-connect`。 |
| Codex CLI | 运行 `magpie codex statusline on` 并重开终端会话。支持状态栏扩展的 CLI 可显示该会话最近通过 Magpie 使用的账号额度。 |
| Codex 桌面应用 | 已连接 Magpie 时，可在聊天中请助手查询当前会话额度。桌面常驻余额栏尚待验证。若返回 `No quota is known.`，可在 Magpie 账号卡片查看账户余额，也可在终端运行 `magpie quota zapi-connect`。 |

## 仓库导航

- 模型筛选、连通性、多账号、签到和开发命令见[使用与开发指南](docs/GUIDE.md)。
- 测试入口、隔离环境和验收方法见[验收步骤](docs/VALIDATION.md)。
- 凭据存储、日志和问题反馈见[安全与隐私](SECURITY.md)。
- 各版本的变更见[更新记录](CHANGELOG.md)。本项目采用 [MIT 许可证](LICENSE)。
