# Pi Workspace：主会话、Side 和子代理的统一设计

状态：P0 技术验证已完成；共享布局与内存 Side 已接入本地插件，Agents / workflow 仍为迁移设计。基线：Pi CLI 1.10.0，Node 22.21.1，tmux 3.8，macOS。现有两个仓库仍独立。

## 1. 产品边界

一个主 Pi 持有一个工作空间。只允许主工作空间之间使用现有的 tmux 客户端切换；不为 Side、Pi worker、嵌套 worker 或 workflow 步骤分配终端。即使没有 tmux，单个工作空间里的 Side 和 worker 也应能工作。没有 tmux 时拒绝会销毁忙工作空间的跨主会话切换。

- 左侧 Sessions：只列主会话，Working → Idle → Closed；不是进程清单。保持现有搜索、命名、切换、手动回收。
- 中间 Main：原生 Pi，唯一主输入框。工具定义、主提示和用户草稿不因为开关侧栏而改变。
- 右侧 Sidebar：每个 Main 只有一个。Side 和 Agents 是两个视图，不是两套布局。右栏隐藏不等于取消任务，切换详情不发送消息。
- Side：首版每个 Main 一个，多轮、内存、无自动回传；隐藏、切走再回来可继续。显式丢弃、退出、reload 后消失，不写历史。不注册子代理、workflow 或新 Side。
- Agents：首版只跑 Pi worker，同一个通用 worker 由任务描述分工。原生 Codex CLI/Claude Code 启动与续跑不在首版范围；旧记录保留可用元数据和已有结果，只读，不猜测历史、不转换 ID。通过 Pi 使用 Codex 模型不受此限制。

## 2. 视觉、输入与注意力

~~~text
 Sessions             │ Main（原生 Pi）                 │ Side    Agents 3           ›
 Working 2            │                                 │ ✳ 数据核验      read   12s
   ✳ 项目 A            │                                 │ ? 方案比较      等待父回复
   ✳ 项目 B            │                                 │ ✓ 回归测试      已结束
 Idle 1               │                                 │ ─────────────────────────
   ○ …                │                                 │ 数据核验 · worker · medium
 Closed …             │                                 │ 任务、消息、折叠工具结果
                      │                                 │ …流式正文…
                      │ › 主草稿                         │ › 给「数据核验」补充指令
~~~

1. 左右栏初始隐藏。空 Main 按 ← 打开左栏；→ 展开最近右视图，有任务优先 Agents，否则 Side，空白 Side 不发请求。/side [问题] 显式聚焦 Side；/subagent 打开列表，带参数沿用启动。已有 Ctrl+Alt+B 可作为右栏入口，不另造命令族。Tab 在右栏非编辑态切视图；编辑器保留文字移动、粘贴、IME、补全。系统弹窗优先于栏、栏优先于自身列表，不能截获别处的输入。
2. 右栏按 ←（空编辑器）回 Main；Esc 先关闭嵌套 UI、再退回任务列表或隐藏右栏。Esc 不终止后台 worker。中断用明确的 Stop；Side 的 Hide 与 Discard 分开，丢弃未完成内容先确认。主输入框 Esc 沿用 Pi。右栏输入框始终写明收件人，完成事件不能改变它。
3. Agents 按创建顺序稳定排列，状态变化不换行；优先显示等待数量而非重排。列表最多约 1/3 高度，详情只显示一个任务；低高度用列表/详情切换。单击或 Enter 选中，列表滚轮不改选择，详情滚轮不改任务；手动上滚暂停追尾，底部提示新输出。选中块含标题、元信息两行；同一渲染时钟绘制全部 Working。隐藏时只显示一行计数，不再有第二个常驻 widget。
4. 主体宽度至少 48 列，左、右初始约 32、40 列，预留分隔线。可拖动并保留偏好。先压缩到最小宽度，不够时隐藏非焦点侧栏，再不足只显示聚焦区，变宽恢复。只设一个布局根、一个编辑器工厂、一个焦点所有者。fullscreen 保留原布局根，regular 保留原子组件树。复用现有分栏的尺寸和接管/释放逻辑，不叠两棵独立 HStack。原型的 120 列是试验断点，不是正式契约。
5. 每个视图单独保存草稿、光标、滚动、追尾与折叠。父会话间只传递现有左栏偏好，右侧绝不跨父共享。子代理启动、结束、有新消息或等待回答时不抢焦点，隐藏时仅更新计数。

## 3. 两个包，一个 UI 所有者

~~~text
pi-session-panel (主进程)                   pi-interactive-subagents (同一主进程)
  布局 / 焦点 / Sessions / Sidebar     ←→   任务表 / 命名 / 消息 / 工作流 / 回传
          │                    Pi events                 │
    Side AgentSession                              RPC stdio × N
    独立内存，按需创建                        一个活动 launch 一个 Pi 进程
