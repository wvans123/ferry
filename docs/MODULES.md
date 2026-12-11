# 模块

Ferry 按模块开发：每个功能是一个模块，加的时候只动这个模块，不想要了整个拿掉，别的模块不受影响。这份文档写模块长什么样，以及现在有哪些模块。

## 一个模块包括什么

| 部分 | 客户端模块 | 服务端模块 |
|---|---|---|
| 代码 | `client/lib/<名字>.mjs`，导出 `create<名字>(cfg)`，返回一个 pi 扩展（注册工具、命令、事件） | `server/ferry_server/<名字>.py`，逻辑加一个挂载函数（新模块用 `mount(app, cfg, ...)`），自己注册自己的接口 |
| 接入 | `client/bin/ferry.mjs` 的 `extensionFactories` 里一行 | `app.py` 末尾一行挂载调用（`<名字>.mount(...)`；`admin.py` 为 `mount_admin`，`resources.py` 为 `mount_resources`） |
| 设置 | 写在 `client/lib/config.mjs` 的 `DEFAULTS` 和 `SETTINGS` 里；能关的给一个开关 | 写在 `config.py` 的 `Config` 里；管理页上要改的，在 `admin.py` / `admin.html` 加一块 |
| 测试 | `client/test/<名字>.test.mjs` | `server/tests/test_<名字>.py` |
| 端到端 | 用户能看到的行为，在 `selftest/run.py` 加一项检查（下一个空着的 F 编号），列进 GOAL.md；本地用 `--only F编号` 只跑它 | 同左 |
| 文档 | `docs/USAGE.md` 里一节 | `docs/SERVER.md` 里一节 |

规矩：

- 模块之间不互相调用内部函数。要共享的东西放进 `cfg`，或者通过 pi 的事件；公用的小工具（读设置、发请求头）放在 `config.mjs`。
- 模块自己的工作文件放在 FERRY_HOME 下它自己的文件夹，启动时用 `config.mjs` 的 `cleanOldFiles` 删掉 7 天没改过的。
- 能用命令行工具加一份技能说明（`SKILL.md`）解决的，就不要写成新工具：agent 用 bash 调用，Ferry 只负责把程序带上、把设置（代理、证书、浏览器路径）传进去。浏览器模块就是这样：程序放进 pi 的 bin 文件夹（每条命令的 PATH 上都有），技能只在浏览器打开时列出。Claude Code 和 Cursor 都是这么接外部能力的，也不会让每次请求多带一堆工具定义。
- 删一个模块：删它的代码、接入的那一行、它的设置、测试、F 检查和文档那一节，在 AGENTS.md 的"故意删掉的"表里记一行原因。

## 现在的模块

核心模块（不能关）：

| 模块 | 做什么 | 代码 | 自测 |
|---|---|---|---|
| 增量同步 | 只传新增的消息，每个请求 ≤ 1 MB，服务端拼回完整对话 | `client/lib/sync.mjs`、`server/ferry_server/store.py`、`app.py` | F1–F5、F14、F17、F26、F47 |
| 模型接入 | 选模型、几家服务商分配和切换、限流和冷却、Claude 原生接口、Responses 接口、费用；客户端只认服务端模型清单 | `client/lib/server-models.mjs`、`server/ferry_server/pool.py`、`presets.py`、`responses.py`、`usage.py`、`config.py` | F12、F25、F40、F60、`server-models.test.mjs` |
| 上下文 | 服务端写摘要、请求封顶、按模型上下文长度 | `server/ferry_server/fit.py`、`prompt.py`；`client/lib/commands.mjs`（`/context`）、`compact.mjs`（压缩失败两次就停、压缩后的提示）、`config.mjs`（压缩线） | F5、F21、F43、F48、F81、F82 |
| 提示词 | Ferry 自己的系统提示（客户端 `AGENTS.md`）；服务端纯中转，不插入规则文本 | `client/lib/prompt.mjs`、`server/ferry_server/prompt.py`（仅参数适配与缓存标记） | F9、F33、F63 |
| 权限 | 四种模式、agent 提议进出计划模式（`switch_mode`）、规则、危险命令、禁止目录 | `client/lib/permissions.mjs`、`guard.mjs` | F15、F32、F90 |
| 网络 | 公司代理、证书、网关确认页；干活中途网关要确认时暂停等待（`gatewayWaitMinutes`），推一次手机 | `client/lib/config.mjs`、`gateway.mjs` | F16、F27、F37、F62、F111 |
| 终端界面 | 斜杠命令、插话、标题、头部 | `client/lib/commands.mjs`、`steer.mjs`、`title.mjs`、`brand.mjs`、`trim.mjs` | F38、F53 |
| 安装和更新 | 离线安装包、小更新包、`ferry update`（也升级本机服务端）、fd 和 rg | `client/lib/setup.mjs`、`toolbins.mjs` | F22、F24 |
| 管理页 | 服务端的本机网页 | `server/ferry_server/admin.py`、`admin.html` | 服务端单元测试 |
| 设备 | 每台电脑一个令牌 | `server/ferry_server/devices.py` | F55 |
| 公用辅助 | 外部文本 `<external>` 标记（供 `web.mjs`、`office.mjs`）、120 列提示词断行还原（供 `goal.mjs`、`memory.mjs`） | `client/lib/external.mjs`、`text.mjs` | `external.test.mjs` |

