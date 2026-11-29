import { SafeMathMarkdown, useSmartAutoScroll } from "./ChatContent";
import React, { useEffect, useRef, useState } from "react";
import { ResizableSplit } from "./ResizableSplit";
import {
  ArrowDown,
  Bot,
  Brain,
  CheckCircle2,
  Clock,
  FileCheck2,
  Loader2,
  MessageSquare,
  Radar,
  Rows2,
  SendHorizontal,
  Sparkles,
  Square,
  User,
  Wrench,
  XCircle,
} from "lucide-react";
import { roomMember, agentName, type WorkflowNodeSpec } from "@simflow/protocol";
import { useAppStore, type ChatTurnMessage, type PaneTarget, type ToolCallEntry } from "../store/useAppStore";
import { getNodeTemplate } from "./nodeCatalog";
import { NodeRoleIcon } from "./SimFlowNodeCard";

const EMPTY_MESSAGES: ChatTurnMessage[] = [];
const EMPTY_TOOLS: ToolCallEntry[] = [];

function roleAccent(node?: WorkflowNodeSpec) {
  if (!node) return { color: "#60a5fa", bg: "rgba(96, 165, 250, 0.14)" };
  const tpl = getNodeTemplate(node);
  return { color: tpl.accent, bg: tpl.accentBg };
}

const AutoResizeTextarea: React.FC<{
  value: string;
  onChange: (val: string) => void;
  onSubmit: () => void;
  placeholder: string;
}> = ({ value, onChange, onSubmit, placeholder }) => {
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [value]);

  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          onSubmit();
        }
      }}
      placeholder={placeholder}
      className="flex-1 bg-transparent text-xs leading-5 text-[#edf1f7] placeholder-[#5e6a80] outline-none resize-none max-h-[120px] custom-scroll py-0.5"
    />
  );
};