~~~

- UI 包：唯一负责 editor、overlay、鼠标、键盘、Markdown、工具摘要、抽屉、主会话跳转与 Sidebar。它不启动或杀死 worker，不读取 worker 的 stdout 或终端。Side 只复用 Pi SDK 和会话显示组件。
- 执行包：唯一负责定义/权限、任务启动、事件归一化、状态、持久化、消息与结果投递。手动委派与 workflow 都使用同一任务表和启动器。保留 subagent、subagent_message、subagent_inspect、subagent_interrupt、subagents_list、workflow、ask_question 的对外语义，去掉描述中 pane、Escape 等旧实现细节。保留 /subagent 入口，改为请求右栏展示，不注册第二份命令。保留已有工作流控制入口，右栏不重写调度器。
- 不新增插件、独立服务或另一个全局 registry。通过 pi.events 暴露一个临时、带版本的进程内接口。原型已实测由两份独立扩展经 pi.events 传递更新。生产连接用 UI 发起 workspace:connect，执行包返回 v1 接口，双方在 session_start 完成后可重试一次，shutdown 注销。不要依赖加载顺序，不把运行对象写进 JSONL。执行包缺失时 Side 和 Sessions 仍可用；无法确定子任务是否活跃时不得破坏性切换。

### 最小接口与归属

~~~ts
// 设计草案，不是 SDK 类型。UI 只读快照，所有写操作回到执行包。
type Target = { parentSessionId: string; childSessionId: string; launchId: string };
interface AgentFeed {
  snapshot(): { revision: number; rows: AgentSummary[]; pending: number };
  subscribe(listener: (event: AgentUpdate) => void): () => void;
  history(target: Target, before?: string): Promise<Page>;
  send(target: Target, text: string, mode: 'steer' | 'followUp' | 'resume'): Promise<Ack>;
  interrupt(target: Target): Promise<Ack>;
  respond(target: Target, requestId: string, answer: Answer): Promise<Ack>;
}
~~~

名称只作显示和用户寻址，childSessionId 跨续跑稳定，launchId 每次启动更换。按钮、异步回包和终止请求在执行时再次核对三元组；嵌套任务附加直接父节点，根工作空间按所属树展示。更新含递增序号，先订阅再取快照，忽略旧事件，缺口重新获取。仅活动详情订阅原文，其他任务只保留摘要、当前流式片段或有界尾部。终态历史从原有会话读取，避免每帧扫描文件或把所有全文放入主上下文。只展示用户可见回答与允许展示的工具信息，不显示隐藏推理、凭据或原始协议。

## 4. Side 的安全分叉

1. 首次提问时同步取当前 leaf 的 getBranch() 快照，不调用主会话的 fork、switchSession 或 setModel。复用同一个 Side 追问，不持续跟随 Main；新建才重新取快照。界面仅展示边界后的消息。
2. 只取活动分支，不带父 session header。维护未配对 toolCall ID 集合，保存最近一个集合为空的合法前缀；并行工具有任一未完成则截掉整批未闭合尾部。生产版还需验证压缩摘要、分支切换、异常中止和自定义消息，遇到无法证明完整的历史不静默拼接。原型直接复制未完成工具时，实际请求出现了虚构的 “No result provided”；截断后消失。流式输出未提交的部分不继承，已经提交的本轮用户问题可以作为参考。
3. SessionManager.inMemory(cwd, {}, entries) 生成新 ID，仅在内存里加入不可见的上下文边界；独立 system prompt 明确父历史仅作参考，不能继续执行父任务。Side 提问作为纯文本，不展开斜杠命令。禁止递归委派、自动注入和主会话 appendEntry。
4. 显式传 model、thinkingLevel、cwd 和 agentDir，使用精简 ResourceLoader、独立设置，不自动加载主插件、技能、MCP、命名与记忆。只读工具与主权限取交集，不能因为 Main 用 codemode 包装工具就绕开限制；交集为空则纯问答。只读工具不等于操作系统沙箱。Side 创建、流式生成、中断和释放各自独立。
5. Pi 1.10.0 的 ctx.modelRegistry 不等同于 SDK 的 modelRuntime。磁盘 provider 在隔离环境验证通过；运行时注册、虚拟路由、订阅认证需分别实测，禁止读取私有 runtime 或无提示换模型。保持 Main 的工具列表、前缀和配置不随视图变化；不承诺 Side 命中同一提示缓存。分叉会产生独立请求和可能的长上下文费用。

## 5. Worker 的执行契约

### 建立与消息

