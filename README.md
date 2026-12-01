# Z-API for Magpie

用同一个 Z-API 账号在 Magpie 里选模型、查余额和签到，也可以把模型接到 Claude Code 或 Codex。本项目是独立社区插件。下图使用演示账号，余额和奖励均为示例。

## 1. 安装并登录

1. 新用户先点插件里的「立即注册」打开 Z-API 注册链接。已有账号直接进行下一步。[注册 Z-API](https://api.zicc.cc/register?aff=S6HWZVHQ8SGP)
2. 下载 `.tgz` 安装包并解压，在 Magpie 的「插件 → 添加插件」中选择含 `package.json` 的 `package` 文件夹。[下载安装包](https://github.com/dreamees/magpie-zapi-plugin/releases)
3. 打开「供应商 → Z-API」。普通账号选「账号密码登录」；已开启两步验证的账号在同一表单底部填写身份验证器中的 6–8 位动态码。不想在本机输入密码时，选「打开浏览器登录」。

![Magpie 的三种 Z-API 入口：账号密码登录、打开浏览器登录和立即注册](docs/images/login.png)

## 2. 选模型，查余额

登录后，在同一页的「模型」区点「重新获取模型」。插件读取该账号已有 API Key 的模型。如果列表为空，先在 Z-API 网站确认账号下有可用的 Key，再回来刷新。

选模型时先看模型名，再看 API 名或类别与倍率。例如 `Claude Opus 5.5 · Claude 高智商0.55x · ZAPI` 中，`0.55x` 是这条线路的倍率。

![供应商模型区中的线路倍率与重新获取模型按钮](docs/images/models.png)

在 Magpie 的「Agent」页给对应客户端选择 Z-API 模型。账号卡片会显示余额和官网连通性。下图中的 `$12.0000` 属于当前演示账号，绿点是官网监测的线路状态。

![演示账号卡片，含余额与官网连通性](docs/images/account.png)

| 使用位置 | 查看方式 |
| --- | --- |
| Magpie | 在「供应商 → Z-API」打开账号卡片。多账号各自显示余额。 |
| Claude Code | 运行 `magpie claude statusline on` 后重新打开客户端。已有自定义状态栏时，可在原脚本调用 `magpie statusline zapi-connect`。 |
| Codex CLI | 运行 `magpie codex statusline on` 并重开终端会话。支持状态栏扩展的 CLI 可显示该会话最近通过 Magpie 使用的账号额度。 |
| Codex 桌面应用 | 已连接 Magpie 时，可在聊天中请助手查询当前会话额度。桌面常驻余额栏尚待验证。若返回 `No quota is known.`，可在 Magpie 账号卡片查看账户余额，也可在终端运行 `magpie quota zapi-connect`。 |

## 3. 每日签到

打开 Magpie 左侧「用量」，找到 **Z-API** 卡片，点击「自动签到」并保持 Magpie 运行。想立即签到，可点用量页上方的「全部签到」，它会处理当天尚未签到的账号。

每个账号都有自己的结果。看到「今日已签到」和奖励数值即表示该账号今天已完成。若网站要求验证码，请到 Z-API 官网手动完成当天签到。

![用量页的签到行，左侧显示今日已签到和奖励，右侧可开启自动签到](docs/images/checkin.png)

## 更多说明

- 模型筛选、连通性、多账号、签到和开发命令见[使用与开发指南](docs/GUIDE.md)。
- 测试入口、隔离环境和验收方法见[验收步骤](docs/VALIDATION.md)。
- 凭据存储、日志和问题反馈见[安全与隐私](SECURITY.md)。
- 各版本的变更见[更新记录](CHANGELOG.md)。本项目采用 [MIT 许可证](LICENSE)。
