# Working 时切换会话：可行性实验（非架构决定）

2026-12-13，Mac mini，Pi 1.10.0，tmux 3.8。以下是方案比较，未采用 swap-pane / swap-window。最终实现见 [并行工作空间](../../README.md#并行工作空间)。

## 复现实验及观察

用独立 tmux socket、临时 agent 目录、两个测试 JSONL 和不同 cwd。Pi 加载本插件，禁用其他扩展/工具，使用本机回环地址上的 OpenAI 兼容测试端点。先发一段 SSE，收到测试信号后才发送末段和结束事件。未调用外部模型。

1. **已有目标**：真实 tmux control client 连接 front。A 收到首段、登记 Working 后，按空输入框左键、Down、Enter 选中另一 tmux session 的 Idle B。现有插件将客户端切到 B，A 仍为 Working，随后完成。此路径不是原地替换，也不保证 B 已展开面板。
2. **历史目标**：A 正在输出，留有未提交草稿。用独立的 detached session parking 启动 Pi B 恢复历史文件，等 B 就绪。外部测试脚本执行 `swap-pane -d -s %B -t %A`，B 在 front 接受 /name。放行 A 后检查 Working → Idle、仅 A 的 JSONL 有末段、只有一次 HTTP 请求。换回后 A 的 PID、草稿、左栏与布局保留。左右相邻的测试占位 pane 也留在 front；该占位不是独立面板程序。
3. **父子布局**：模拟右侧标有 @pi_subagent 的子 pane。仅交换主 pane 会把子 pane 留给 B。改用 `swap-window -d -s %B -t %A`，父子一起移入 parking，换回布局恢复。另用 control client 确认 front:1 不变，底层 window ID 从 @0 变为 @1。
4. 两种交换均在 fullscreen 和 regular 下通过。四次精简启动到出现目标会话文字约 252–261 ms，单次交换命令含启动 tmux 客户端约 4.9–6.1 ms。仅为小样本，不代表加载全部插件和长历史后的耗时。没有验证真实子代理完整生命周期、多客户端争用、交互确认、目标启动失败及崩溃恢复。

## 实际采用的路径

仅切换指定客户端。另一次隔离验证中，A 流式输出期间从面板打开 Closed B，插件创建 detached session；B 也开始生成后，列表显示 Working 2，切回 A 后同时放行两个本地 SSE 请求。两份 JSONL 各自只有自己的回复，原窗口里的独立 pane 和布局保持不变。再次进入 B，Ctrl+D 正常退出后客户端回到 A。fullscreen、regular 均通过。此实验不测模型服务限流或真实子代理任务。

## 原型的技术边界

- Pi 的 dist/core/agent-session-runtime.js 中 switchSession → teardownCurrent → session.abort()、dispose()。去掉忙状态保护会中断任务。SDK 可以另外创建 AgentSession，但不是把 CLI 的原生 TUI 重新绑定给任意存活实例。docs/rpc-extension-ui.md 明确 RPC 不提供 custom、setEditorComponent 等能力。
- 独立左栏占用额外 tmux pane。pi-interactive-subagents 的 pi-extension/subagents/layout.ts 中 classifyWindow 要求 home 只有一个非子代理 pane 且它是第一个；增加左栏会变成 foreign。整窗交换也会把独立左栏一起换走。不要把占位 pane 实验当成独立左栏完整验证。
- 可优先评估：保留内嵌栏，空闲恢复仍用原生 API，忙时只交换专属 Pi 窗口与后台托管窗口。交换需要额外后台窗口，不是零窗口。共享、含普通 shell、被其他客户端使用或无法验证归属的窗口不应自动交换。用户的原 shell 跟随 pane，退出前台 Pi 时必须考虑如何回到原 shell。
- 产品化前需确定：后台窗口和空闲进程的回收、用户关闭前台时的回退、同文件并发恢复防护、等待目标注册并校验身份、失败不动原窗口、宽度/筛选/焦点交接。每个 Pi 的内嵌栏独立；不应通过向可能有草稿的编辑器注入按键来同步。