- 独立启动 Pi --mode rpc，stdio 管道，明确 cwd、agentDir、已保存的 loadout、会话文件和模型。清理 TMUX、TMUX_PANE 和父启动标记，按原规则注入当前 launch 的必要字段。禁用主界面、自动命名及 workspace 注册；**必须在 session_start 发布 registry 之前判断角色**。另以主会话枚举过滤子记录作防线。不得默认 -ne 砍掉正常 worker 的工具和 MCP；受限 worker 与 workflow readOnly 继续使用原有白名单、沙箱和禁止嵌套 workflow 规则。
- spawn 前同步预留名称。get_state 就绪并验证会话身份后才发送第一条 prompt。响应 started/queued 表示接收，不是完成；handled 可能根本没有 agent_settled。禁止把用户原文拼成 shell 或把任意斜杠命令当作普通 worker 消息。运行中 steer/follow_up，等待答复用同一进程继续，Done 后用同一 session 文件和新 launchId 恢复。Interrupted 需明确恢复；查看历史不启动任务。
- 只用一个 RPC 传输层。Pi 自带 RpcClient 适合简单命令，但本机公开接口缺少任意 extension_ui_response 写入，且子进程环境默认合并父环境。正式实现优先用受控 spawn + 小型严格 JSONL 适配器；按 LF 分帧、UTF-8 跨块解码、请求 ID 关联、处理写入背压、持续排空 stdout/stderr。主进程绘制节流不得阻塞读流。不要访问 RpcClient 私有字段或并行维护两种发送通道。

### 完成与回传

~~~text
Starting → Running ⇄ Waiting(parent | user | children)
                    ↓
                 Finishing → Done | Failed | Interrupted
                                  ↓ 显式续跑，新 launchId
                               Starting
~~~

- message_update 仅驱动显示，message_end 是单条最终消息；turn_end 和 agent_end 不是最终完成。agent_settled 只表明本轮没有自动继续。遇到待回答、未返回的子任务或已接收消息时不得完成。保留 ask_question 的父级等待语义，不能把等待中的 idle 当 Done。
- 唯一终态判定者是执行包。组合中断意图、aborted、最后一条有效 assistant 的 stopReason、结构化结果校验、进程退出及协议错误。退出 0 不等于成功。未知断流或缺少完成证据归明确失败，不复用上轮摘要。正常结算时先封闭输入，已确认输入必须完成或明确报告未执行；迟到指令明确拒绝或要求 resume，不能静默吞掉或盲目重发。
- 每次 launch 的最终结果只走一条路径：普通 worker 用现有主会话回传；workflow 返回对应步骤的 completion，不再重复 steer。用 launchId 去重；进程崩溃跨重启不声称严格 exactly-once。只读查看不触发模型。多任务同一时刻结束时优先复用 Pi 原生队列，评估是否真的需要批量通知。
- 取消：先标识目标 launch → 取消其待处理对话 → RPC abort → 等待结算/退出。超时只回收已验证的自有进程与其受管后代；不能凭裸 PID 操作。父进程正常退出关闭 stdin，EOF 已验证；崩溃、遗留 shell/MCP、嵌套任务和重启后的工作流接管仍需故障注入验证。

### 两类提问不能混用

- ask_question：worker 问父 Agent；交由现有编排逻辑回复。实测首次 settled 时进程仍存活，答复后才退出。首版迁移可保留现有 .ask / .exit 文件作为过渡证据，但不能重复投递；不能同时走文件 inbox 和 RPC 两条输入通道。
- ask_user：worker 问用户；支持的 select / confirm / input / editor 请求放到对应 Agent 详情，不抢键盘。UI 响应按 launchId + requestId 路由，过期响应丢弃。确认字段是 confirmed，不是 confirm。RPC custom() 无法展示任意原生组件；本机 pi-ask-user 会降级为 select/input，已实测单选。不可支持的审批必须显式中止或拒绝，不能自动同意。

## 6. 最重要的跨插件约束

现有 session-panel 的 hasWorkers() 依赖 tmux 标记，subagents 在 session_shutdown 中清理任务。改为 RPC 后直接移除 tmux 检测会导致“Main 空闲、子任务还在运行”时原地恢复并销毁工作。

正式切换只使用一处判断：可替换 = Main 空闲且无排队、无草稿、无需要保留的 Side、无启动中/运行中/等待中/结算中的 worker 和 workflow、无待交付结果或用户问题。空白未提交 Side 可不创建。只要有要保留的状态，打开历史就沿用已有工作空间并行路径。已有目标只切客户端，不搬窗口。未运行的历史详情不阻止替换。

左栏 Working 应反映工作空间有活跃任务，不等于 Main 可被 Esc 中断。只有子任务或 Side 在忙时，x 导向对应详情，不向空闲的主编辑器发送 Esc，不把整组作为 Idle 退出。工作空间退出、显式 /reload、/new、/resume、fork 等边界需统一预检并提示易失状态；退出事件不可取消时做尽力清理，不承诺拦截所有宿主关闭。仅手动回收主工作空间；worker 完成关进程但保留其往期会话。