功能模块：

| 模块 | 做什么 | 代码 | 开关 | 自测 |
|---|---|---|---|---|
| 记忆 | 本机项目与个人记忆（`memory` 工具支持 `type` 分类、`tags` 标签与全文 `search`，以及 `/memory` 手工记录与 `/memory search` 检索） | `client/lib/memory.mjs` | `memory` | F28、F78、F88、F105、`memory.test.mjs` |
| 子 agent | `task`、`task_batch`；内置 explore、research（上网调研）、review（对照要求检查交付物）、general；支持服务端 `[routing] subagent` 指定子 agent 模型，explore / research 跑满 24 步自动提醒收敛总结；`task` 的 `resume` 追问做完的子 agent（保留最近 5 个）；导出 `validateJsonSchema`、`createGitWorktree`，并在 `cfg` 上挂 `openAgentSession`、`runStructuredAgent` 供工作流与多代理复用 | `client/lib/subagent.mjs` | `subagents`、`maxParallel`；管理页“子 agent 用”或 `agents/<名字>.md` 换模型 | F29、F49、F89、F91、F115 |
| 工作流 | `/run-workflow` 与 `run_workflow` 工具：纯标准库 Python 3 异步脚本（顶层 `await`）经本机 JSON-RPC 桥调度隔离 agent，提供 `agent`、`parallel`、`pipeline`、`trajectory`、`call_tool`（受权限策略检查的只读本地工具）、`phase`、`log` 与严格 `finish` JSON Schema 校验；支持 `.ferry/workflows/*.py` 沉淀复用 | `client/lib/workflow.mjs`、`workflow_runner.py`、`client/skills/workflow/` | `subagents`、`maxParallel` | F130、`workflow.test.mjs` |
| Swarm 协作 | `/swarm`：持久化 `board.jsonl` + `members.json` 共享留言板、角色化命名 worker（`author`/`verifier`/`explorer`/`researcher` 及自定义 `.ferry/agents/*.md`，`verifier` 硬拦截写工具）、`fork` 热上下文继承、按 `@name`/`@prefix`/`@all`/`@#channel` 零成本按需唤醒、可选 `git worktree` 隔离、配额错误识别与 `/swarm inspect`、确定性死锁检测；非 `/swarm` 时工具隐藏零开销 | `client/lib/swarm.mjs`、`client/skills/swarm/` | `subagents`、`maxParallel` | F130、`swarm.test.mjs` |
| 深度证伪 | `/boost`：面向单个疑难问题的「假设与基线检查 → 实现 ↔ 全新上下文独立证伪者（`thinking=high`）」对抗闭环 + 确定性回归棘轮；非 `/boost` 时工具隐藏零开销 | `client/lib/boost.mjs`、`client/skills/boost/` | `boostMaxRounds`、`subagents` | F130、`boost.test.mjs` |
| 长周期里程碑 | `/teamwork`：前置访谈落盘 `.ferry/teamwork/<slug>/BRIEF.md` 与 `MILESTONES.json`、按依赖 DAG 分里程碑推进（可组合 direct/swarm/workflow/boost）、每阶段独立 Audit Gate 验收，支持重启后 `/teamwork resume` | `client/lib/teamwork.mjs`、`client/skills/teamwork/` | `subagents` | F130、`teamwork.test.mjs` |
| 工具输出 | 待办（12 次工具调用没更新就提醒）、命令输出去噪、长输出存文件、旧输出和旧的长写入成批省略、连续单个小查看的提醒、`history_search`、`past_conversations` | `client/lib/tools.mjs` | `bigOutputBytes`、`trimOldOutputs`、`batchNudge` | F30、F31、F46、F48、F92、F96 |
| /goal | 一直做到完成；先定完成标准，中途改的要求记下，按标准验收；报完成后由没看过过程的 `review` 子 agent 复核（最多两轮，起不来就照旧）；一轮出错后等 30 秒、2 分钟、5 分钟重试，三次不行就暂停并推手机 | `client/lib/goal.mjs`；复核通过 `subagent.mjs` 放在 `cfg.runSubagent` 里的入口 | `goalMaxTurns`、`goalBudget`、`goalReview` | F41、F95、F97、F129 |
| 后台任务 | `job_start` 等；任务结束时 agent 马上拿到结果，停下了就自己接着干；`job_start` 带 `watch` 时脚本每打印一行 agent 就收到（Claude Code 的 Monitor）；`/tasks` 和 Running 一行显示子 agent 正在做的步骤，能看过程记录的最后一屏 | `client/lib/jobs.mjs` | `wakeOnJobEnd` | F42、F86、F125、单元测试 |
| /loop | 每隔一段时间把一句提示作为 Ferry 的消息送给 agent：空闲就开一轮，忙就等做完，上一次没做完就跳过；只在这个窗口里，24 小时自停 | `client/lib/loop.mjs` | — | F125、单元测试 |
| 回退 | `/rewind` | `client/lib/checkpoint.mjs` | — | F38 |
| 钩子 | 改完文件后自动跑检查 | `client/lib/hooks.mjs` | 有 `hooks.json` 才生效 | F39 |
| 提问与对齐 | `ask_user` 集中提问对齐；内置 `grill` 技能与 `/grill` 命令，动工前先读文件再追问敲定项目结构与范围 | `client/lib/ask.mjs`、`commands.mjs`、`client/skills/grill/` | — | F65 |
| 联网 | `web_fetch`、`web_search`、网站黑名单 | `client/lib/web.mjs` | `web`、`blockedSites` | F35、F57、F64 |
| 搜索和读网页 | `web_search` 经服务端搜：几家同时查（Exa 免费搜索、DeepSeek、填了 Key 的 Tavily / Brave / 博查、可选模型自带的搜索），合并去重，摘出前几页的相关段落，缓存 10 分钟；`web_fetch` 带问题时由服务端的模型读 | `server/ferry_server/search.py`；客户端在 `web.mjs`；评测 `evals/search_eval.py` | 管理页 → 设置 → 网页搜索；选"不用服务端搜索"就读 Bing 的结果页 | F66、F67、F98–F100 |
| 浏览器 | agent 用 agent-browser 命令操作本机 Edge / Chrome | `client/lib/browser.mjs`、`client/browser-skill/` | `browser`、`browserHeadless`、`browserPath` | F36 |
| MCP | 用户和项目的 MCP 服务器 | `client/lib/mcp.mjs` | 有配置才生效 | F44、F45 |
| Office | 读写 Word、Excel、PowerPoint、PDF（支持 `outline` 目录大纲、`section` 按章节精读、`pages` 指定页/幻灯片）；读旧版 .doc/.xls/.ppt；整个文件夹转成文本；Word 按修订方式改文字、插入删除段落、填空单元格、加批注、接受拒绝修订，保存前检查并返回改动行预览 | `client/lib/office.mjs`、`wordedit.mjs`、`client/skills/office/`、`client/skills/review/`（review 子 agent 的检查清单） | `officeAuthor` | F50、F75–F77、F101–F104 |
| 分块上传和重试 | 默认每块 128 KiB（上限 512 KiB）；被网关 403/413 或大包连接重置挡下时重发并减半；`/resume` 恢复会话直接复用服务端已有前缀和工具定义；子 agent 不因一次失败而停 | `client/lib/upload.mjs`、`sync.mjs` | `chunkBytes` | F80 |
| 隐藏模型名 | 右下角不显示模型名 | `client/lib/footer.mjs` | `showModel` | 单元测试 |
| 图片 | 读图前缩小到 1280px / 约 120 KB base64，保留 4 步（`imageSteps`）后退化为占位说明；`image_create` 画图 | `client/lib/pictures.mjs`、`image.mjs`、`server/ferry_server/images.py` | `keepImages`、`imageSteps`；服务端选了画图模型才有 | F59 |
| 通知 | 响铃、Windows 通知、Bark 推手机 | `client/lib/phone.mjs`、`server/ferry_server/notify.py` | `notify`、`phoneNotify` | F52 |
| 手机上答 | 确认框和 `ask_user` 的问题放进服务端的收件箱，Bark 通知带一个只管这一项的链接，手机页面上批准、拒绝或回答；谁先答算谁的 | `client/lib/remote.mjs`、`server/ferry_server/remote.py`；接入在 `guard.mjs`、`ask.mjs` | `phoneRemote`；服务端要有 Bark 和外网地址 | F113、F114 |
| 手机控制台 | 开着终端的 ferry 在同一个收件箱里是一个会话：传小份状态（目标、待办、最近几步），长连接取手机的命令（插话、暂停或继续目标、空闲时派新活）；`/phone` 推链接，`/phone off` 作废；这个会话的通知都带控制台链接 | `client/lib/console.mjs`、`server/ferry_server/remote.py`；`goal.mjs` 的 `cfg.goalNow`，`phone.mjs`、`heartbeat.mjs`、`watchdog.py` 带会话编号 | `phoneRemote`、`remoteTasks` | F116–F119 |
| 看门狗 | 干活时每 5 分钟告诉服务端还在跑；跑到一半 15 分钟没消息（网关要确认、睡眠、断网、ferry 退出），服务端自己推手机，又连上时再推一条 | `client/lib/heartbeat.mjs`、`server/ferry_server/watchdog.py` | 客户端 `phoneNotify`；服务端 `stall_minutes`（0 关），要设了 Bark | F112 |
| 旁问、顾问、回顾 | `advisor` 工具、`/btw`、长请求做完的一句话回顾，共用服务端一个接口；`review` 子 agent 和交付质量提示在 `subagent.mjs`、`prompt.mjs` | `client/lib/side.mjs`、`server/ferry_server/side.py`；`sync.mjs` 里 `cfg.side` 记着对话的服务端副本 | `advisor`、`recap`；服务端管理页的顾问模型 | F83–F85 |
| Skill 同步 | `/sync`（及 `/skills install` / `upload`、`project_resources`）按账户整包同步带 `SKILL.md` 的 skill 目录（含 `scripts/`、参考文件和模板），默认同步到全局 `~/.ferry/skills`、也可选择当前项目 `.ferry/skills`，分包上传、冲突保护、历史版本恢复；内置 `skill-creator` 技能辅助编写与校验 Skill；服务端管理页可直接编辑 | `client/lib/resources.mjs`、`client/skills/skill-creator/`、`server/ferry_server/resources.py`、`admin.py`、`admin.html` | — | 单元测试 |
| 交互弹窗 | 所有确认框、选择框与多行输入框贴合终端高度（按钮底部常驻，长命令或文件清单在框内用 `←`/`→`、`PgUp`/`PgDn` 或滚轮翻页，支持 `1-9` 快选、多选与鼠标点击） | `client/lib/dialog.mjs`；全局接管 `ctx.ui.select` 与 `ctx.ui.input`（`FerryInputDialog`） | — | `dialog.test.mjs`、F38 |
| 问题报告 | `/report` 经服务端发 GitHub issue | `client/lib/report.mjs`、`server/ferry_server/report.py` | 服务端设了令牌才发到 GitHub | 单元测试 |

`report.py`、`search.py`、`side.py`、`remote.py`、`watchdog.py` 在 `app.py` 末尾按 `mount()` 接入，`resources.py` 用 `mount_resources()`、`admin.py` 用 `mount_admin()`；对话同步与纯上下文中转转发接口留在 `app.py` 里。
