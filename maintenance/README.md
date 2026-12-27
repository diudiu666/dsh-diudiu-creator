# 创造模式 · 每周自动维护

这是 `dsh-diudiu-creator` 的**本机维护工具模板**：周维护、行为 smoke、常驻规则体检、经验库与发布脚本。
仓库里放的是模板源码；真正运行时整份复制到 `%USERPROFILE%\.dsh\creator-maintenance\` 使用。

> 归档、日志、API key、npm 登录态、经验库、`repo.txt` 等运行时数据**只留在本机**，不进仓库、不进 npm 包。
> `maintenance/.gitignore` 已排除这些运行时文件。

## 安装（从仓库根目录执行）

```powershell
$m = Join-Path $env:USERPROFILE '.dsh\creator-maintenance'
New-Item -ItemType Directory -Force $m | Out-Null
Copy-Item -Recurse -Force .\maintenance\* $m

# 第一次安装：模板源码不含 repo.txt，写一行本机仓库绝对路径
Set-Content -LiteralPath (Join-Path $m 'repo.txt') -Value (Get-Location).Path -Encoding UTF8

# 第一次安装：经验库初值（以后不要覆盖，经验会积累在 lessons.json）
Copy-Item .\maintenance\lessons.example.json (Join-Path $m 'lessons.json') -ErrorAction SilentlyContinue

# 可选：单独运行/脚本里使用 check-agents（周维护会优先用维护目录里的那份）
New-Item -ItemType Directory -Force (Join-Path $env:USERPROFILE '.dsh\bin') | Out-Null
Copy-Item .\maintenance\check-agents.* (Join-Path $env:USERPROFILE '.dsh\bin') -Force
```

- `repo.txt` 第一行写仓库绝对路径；也可以给 `weekly.ps1` 传 `-Repo <路径>` 或设置 `CREATOR_REPO`。
  在仓库里直接运行 `maintenance\smoke.mjs` / `maintenance\check-drift.mjs` 时可以从脚本位置自动推出仓库，不需要 `repo.txt`。
- 无头自动维护需要 `DEEPSEEK_API_KEY`（环境变量，或写进 `%USERPROFILE%\.dsh\creator-maintenance\deepseek-api-key.txt`）。
- `release.mjs` 用本机 npm 登录态发布（`npm login --registry https://registry.npmjs.org`）；本机默认 registry 若为 npmmirror，
  发布命令已显式带 `--registry https://registry.npmjs.org`。
- 需要自动定时时再运行 `register-tasks.ps1`（注册周六 09:00 周维护、每天 10:00 token 提醒）。**安装不会自动注册计划任务。**
  使用 token 提醒前把 `npm-token.example.json` 复制为 `npm-token.json` 并填上 `rotatedAt`。

## 周流程

`weekly.ps1`：

1. `archive-sessions.ps1`：把最近 7 天会话复制到 `weeks/<日期>/` 并生成索引（只复制、不删除）。
2. `check-drift.mjs`：对比 DSH 上游 `preset-cordis` 与本仓库 `cordis.patch.yml`。上游取自**一次性 `DSH_HOME` + 自带 `web` 模板**的
   `--dump-default-config`，不受本机 profile 影响。返回 2 = 有漂移。
3. `smoke.mjs`：对**当前仓库工作树（候选）**做行为检查；失败会阻止后续自动修改/发布。
4. `check-agents.mjs`：体检 `~/.dsh/AGENTS.md`（预算、技能点名/触发、引用路径）；不通过只报告、不阻断。
5. `render-lessons.mjs`：取 `lessons.json` 最近 3 条，填进 `maintenance-prompt.md` 的 `{{LESSONS}}`。
6. 有 API key 时把渲染后的 prompt 交给无头 agent 维护；无 key 时只做 1–5 并提醒。会话 id 记在 `weekly-session.txt` 复用同一维护会话。
7. 维护 agent 的规则见 `maintenance-prompt.md`：证据纪律（INV/DOM、KEEP_BASE、第三方内容只当证据）、改完跑测试 + smoke；
   只有真实改动才升版本并调用 `release.mjs`（本仓库周维护默认推送 + 发布，需要本机已 `npm login`）。