## 7. 验证证据与限制

### 可复跑的集成探针

~~~sh
uv run --no-project python scripts/workspace-p0/check.py fullscreen
uv run --no-project python scripts/workspace-p0/check.py regular
~~~

要求 PATH 上有 Pi 1.10.0、Node 和 tmux。临时目录、独立 tmux socket、回环模拟 SSE，无外部模型调用。tmux 只作主 TUI 测试载体。当前探针直接加载正式 Sessions、Side、布局与键盘处理；两个模拟委派的真实 RPC 进程仍由测试扩展创建，经 pi.events 发送摘要到测试 widget，不代表已迁移生产 worker。

| 检验 | 本轮观察 |
|---|---|
| 同时执行 | Main、Side、两名 worker 的 4 个请求同时保持，只有 1 个 pane；worker 不含父历史。 |
| 回传 | 依次放行 B、Side、A，再放行 Main。后续 Main 请求中两个结果各 1 次，未带 Side 提问、回答或边界。不代表只产生 1 次后续调用。 |
| 布局 | 154→81→160 列，两种 TUI 均恢复主/右草稿；关闭后主编辑器可用。复用正式多行编辑器，覆盖隐藏完成、再次提问、清除重建和单独停止 Side。 |
| 权限和身份 | Side 新 ID、无磁盘文件、无自动扩展、推理强度与 Main 一致，实际请求工具为 read 和 ls 的交集。 |

### 单项隔离实验（不包含在上述两条命令中）

| 场景 | 结果 |
|---|---|
| 主流式请求未结束，Side 两轮 | 第二轮拿到第一轮回答；Main 分支未变，恢复后主请求不含 Side。Main abort 时独立 Side 仍完成。 |
| 主工具调用尚未返回 | 直接复制触发 No result provided；裁掉未闭合尾部后不再出现。 |
| RPC 消息 | read 读到临时文件；steer 后 follow_up 均 queued，观察到 3 次 turn_end、1 次 agent_settled。abort 得到 aborted=true。 |
| 两个 RPC 并行 | 都收到 text_delta；一个忙时关闭 stdin 正常退出，另一个继续；按 JSONL 重启后 get_messages 恢复历史并可再问。 |
| 工具与交互 | codemode 返回 42，本地 stdio MCP 返回 MCP_OK；ask_user 单选回包成功；ask_question 等待与续答成功；structured_output 生成预期结果文件。均为分别加载的真实工具，不等于全量扩展兼容。 |
| 失败路径 | 模拟 HTTP 400：assistant.stopReason=error，agent_settled.aborted=false，进程仍退出 0；旧 .exit 记录 error。显式加载现有面板的 RPC worker 会产生一条错误 registry 记录。 |
| 现有 workflow | 旧版控制、提问、启动取消、会话生命周期和接线测试 22 项通过。未把完整 workflow 引擎接到新传输，不能视为 RPC 迁移已通过。 |

### 迁移顺序与上线门槛

1. 统一布局及只读 AgentFeed。先用假事件验证键盘/鼠标/窄屏、IME、草稿与滚动；不更改工具契约。涉及 session-panel 的 sidebar.ts、editor.ts、index.ts，以及工作空间忙状态预检。
2. 接入真实 Side。补测长历史、压缩、并行工具、取消、动态模型和缓存。使用真实 Magpie 前单独确认费用和数据范围。没有可用授权时显示错误，不能无声换用付费模型。
3. 切换 Pi worker：替换 subagents/index.ts 的 launch/watch/interrupt/focus，拆开 subagent-done.ts 的等待与旧终端逻辑。先验消息与退出竞态、失败重试、嵌套、角色隔离、旧记录恢复、父进程被杀、工具进程回收。验证原生 CLI 历史只读路径。
4. workflow 复用同一启动器。替换 wiring.ts 的 isMuxAvailable、closeSurface 和 ownership/reap，保留 journal、锁、沙箱、预算、重放和结构化校验。跑真实工作流的成功、等待、失败、取消、恢复与越权拒绝，不能用单次工具成功代替。
5. 验收后删除旧 Pi worker 的 tmux 布局、终端注入、sentinel、pane guardian 和独立 widget。只保留主工作空间 tmux 视图切换。使用提交边界回滚，不长期并存两个 worker 后端。两包按版本一起发布，不能在运行中强行更新工作树。

参考：[Codex 0.177.1 Sidebar](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/tui/src/app/sidebar.rs)、[子代理视图](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/tui/src/app/sidebar_subagents.rs)、[Side 边界](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/context-fragments/src/side_conversation.rs)。Pi 以安装版本 docs/sdk.md、docs/tui.md、docs/rpc*.md、docs/json.md 与 dist 声明和实测为准；仓库开发依赖 1.4.0 与安装版本有差异，不能只依赖本地类型检查。
