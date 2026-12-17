# 审查版验收

| 入口 | 核对项目 |
| --- | --- |
| `npm test` | 用合成数据验证独立余额、零与缺失值、模型显示名、API 权限、缓存、连通性和签到。 |
| `npm run smoke:accounts` | 启动隔离 Magpie，读取两个合成账号的余额、模型目录、官网样本与 API 开关。 |
| `npm run smoke:magpie` | 在临时配置中加载供应商。也可运行 `node scripts/smoke-magpie.mjs <解包后的插件目录>` 检查实际安装包。 |
| `npm run check:release` | 扫描 Git 文件列表、源码和 npm 发布清单。 |

Claude Code 可运行 `magpie statusline zapi-connect` 核对页脚文本。Codex 可运行 `magpie codex statusline` 检查开关，重新打开 CLI 后用经过 Magpie 的 Z-API 会话核对实际页脚。账户余额来自上次读取的网站数据。官网连通性展示站点样本，实际推理取决于所选账号和线路。


## 长窗口回归

核对两个独立开关，旧版四条记录升级，用户自定义策略，模型输入限制，以及关闭后的剩余记录。隔离 Magpie 测试应同时看到 Opus 5.5、Sonnet 5.5、Fable 5.2 的 1000000 窗口和 Astra 的 872000 窗口。已有用户压缩配置时保持原值。测试使用合成账号和模型目录。

## 生图验收

运行 npm test 验证报价限制、任务恢复、账户和 Key 权限、图片下载、去重、账单过滤和错误脱敏。隔离 Magpie 测试会核对新装是否只给 Codex 注册本机 direct 服务、能否列出五个工具及撤销，已有同名手工配置应原样保留。隔离测试不会提交收费图片。需要实际出图时，应先查目标线路价格，提交一次后重启客户端，再用原任务编号取回，并核对站点用量表。

## Codex 回归

在装有 Magpie 的机器上运行。使用本地 Bun 时可通过环境变量 `MAGPIE_BUN` 指定绝对路径。将 `CODEX_BIN` 指向本机 Codex CLI 后，脚本还会启动隔离的 `app-server`，检查 `model/list` 能否看到 Ultra。未指定时跳过这一步，输出 `codexAppServer: false`。

```sh
node scripts/smoke-magpie.mjs <解包后的插件目录>
node scripts/smoke-accounts.mjs <解包后的插件目录>
node scripts/smoke-accounts.mjs <解包后的插件目录> --existing
```

第一次检查插件原生加载。后两次由测试包装器载入安装包中的插件代码，使用合成账号、内存凭据和模拟上游，核对目录、网关转发、账号归属、开关和模型恢复。测试只连接隔离的本机网关，不执行付费生成。宿主可能需要下载自己的运行时。

- 默认配置应出现 `codexWindow: 872000`、`codexUltra: true`、`codexV2: true`，目录中不应存在 272000 的提前压缩限制。
- `--existing` 验证已有 96000 的其他模型窗口及全局子代理开关保持不变。脚本在临时配置中模拟手工 Max 限制并恢复自动，核对 Codex 重新发现 Ultra。
- 1M 测试核对默认配置下的 1000000 窗口、无 272K 提前压缩限制，以及关闭预设后的原表恢复。已有自定义策略时验证原窗口表保持不变。
- Claude 测试预期 `claudeMessagesToolRoundTrip: true`。本机网关把 Responses 转成 Messages，模拟上游以 SSE 返回工具调用，测试端再回传工具结果并核对最后的文本。测试不需要真实 Key。
- 确认两个账号独立、关闭 API 后相关模型消失、模拟网关收到预期的原始模型和合成 Key。不要在真实用户配置中执行测试用的模型切换。