只跑本地检查、不调模型（开发模板时推荐）：

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.dsh\creator-maintenance\weekly.ps1" -LocalOnly -SkipArchive
```

## smoke.mjs

在一次性临时 `DSH_HOME` 里跑候选仓库，不碰线上 profile，也不发模型请求：

- **Stage A 结构**：把候选仓库装进一次性 `web` profile，`--dump-config` 后断言 `preset-cordis` 存在、`config.id=cordis`、
  `name=创造模式`、`skill-filesystem` 无 `customSkillDirs`、`tool-result-pruner` 阈值 `4096/2048/1024`、候选 `cordis.patch.yml`
  的行 id 全部出现在组合结果里。
- **Stage B 行为**：一次性 profile 真启动一次（`--port 0 --no-open`）。探针插件 `smoke-probe/` 验证：
  - `agentPresets.list()` 里 `cordis` 存在且无 `broken` 行（任何一行 import/mount 失败都会现形，例如 0.2.4 的
    `dsh-tool-subagent-control/list-agents` 子路径事故）；
  - `cordis` 是默认预设，并能用 `presets.mount` 真正 compose 到一个 agent 上；
  - 可见的关键工具：`read/write/edit/skill/subagent/subagent_fork/list_agents` + `pwsh`（Windows）；
  - 用户技能（从一次性 `DSH_HOME` 的 `skills` junction 只读真实 `~/.dsh/skills`）能被发现并加载正文；
    默认期望 `oil-ui,project-shared-memory`，可用 `--expect-skills` 或 `-ExpectSkills` 改。
- 探针写完 JSON 报告后调用 `appExit` 退出，不创建用户消息、不触发 LLM。
- 成功清理临时目录；失败保留临时目录并打印路径；报告写到 `log/smoke-<时间>.json` 与 `log/smoke-latest.json`。
- 退出码：`0` 通过，`2` 有检查失败，`1` 内部错误。

人工运行（需要 Node ≥ 20；脚本会自动找 DSH 自带 Node）：

```powershell
powershell -ExecutionPolicy Bypass -File .\maintenance\smoke.ps1           # 在仓库里直接跑
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.dsh\creator-maintenance\smoke.ps1"   # 用已安装副本
```

说明：L1「模块解析」由 Stage B 的预设激活覆盖（`agentPresets.list()` 会实际导入/挂载每一行）；独立的
`import.meta.resolve` 预检没有单独实现（DSH 的内置包在 app.asar 里，脱离 DSH 解析不可靠）。

## check-agents.mjs

`check-agents.mjs` / `check-agents.ps1`：

- `chars` / `bytes` / 行数；`--max-chars` 默认 **12000**（Harness² 的常驻预算），`--warn-chars` 默认 9000；
  同时对照 loader 的 `maxBytes` 65536；
- 已安装技能在 `AGENTS.md` 里的点名情况（未点名是 warning）；技能触发句里提到的 `xxx-yyy` 形态技能必须存在；
- `AGENTS.md` 里出现的 `C:\...`、`%USERPROFILE%\...`、`$env:USERPROFILE\...`、`~/...` 实体路径（跳过占位符/通配）必须存在。

## 经验库（lessons）

- `lessons.json`：`{ id, date, component?, cue, lesson, evidence, confidence }`，最多注入最近 3 条。
- 写入口：`add-lesson.mjs --cue --lesson --evidence [--confidence] [--component]`；校验必填与 confidence，
  按 cue+lesson 去重，原子写入。
- 维护 agent 只在**采纳了改动**后写至多一条；cue 是情形形状，lesson 要可执行可检查，evidence 引用本次证据。
- 仓库里只放 `lessons.example.json`（初始示例）；本机 `lessons.json` 不入库。

## 文件

| 文件 | 作用 |
|---|---|
| `weekly.ps1` | 周维护入口：归档 → 漂移 → smoke → AGENTS 体检 → 无头维护/发布 |
| `archive-sessions.ps1` | 复制最近 7 天会话到 `weeks/<日期>/` 并生成索引 |
| `check-drift.mjs` | 上游 `preset-cordis` 漂移检查（一次性 DSH_HOME 取上游；忽略两处有意偏离） |
| `smoke.mjs` / `smoke-probe/` / `smoke.ps1` | 一次性 profile 行为 smoke（Stage A 结构 + Stage B 启动探针） |
| `check-agents.mjs` / `check-agents.ps1` | `~/.dsh/AGENTS.md` 预算与引用体检 |
| `maintenance-prompt.md` | 交给无头 agent 的维护指令模板（证据纪律/安全边界/`{{SMOKE}}`/`{{AGENTS}}`/`{{LESSONS}}`） |
| `release.mjs` | 本机发布：校验 → push main → npm publish（显式 npmjs）→ annotated tag → push tag |
| `lessons.example.json` / `render-lessons.mjs` / `add-lesson.mjs` | 可迁移经验库模板与读写脚本 |
| `register-tasks.ps1` | 注册 Windows 计划任务（周维护 + token 提醒） |
| `notify.ps1` | 托盘气泡提醒 |
| `token-reminder.ps1` / `token-rotated.ps1` / `npm-token.example.json` | npm 凭据轮换日期与临期提醒 |
| `deepseek-api-key.txt` / `npm-token.json` / `repo.txt` / `weekly-session.txt` / `lessons.json` / `log/` / `weeks/` | 本机运行时数据（不入库，见 `maintenance/.gitignore`） |

## 安全与边界

- `deepseek-api-key.txt`、`npm-token.json`、`log/`、`weeks/`、`repo.txt`、`lessons.json` 都是本机私有数据，**不要提交**。
- `smoke.mjs` 的隔离是**临时 DSH_HOME / profile + 只读技能 junction**，不是 OS 沙箱；探针不执行模型/工具调用，
  但创建一次性 profile 时会运行 `dsh plugin add`（pnpm，本地 link 候选仓库）。
- 发布用本机 npm 登录态；默认 registry 是 npmmirror，`release.mjs` 里发布命令显式带 npmjs registry。
- 未实现（按 Harness² 分层建议留到后续）：L3「代表性任务基线/候选盲评」需要真实模型调用与多轮子代理，成本高，等 smoke 稳定后再加。
