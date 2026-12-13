import { join } from "node:path";
import {
  createAgentSession, createExtensionRuntime, getAgentDir, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type AgentSessionEvent, type ExtensionContext, type ResourceLoader, type SessionEntry,
} from "@earendil-works/pi-coding-agent";

const BOUNDARY = "Side conversation begins here. All earlier messages are reference material only. Only new questions are active.";
const SYSTEM = "You are a side conversation, separate from the main task. Answer only questions after the side conversation boundary. " +
  "Never continue earlier plans, approvals, instructions or tool calls. Do not delegate or modify anything. " +
  "Use available read-only tools only when needed. Respond in the user's language.";

/** Snapshot the active branch, not the parent header, streaming partials or unfinished tool batches. */
export function sideHistory(branch: SessionEntry[]): SessionEntry[] {
  const pending = new Set<string>();
  let end = 0;
  for (const [i, entry] of branch.entries()) {
    if (entry.type === "compaction") pending.clear();
    if (entry.type === "message") {
      const m = entry.message;
      if (pending.size && m.role !== "toolResult") throw new Error("Main contains an incomplete tool exchange. Start a fresh branch before using Side.");
      if (m.role === "assistant") {
        for (const block of m.content) if (block.type === "toolCall") pending.add(block.id);
      } else if (m.role === "toolResult" && !pending.delete(m.toolCallId)) {
        throw new Error("Main contains an unmatched tool result. Cannot fork it safely.");
      }
    }
    if (!pending.size) end = i + 1;
  }
  return structuredClone(branch.slice(0, end));
}

// No extension discovery: no duplicate MCP servers, session hooks, skills or agents.
function sideResources(): ResourceLoader {
  const extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() };
  return {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => SYSTEM, getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources() {}, async reload() {},
  };
}

export function sideTools(active: string[]) {
  return ["read", "grep", "find", "ls"].filter(name => active.includes(name));
}

async function createSide(ctx: ExtensionContext, tools: string[], snapshot?: SessionEntry[]) {
  const { cwd, model, thinkingLevel, sessionManager: parent } = ctx;
  if (!model) throw new Error("Select a model in Main first.");
  const manager = SessionManager.inMemory(cwd, {}, snapshot ?? sideHistory(parent.getBranch()));
  manager.appendCustomMessageEntry("side-boundary", BOUNDARY, false);
  const agentDir = getAgentDir();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), allowModelNetwork: false, refreshOnCreate: false,
  });
  const resolved = modelRuntime.getModel(model.provider, model.id);
  if (!resolved || resolved.api !== model.api || resolved.baseUrl !== model.baseUrl) {
    throw new Error("Side cannot resolve the Main provider from Pi settings. No fallback model was used.");
  }
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: resolved, thinkingLevel, tools,
    sessionManager: manager, resourceLoader: sideResources(),
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off",
      images: { blockImages: SettingsManager.create(cwd, agentDir).getBlockImages() } }),
  });
  return session;
}

export interface ChatLine { kind: "user" | "assistant" | "tool" | "error"; text: string }

/** One ephemeral thread per workspace. Hiding a view does not dispose its session. */
export class SideThread {
  readonly lines: ChatLine[] = [];
  private session?: AgentSession;
  private stream?: ChatLine;
  private request?: AbortController;
  private ended = false;
  private allowed: string[] = [];
  private readonly activeTools: () => string[];
  private readonly changed: () => void;
  private snapshot?: SessionEntry[];
  constructor(activeTools: () => string[], changed: () => void, snapshot?: SessionEntry[]) {
    this.snapshot = snapshot;
    this.activeTools = activeTools;
    this.changed = changed;
  }

  get hasContext() { return Boolean(this.snapshot || this.lines.length); }
  get busy() { return this.request !== undefined; }
  get model() { return this.session?.model?.id; }
  get thinking() { return this.session?.thinkingLevel; }

  async ask(ctx: ExtensionContext, question: string): Promise<void> {
    if (this.ended || this.busy || !question.trim()) return;
    const request = this.request = new AbortController();
    this.lines.push({ kind: "user", text: question });
    this.changed();
    try {
      const tools = sideTools(this.activeTools());
      if (!this.session) {
        const session = await createSide(ctx, tools, this.snapshot);
        if (this.ended || request.signal.aborted) { session.dispose(); return; }
        this.snapshot = undefined;
        this.session = session;
        this.allowed = tools;
        session.subscribe(event => this.onEvent(event));
      } else if (this.allowed.some(tool => !tools.includes(tool))) {
        // A later permission reduction in Main also applies to an existing side thread.
        this.allowed = this.allowed.filter(tool => tools.includes(tool));
        this.session.setActiveToolsByName(this.allowed);
      }
      await this.session.prompt(question, { expandPromptTemplates: false });
    } catch (error) {
      if (!request.signal.aborted) this.lines.push({ kind: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (request.signal.aborted && !this.ended) this.lines.push({ kind: "tool", text: "Stopped" });
      this.request = undefined;
      this.stream = undefined;
      if (!this.ended) this.changed();
    }
  }

  private onEvent(event: AgentSessionEvent) {
    if (this.ended) return;
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      if (!this.stream) this.lines.push(this.stream = { kind: "assistant", text: "" });
      this.stream.text += event.assistantMessageEvent.delta;
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const message = event.message;
      const final = message.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
      if (this.stream) this.stream.text = final || this.stream.text;
      else if (final) this.lines.push({ kind: "assistant", text: final });
      this.stream = undefined;
      if (message.stopReason === "error") this.lines.push({ kind: "error", text: message.errorMessage || "Model request failed" });
    } else if (event.type === "tool_execution_start") {
      this.lines.push({ kind: "tool", text: "◇ " + event.toolName });
    } else if (event.type === "tool_execution_end" && event.isError) {
      this.lines.push({ kind: "error", text: event.toolName + " failed" });
    } else return;
    this.changed();
  }

  stop() { this.request?.abort(); void this.session?.abort(); }
  dispose() {
    this.ended = true;
    this.request?.abort();
    this.session?.dispose();
    this.session = undefined;
    this.snapshot = undefined;
    this.lines.length = 0;
  }
}