const GroupChatView: React.FC<{ compact?: boolean }> = ({ compact }) => {
  const roomMessages = useAppStore((s) => s.roomMessages);
  const clarifyingNodes = useAppStore((s) => s.clarifyingNodes);
  const nodes = useAppStore((s) => s.nodes);
  const runStatus = useAppStore((s) => s.runStatus);
  const postRoomMessage = useAppStore((s) => s.postRoomMessage);
  const crystallizeConsensus = useAppStore((s) => s.crystallizeConsensus);

  const [draft, setDraft] = useState("");
  const agents = nodes.filter((n) => n.type.startsWith("agent."));
  const [steeringMode, setSteeringMode] = useState<"chat" | "replan_now" | "defer_next_iteration">("chat");
  const [crystallizing, setCrystallizing] = useState(false);

  const activeClarifications = Object.entries(clarifyingNodes);
  const scrollSignal = `${roomMessages.length}:${activeClarifications.map(([, s]) => s.text.length + s.thinking.length).join(",")}`;
  const { containerRef, handleScroll, showJumpToBottom, jumpToBottom } = useSmartAutoScroll(scrollSignal);

  const handleSend = async () => {
    if (!draft.trim()) return;
    if (
      !(await postRoomMessage(
        draft,
        undefined,
        runStatus === "running" && steeringMode !== "chat" ? steeringMode : undefined,
      ))
    )
      return;
    setDraft("");
  };

  const handleCrystallize = async () => {
    if (crystallizing) return;
    setCrystallizing(true);
    try {
      await crystallizeConsensus();
    } finally {
      setCrystallizing(false);
    }
  };

  const mentionItems = [
    ...agents.map((node) => ({
      id: node.id,
      label: agentName(node),
      color: roleAccent(node).color,
      token:
        agents.filter((a) => agentName(a) === agentName(node)).length === 1 &&
        /^[\p{L}\p{N}_-]+$/u.test(agentName(node))
          ? agentName(node)
          : node.id,
    })),
    { id: "all", label: "全员", color: "#5e8bff", token: "全员" },
  ];

  const appendMention = (token: string) =>
    setDraft((value) => `${value.trimEnd()}${value.trim() ? " " : ""}@${token} `);

  return (
    <div className="flex-1 min-h-0 flex flex-col relative">
      {!compact && (
        <div className="px-3.5 py-2 border-b border-[#1c2333] bg-[#0d1017] flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto custom-scroll">
            {agents.map((node) => {
              const accent = roleAccent(node);
              const token = mentionItems.find((m) => m.id === node.id)?.token ?? node.id;
              return (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => appendMention(token)}
                  title={`${agentName(node)} (${node.config.model || "未指定模型"}) · 点击 @点名`}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#131823] hover:bg-[#1a2232] border border-[#222b3d] text-[11px] text-[#b7c1d4] hover:text-[#f4f7fc] transition-colors shrink-0 cursor-pointer"
                >
                  <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: accent.color }} />
                  <span className="truncate max-w-24">{agentName(node)}</span>
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {runStatus === "aligning" && roomMessages.length > 0 && (
              <button
                type="button"
                onClick={handleCrystallize}
                disabled={crystallizing}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#112c22] hover:bg-[#163a2d] border border-[#256b52] text-[11px] font-medium text-[#6ee7b7] disabled:opacity-50 cursor-pointer transition-colors"
                title="将当前群聊讨论固化为 consensus.md 基线"
              >
                <Sparkles className={`w-3 h-3 ${crystallizing ? "animate-spin" : ""}`} />
                <span>{crystallizing ? "生成中…" : "生成共识"}</span>
              </button>
            )}
          </div>
        </div>
      )}

      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto custom-scroll px-3.5 py-3.5 space-y-3 text-xs select-text"
      >
        {roomMessages.length === 0 && activeClarifications.length === 0 && (
          <div className="h-full flex flex-col items-center justify-center text-center py-8 px-4">
            <div className="max-w-xs space-y-3">
              <div className="w-10 h-10 rounded-xl bg-[#141a26] border border-[#242e42] flex items-center justify-center mx-auto text-[#7ea6ff]">
                <MessageSquare className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-xs font-semibold text-[#e6ecf6]">群聊共识空间</h3>
                <p className="text-[11px] leading-relaxed text-[#7f8ba1]">
                  所有成员共享此讨论区。直接发送记录背景，使用 <code className="px-1 py-0.5 rounded bg-white/6 font-mono text-[#dce4f2]">@成员</code> 或 <code className="px-1 py-0.5 rounded bg-white/6 font-mono text-[#dce4f2]">@全员</code> 请 Agent 查看源码并讨论方案。
                </p>
              </div>
              <div className="flex flex-wrap justify-center gap-1.5 pt-1">
                {mentionItems.slice(0, 4).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => appendMention(m.token)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#141925] hover:bg-[#1b2334] border border-[#242d3f] text-[11px] text-[#b7c1d4] hover:text-white cursor-pointer transition-colors"
                  >
                    <span className="w-1.5 h-1.5 rounded-full" style={{ background: m.color }} />
                    <span>@{m.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {roomMessages.map((msg) => {
          const isUser = msg.sender === "user";
          const member = roomMember(nodes, msg.sender);
          const accent = roleAccent(member);
          const senderTitle = isUser ? "你" : member ? agentName(member) : msg.sender === "system" ? "系统" : msg.sender;
          const isWatchdog = msg.kind === "watchdog_alert";
          const isConsensus = msg.kind === "consensus";

          return (
            <div
              key={msg.id}
              className={`rounded-xl border p-3.5 space-y-2 transition-colors ${
                isWatchdog
                  ? "bg-[#1e1217] border-[#592636]"
                  : isConsensus
                    ? "bg-[#0f1f1a] border-[#215945]"
                    : isUser
                      ? "bg-[#131d30]/90 border-[#283c66]"
                      : "bg-[#121620] border-[#1f2737] border-l-[2.5px]"
              }`}
              style={!isUser && !isWatchdog && !isConsensus ? { borderLeftColor: accent.color } : undefined}
            >
              <div className="flex items-center justify-between gap-2 text-[#7f8ba1]">
                <div className="flex items-center gap-2 min-w-0">
                  {isUser ? (
                    <span className="w-5 h-5 rounded-md bg-[#243966] border border-[#3a599c] text-[#9ec0ff] flex items-center justify-center shrink-0">
                      <User className="w-3 h-3" />
                    </span>
                  ) : member ? (
                    <span
                      className="w-5 h-5 rounded-md border border-white/10 flex items-center justify-center shrink-0"
                      style={{ background: accent.bg, color: accent.color }}
                    >
                      <NodeRoleIcon role={member.role} className="w-3 h-3" />
                    </span>
                  ) : (
                    <span className="w-5 h-5 rounded-md bg-white/8 text-[#9aa7bd] flex items-center justify-center shrink-0">
                      <Bot className="w-3 h-3" />
                    </span>
                  )}

                  <span className="font-semibold text-[12px] text-[#edf1f7] truncate">{senderTitle}</span>

                  {msg.kind === "deferred_requirement" && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[#2c2210] border border-[#5e481b] text-[10px] font-medium text-[#fcd34d]">
                      <Clock className="w-2.5 h-2.5" />
                      下一轮生效
                    </span>
                  )}
                  {isConsensus && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[#14382c] border border-[#266e54] text-[10px] font-medium text-[#6ee7b7]">
                      <FileCheck2 className="w-2.5 h-2.5" />
                      共识基线
                    </span>
                  )}
                  {isWatchdog && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[#381823] border border-[#6e2b40] text-[10px] font-medium text-[#fda4af]">
                      <Radar className="w-2.5 h-2.5" />
                      仿真监察
                    </span>
                  )}
                </div>
                <span className="font-mono text-[10.5px] tabular-nums text-[#5b677d] shrink-0">#{msg.seq}</span>
              </div>
              <SafeMathMarkdown content={msg.content} />
            </div>
          );
        })}

        {activeClarifications.map(([nodeId, stream]) => {
          const node = nodes.find((n) => n.id === nodeId);
          const accent = roleAccent(node);
          const title = node ? agentName(node) : nodeId;
          return (
            <div
              key={`clarify_${nodeId}`}
              className="rounded-xl border border-[#324c80] bg-[#121826] p-3.5 space-y-2 shadow-[0_0_24px_rgba(94,139,255,0.08)]"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="w-5 h-5 rounded-md border border-white/10 flex items-center justify-center shrink-0"
                    style={{ background: accent.bg, color: accent.color }}
                  >
                    <NodeRoleIcon role={node?.role} className="w-3 h-3" />
                  </span>
                  <span className="font-semibold text-[12px] text-[#f4f7fc] truncate">{title}</span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#192847] border border-[#2f4c85] text-[10.5px] text-[#93c5fd]">
                    <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    正在查看项目并回复…
                  </span>
                </div>
              </div>
              {stream.thinking && (
                <details className="rounded-lg bg-[#0d111a] border border-[#1f283b] px-2.5 py-1.5 text-[11px] text-[#8e9bb2]">
                  <summary className="cursor-pointer select-none hover:text-[#edf1f7] inline-flex items-center gap-1.5 font-medium">
                    <Brain className="w-3 h-3 text-[#a78bfa]" />
                    <span>思考过程</span>
                  </summary>
                  <div className="mt-1.5 pl-2.5 border-l border-[#29354d] whitespace-pre-wrap leading-relaxed text-[#8894aa]">
                    {stream.thinking}
                  </div>
                </details>
              )}
              {stream.text ? (
                <SafeMathMarkdown content={stream.text} />
              ) : (
                <div className="text-[#7f8ba1] text-[11.5px] flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#5e8bff] animate-pulse" />
                  正在分析代码与上下文…
                </div>
              )}
            </div>
          );
        })}
      </div>

      {showJumpToBottom && (
        <button
          type="button"
          onClick={jumpToBottom}
          className="absolute right-4 bottom-28 z-10 inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-[#182236]/95 border border-[#354c78] text-[11px] font-medium text-[#dbeafe] shadow-[0_8px_20px_rgba(0,0,0,0.5)] backdrop-blur-md hover:bg-[#22314d] cursor-pointer transition-colors"
        >
          <ArrowDown className="w-3 h-3" />
          <span>回到底部</span>
        </button>
      )}

      <div className="p-3 border-t border-[#1c2333] bg-[#0d1017] space-y-2 shrink-0">
        {runStatus === "running" && (
          <div className="flex items-center gap-2 text-[11px]">
            <span className="text-[#7f8ba1] shrink-0">生效时机</span>
            <select
              aria-label="需求生效时机"
              value={steeringMode}
              onChange={(event) => setSteeringMode(event.target.value as typeof steeringMode)}
              className="simflow-select rounded-lg border border-[#263044] bg-[#121620] px-2.5 py-1 text-[11px] text-[#edf1f7] focus:border-[#5e8bff] focus:outline-none cursor-pointer"
            >
              <option value="chat">群聊 · 即时共享</option>
              <option value="defer_next_iteration">下一轮生效</option>
              <option value="replan_now">立即重新规划</option>
            </select>
          </div>
        )}

        <div className="flex items-center gap-1.5 text-[11px] flex-wrap">
          <span className="text-[#69758b] mr-0.5">点名</span>
          {mentionItems.map((member) => (
            <button
              key={member.id}
              type="button"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#141925] hover:bg-[#1d2536] border border-[#222b3d] text-[#b7c1d4] hover:text-white transition-colors cursor-pointer"
              onClick={() => appendMention(member.token)}
            >
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: member.color }} />
              <span>@{member.label}</span>
            </button>
          ))}
        </div>

        <div className="flex items-end gap-2 rounded-xl border border-[#263044] bg-[#11151f] focus-within:border-[#5e8bff] focus-within:ring-2 focus-within:ring-[#5e8bff]/15 px-3 py-2 transition-all">
          <AutoResizeTextarea
            value={draft}
            onChange={setDraft}
            onSubmit={() => void handleSend()}
            placeholder="发给全群，@成员请其回复…（Enter 发送，Shift+Enter 换行）"
          />
          <button
            type="button"
            disabled={!draft.trim()}
            onClick={() => void handleSend()}
            title="发送消息"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#5e8bff] hover:bg-[#7098ff] text-white text-xs font-medium disabled:opacity-35 disabled:hover:bg-[#5e8bff] transition-colors cursor-pointer shrink-0"
          >
            <SendHorizontal className="w-3.5 h-3.5" />
            <span>发送</span>
          </button>
        </div>
      </div>
    </div>
  );
};

const ToolCallsStrip: React.FC<{ calls: ToolCallEntry[] }> = ({ calls }) => {
  if (calls.length === 0) return null;
  const recent = calls.slice(-8);
  const runningCount = calls.filter((c) => c.status === "running").length;

  return (
    <details
      open
      className="rounded-xl border border-[#222b3d] bg-[#10141e] px-3 py-2 text-[11px] select-text"
    >
      <summary className="cursor-pointer select-none text-[#9aa7bd] hover:text-[#f4f7fc] flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <Wrench className="w-3.5 h-3.5 text-[#7ea6ff]" />
          <span className="tabular-nums">工具调用流 ({calls.length})</span>
        </span>
        {runningCount > 0 && (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-[#2e220f] border border-[#61491b] text-[10px] text-[#fcd34d]">
            <Loader2 className="w-2.5 h-2.5 animate-spin" />
            {runningCount} 进行中
          </span>
        )}
      </summary>
      <div className="mt-2 space-y-1.5">
        {recent.map((call) => {
          return (
            <div
              key={`${call.callId}-${call.startedAt}`}
              className="rounded-lg border border-[#1d2535] bg-[#0b0e15] px-2.5 py-1.5 flex items-center justify-between gap-2 font-mono"
            >
              <div className="flex items-center gap-2 min-w-0">
                {call.status === "running" ? (
                  <Loader2 className="w-3.5 h-3.5 text-[#fbbf24] animate-spin shrink-0" />
                ) : call.status === "ok" ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[#34d399] shrink-0" />
                ) : (
                  <XCircle className="w-3.5 h-3.5 text-[#fb7185] shrink-0" />
                )}
                <span className="text-[#edf1f7] truncate font-medium" title={call.toolName}>
                  {call.toolName}
                </span>
                {call.argsSummary && (
                  <span className="text-[#78859c] truncate" title={call.argsSummary}>
                    {call.argsSummary}
                  </span>
                )}
              </div>
              {call.durationMs !== undefined && (
                <span className="px-1.5 py-0.5 rounded bg-white/4 text-[10px] text-[#7f8ba1] tabular-nums shrink-0">
                  {call.durationMs}ms
                </span>
              )}
            </div>
          );
        })}
      </div>
    </details>
  );
};

const AgentPrivateView: React.FC<{ nodeId: string }> = ({ nodeId }) => {
  const messages = useAppStore((s) => s.privateStreams[nodeId] ?? EMPTY_MESSAGES);
  const calls = useAppStore((s) => s.toolCalls[nodeId] ?? EMPTY_TOOLS);
  const node = useAppStore((s) => s.nodes.find((n) => n.id === nodeId));
  const nodeRole = node?.role;
  const postPrivateMessage = useAppStore((s) => s.postPrivateMessage);
  const [draft, setDraft] = useState("");
  const accent = roleAccent(node);

  const scrollSignal = `${messages.length}:${messages.at(-1)?.content.length ?? 0}:${calls.length}`;
  const { containerRef, handleScroll, showJumpToBottom, jumpToBottom } = useSmartAutoScroll(scrollSignal);

  const handleSend = async () => {
    if (!draft.trim()) return;
    if (!(await postPrivateMessage(nodeId, draft))) return;
    setDraft("");
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col relative">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto custom-scroll px-3.5 py-3 space-y-2.5 text-xs select-text"
      >
        <ToolCallsStrip calls={calls} />

        {messages.length === 0 && calls.length === 0 && (
          <div className="h-full flex flex-col items-center justify-center text-center py-8 px-4">
            <div className="max-w-xs space-y-2.5">
              <div
                className="w-9 h-9 rounded-xl border border-white/10 flex items-center justify-center mx-auto"
                style={{ background: accent.bg, color: accent.color }}
              >
                <NodeRoleIcon role={nodeRole} className="w-4 h-4" />
              </div>
              <div className="space-y-1">
                <div className="text-xs font-semibold text-[#e6ecf6]">
                  {node ? agentName(node) : "Agent 私聊窗口"}
                </div>
                <p className="text-[11px] leading-relaxed text-[#7f8ba1]">
                  {nodeRole === "advisor"
                    ? "独立只读顾问：可随时询问项目源码、仿真指标与当前运行状态。"
                    : nodeRole === "watchdog"
                      ? "仿真监察记录与巡检私聊：查看实时卡死/打转诊断或补充排查重点。"
                      : "工作流执行流与私下微调窗口：在此查看该节点的实时输出与工具调用，或直接私聊补充要求。"}
                </p>
              </div>
            </div>
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id} className="space-y-1.5">
            {m.thinking && (
              <details className="rounded-lg bg-[#0d111a] border border-[#1f283b] px-2.5 py-1.5 text-[11px] text-[#8e9bb2]">
                <summary className="cursor-pointer select-none hover:text-[#edf1f7] inline-flex items-center gap-1.5 font-medium">
                  <Brain className="w-3 h-3 text-[#a78bfa]" />
                  <span>思考摘要</span>
                </summary>
                <div className="mt-1.5 pl-2.5 border-l border-[#29354d] whitespace-pre-wrap leading-relaxed text-[#8894aa]">
                  {m.thinking}
                </div>
              </details>
            )}
            <div
              className={`rounded-xl border p-3 ${
                m.role === "user"
                  ? "bg-[#131d30]/90 border-[#283c66]"
                  : m.role === "system"
                    ? "bg-[#141722] border-[#252e42] text-[#a5b2c7]"
                    : "bg-[#121620] border-[#1f2737] border-l-[2.5px]"
              }`}
              style={m.role === "assistant" ? { borderLeftColor: accent.color } : undefined}
            >
              <SafeMathMarkdown content={m.content} />
            </div>
          </div>
        ))}
      </div>

      {showJumpToBottom && (
        <button
          type="button"
          onClick={jumpToBottom}
          className="absolute right-4 bottom-16 z-10 inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-[#182236]/95 border border-[#354c78] text-[11px] font-medium text-[#dbeafe] shadow-[0_8px_20px_rgba(0,0,0,0.5)] backdrop-blur-md hover:bg-[#22314d] cursor-pointer transition-colors"
        >
          <ArrowDown className="w-3 h-3" />
          <span>最新输出</span>
        </button>
      )}

      <div className="p-2.5 border-t border-[#1c2333] bg-[#0d1017] shrink-0">
        <div className="flex items-end gap-2 rounded-xl border border-[#263044] bg-[#11151f] focus-within:border-[#5e8bff] focus-within:ring-2 focus-within:ring-[#5e8bff]/15 px-3 py-1.5 transition-all">
          <AutoResizeTextarea
            value={draft}
            onChange={setDraft}
            onSubmit={() => void handleSend()}
            placeholder={
              nodeRole === "advisor"
                ? "向答疑助手私下提问…"
                : nodeRole === "watchdog"
                  ? "向仿真监察员提问或说明排查重点…"
                  : "在该 Agent 私窗单独插话微调…"
            }
          />
          <button
            type="button"
            disabled={!draft.trim()}
            onClick={() => void handleSend()}
            title="发送"
            className="p-1.5 rounded-lg bg-[#1d273b] hover:bg-[#5e8bff] text-[#9ec0ff] hover:text-white disabled:opacity-35 transition-colors cursor-pointer shrink-0"
          >
            <SendHorizontal className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};

const SubPaneHeader: React.FC<{
  target: PaneTarget;
  onChangeTarget: (next: PaneTarget) => void;
}> = ({ target, onChangeTarget }) => {
  const nodes = useAppStore((s) => s.nodes);
  const agents = nodes.filter((node) => node.type.startsWith("agent."));
  const node = agents.find((item) => item.id === target);
  const accent = roleAccent(node);

  return (
    <div className="px-3 py-2 border-b border-[#1c2333] bg-[#0e121a] flex items-center justify-between gap-2 text-xs shrink-0">
      <div className="flex items-center gap-2 min-w-0">
        <span
          className="w-2 h-2 rounded-full shrink-0"
          style={{ background: node ? accent.color : "#5e8bff" }}
        />
        <select
          value={target}
          onChange={(e) => onChangeTarget(e.target.value as PaneTarget)}
          className="simflow-select rounded-md border border-transparent hover:border-[#263044] bg-transparent hover:bg-[#141a26] pl-1.5 py-0.5 text-xs font-semibold text-[#edf1f7] outline-none cursor-pointer transition-colors"
        >
          <option value="room" className="bg-[#12161f]">
            群聊共识
          </option>
          {agents.map((agent) => (
            <option key={agent.id} value={agent.id} className="bg-[#12161f]">
              {agentName(agent)}
            </option>
          ))}
        </select>
      </div>
      <span className="px-2 py-0.5 rounded-md bg-white/4 border border-white/6 font-mono text-[10.5px] text-[#8894aa] truncate max-w-[52%]">
        {node
          ? [node.config.model, node.config.reasoningEffort].filter(Boolean).join(" · ") || "默认模型"
          : "全局共享"}
      </span>
    </div>
  );
};

export const RightChatDock: React.FC = () => {
  const dockMode = useAppStore((s) => s.dockMode);
  const splitTopTarget = useAppStore((s) => s.splitTopTarget);
  const splitBottomTarget = useAppStore((s) => s.splitBottomTarget);
  const setDockMode = useAppStore((s) => s.setDockMode);
  const setSplitTopTarget = useAppStore((s) => s.setSplitTopTarget);
  const setSplitBottomTarget = useAppStore((s) => s.setSplitBottomTarget);
  const singleTarget = useAppStore((s) => s.singleTarget);
  const setSingleTarget = useAppStore((s) => s.setSingleTarget);
  const clarifyingCount = useAppStore((s) => Object.keys(s.clarifyingNodes).length);

  return (
    <div className="h-full flex flex-col bg-[#0b0e14]">
      {/* Mode Switcher */}
      <div className="h-11 shrink-0 px-3 border-b border-[#1c2333] bg-[#0e1117] flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-0.5 bg-[#0a0c10] border border-[#1e2534] rounded-xl p-0.5">
          {(
            [
              ["room", "群聊共识", MessageSquare],
              ["split", "双窗分屏", Rows2],
              ["single", "单窗", Square],
            ] as const
          ).map(([mode, label, Icon]) => {
            const active = dockMode === mode;
            return (
              <button
                key={mode}
                type="button"
                onClick={() => setDockMode(mode)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] transition-all cursor-pointer ${
                  active
                    ? "bg-[#1a2232] text-[#f4f7fc] font-medium shadow-[0_1px_2px_rgba(0,0,0,0.4),inset_0_1px_0_rgba(255,255,255,0.06)]"
                    : "text-[#7f8ba1] hover:text-[#dce4f2]"
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${active ? "text-[#7ea6ff]" : "opacity-75"}`} />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        {clarifyingCount > 0 && (
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#16233d] border border-[#2a4275] text-[10.5px] text-[#93c5fd]">
            <Loader2 className="w-3 h-3 animate-spin" />
            <span>{clarifyingCount} 位回复中</span>
          </span>
        )}
      </div>

      {dockMode === "room" && <GroupChatView />}

      {dockMode === "split" && (
        <div className="flex-1 min-h-0">
          <ResizableSplit
            orientation="vertical"
            storageKey="simflow:chat-split-layout:v1"
            panes={[
              {
                id: "chat-top",
                defaultSize: 50,
                minSize: 15,
                maxSize: 85,
                content: (
                  <div className="h-full flex flex-col overflow-hidden">
                    <SubPaneHeader target={splitTopTarget} onChangeTarget={setSplitTopTarget} />
                    {splitTopTarget === "room" ? <GroupChatView compact /> : <AgentPrivateView nodeId={splitTopTarget} />}
                  </div>
                ),
              },
              {
                id: "chat-bottom",
                defaultSize: 50,
                minSize: 15,
                maxSize: 85,
                content: (
                  <div className="h-full flex flex-col overflow-hidden">
                    <SubPaneHeader target={splitBottomTarget} onChangeTarget={setSplitBottomTarget} />
                    {splitBottomTarget === "room" ? (
                      <GroupChatView compact />
                    ) : (
                      <AgentPrivateView nodeId={splitBottomTarget} />
                    )}
                  </div>
                ),
              },
            ]}
          />
        </div>
      )}

      {dockMode === "single" && (
        <div className="flex-1 min-h-0 flex flex-col">
          <SubPaneHeader target={singleTarget} onChangeTarget={setSingleTarget} />
          {singleTarget === "room" ? <GroupChatView compact /> : <AgentPrivateView nodeId={singleTarget} />}
        </div>
      )}
    </div>
  );
};
