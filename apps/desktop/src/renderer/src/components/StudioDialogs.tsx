import { useEffect, useRef, useState, type ReactNode } from "react";
import { Hash, ListChecks, MessageCircle, Network, Plus, SquareTerminal, FileDiff, X } from "lucide-react";
import { supportsReadOnlyDiscussion } from "@simflow/protocol";
import type { MeetingChannel, Workspace, WorkspaceMember, WorkspaceMode, WorkspaceTask, WorkspaceTeam } from "@simflow/protocol";
import { getBridge } from "../store/app-state";
import { errorText, useDaemonResource } from "../store/useDaemonResource";
import { channelTab, dmTab, workspaceTab, type StudioTab } from "../store/studio-tabs";
import { Avatar } from "./workspace/OrcaFrame";
import { MemberSelectors, type MemberSelection } from "./workspace/MemberSelectors";

export function Modal({
  title,
  children,
  onClose,
  wide,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={"sf-modal" + (wide ? " sf-wide" : "")}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="sf-modal-title">
        <h2>{title}</h2>
        <button className="sf-icon" aria-label="关闭弹窗" onClick={onClose}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function ChannelForm({
  projectId,
  team,
  channel,
  onSaved,
  onClose,
}: {
  projectId: string;
  team: WorkspaceTeam;
  channel?: MeetingChannel;
  onSaved: (c: MeetingChannel) => void;
  onClose: () => void;
}) {
  const available = team.members.filter((m) => supportsReadOnlyDiscussion(m.runtime));
  const [name, setName] = useState(channel?.name ?? "");
  const [members, setMembers] = useState<string[]>(
    channel?.memberIds.filter((id) => available.some((m) => m.id === id)) ?? available.map((m) => m.id),
  );
  const [rounds, setRounds] = useState(String(channel?.maxRounds ?? 3));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal title={channel ? "频道设置" : "新建群聊频道"} onClose={onClose}>
      <form
        className="sf-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          try {
            const params = { name: name.trim(), memberIds: members, maxRounds: Number(rounds) };
            const saved = channel
              ? await getBridge().rpc("meeting/updateChannel", { ...params, channelId: channel.id })
              : await getBridge().rpc("meeting/createChannel", { ...params, projectId });
            onSaved(saved);
          } catch (err) {
            setError(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          频道名称
          <input
            aria-label="频道名称"
            required
            autoFocus
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <fieldset>
          <legend>频道成员</legend>
          <div className="sf-member-grid">
            {available.map((m) => (
              <label key={m.id} className="sf-member-choice">
                <input
                  type="checkbox"
                  aria-label={m.name}
                  checked={members.includes(m.id)}
                  onChange={(e) => setMembers(e.target.checked ? [...members, m.id] : members.filter((id) => id !== m.id))}
                />
                <Avatar member={m} />
                {m.name}
              </label>
            ))}
          </div>
          {!available.length && <p>请先在团队设置中为成员配置支持只读讨论的 CLI。</p>}
        </fieldset>
        <label>
          最大讨论轮次
          <input type="number" required min={1} max={5} value={rounds} onChange={(e) => setRounds(e.target.value)} />
        </label>
        {error && (
          <p role="alert" className="aw-error">
            {error}
          </p>
        )}
        <div className="sf-form-actions">
          <button type="button" className="aw-button" onClick={onClose}>
            取消
          </button>
          <button className="aw-button aw-primary" disabled={busy || !name.trim() || !members.length}>
            {channel ? "保存频道" : "创建频道"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
export function TaskForm({
  projectId,
  team,
  mode,
  onClose,
  onOpen,
}: {
  projectId: string;
  team: WorkspaceTeam;
  mode: WorkspaceMode;
  onClose: () => void;
  onOpen: (workspace: Workspace) => void;
}) {
  const writers = team.members.filter((m) => m.capability === "write");
  const [memberId, setMemberId] = useState(writers.find((m) => m.role === "developer")?.id ?? writers[0]?.id);
  const member = mode === "solo" ? team.members.find((m) => m.id === memberId) : team.members.find((m) => m.role === "lead");
  const [pick, setPick] = useState<MemberSelection>();
  const [goal, setGoal] = useState("");
  const [review, setReview] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef({ key: "", id: "" });
  const title = mode === "solo" ? "新建 Solo 单 Agent 直做" : "新建 Swarm 多人协作任务";
  return (
    <Modal title={title} onClose={onClose}>
      <form
        className="sf-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!member || !goal.trim() || busy) return;
          setBusy(true);
          setError("");
          try {
            if (pick) {
              const latest = await getBridge().rpc("workspace/team", { projectId });
              await getBridge().rpc("workspace/saveTeam", {
                projectId,
                team: { ...latest, members: latest.members.map((m) => (m.id === member.id ? { ...m, ...pick } : m)) },
              });
            }
            const key = JSON.stringify([goal.trim(), mode, member.id, pick, review]);
            if (request.current.key !== key) request.current = { key, id: crypto.randomUUID() };
            const result = await getBridge().rpc("workspace/start", {
              projectId,
              mode,
              goal: goal.trim(),
              memberId: mode === "solo" ? member.id : undefined,
              requireReview: mode === "swarm" && review,
              requestId: request.current.id,
            });
            onOpen(result.workspace);
          } catch (err) {
            setError(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          开发目标
          <textarea autoFocus required rows={5} maxLength={16000} value={goal} onChange={(e) => setGoal(e.target.value)} />
        </label>
        {mode === "solo" && (
          <label>
            执行成员
            <select
              value={memberId}
              onChange={(e) => {
                setMemberId(e.target.value);
                setPick(undefined);
              }}
            >
              {writers.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {member && (
          <details>
            <summary>
              {mode === "swarm" ? "Lead" : "成员"}配置 · {member.name}
            </summary>
            <div className="sf-cli-options">
              <MemberSelectors member={{ ...member, ...pick }} onChange={setPick} />
            </div>
            {pick && <small>启动时保存为成员的项目默认设置</small>}
          </details>
        )}
        {mode === "swarm" && (
          <label className="sf-check">
            <input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} />
            合入前独立审查
          </label>
        )}
        {error && (
          <p role="alert" className="aw-error">
            {error}
          </p>
        )}
        <div className="sf-form-actions">
          <button type="button" className="aw-button" onClick={onClose}>
            取消
          </button>
          <button className="aw-button aw-primary" disabled={!member || !goal.trim() || busy}>
            {busy ? "正在创建…" : "开始执行"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
export function Launcher({
  channels,
  team,
  workspace,
  group,
  onTab,
  onClose,
  onChannel,
  onTask,
}: {
  channels: MeetingChannel[];
  team?: WorkspaceTeam;
  workspace?: Workspace;
  group: "all" | "tasks";
  onTab: (t: StudioTab) => void;
  onClose: () => void;
  onChannel: () => void;
  onTask: (mode: WorkspaceMode) => void;
}) {
  const { value } = useDaemonResource(
    workspace?.id,
    () => getBridge().rpc("workspace/state", { workspaceId: workspace!.id }),
    (e) => e.type === "workspace_changed" && e.workspaceId === workspace?.id,
  );
  return (
    <Modal title={group === "tasks" ? "新建任务" : "打开标签页"} onClose={onClose} wide>
      <div className="sf-launch">
        <section>
          <h3>开发任务</h3>
          <button onClick={() => onTask("swarm")}>
            <Network />
            新建 Swarm 多人协作任务
          </button>
          <button onClick={() => onTask("solo")}>
            <SquareTerminal />
            新建 Solo 单 Agent 直做
          </button>
        </section>
        {group === "all" && (
          <>
            <section>
              <h3>群聊频道</h3>
              <button onClick={onChannel}>
                <Plus />
                新建群聊频道
              </button>
              {channels.map((c) => (
                <button key={c.id} onClick={() => onTab(channelTab(c))}>
                  <Hash />
                  {c.name}
                </button>
              ))}
            </section>
            <section>
              <h3>找成员 1v1 私聊</h3>
              {team?.members
                .filter((m) => ["codex", "agy", "cli:claude", "cli:gemini"].includes(m.runtime))
                .map((m) => (
                  <button key={m.id} onClick={() => onTab(dmTab(m))}>
                    <MessageCircle />
                    {m.name}
                  </button>
                ))}
            </section>
            {workspace && (
              <section>
                <h3>当前任务视图</h3>
                {workspace.mode === "swarm" && (
                  <button onClick={() => onTab(workspaceTab(workspace, "graph"))}>
                    <Network />
                    分工总控图
                  </button>
                )}
                <button onClick={() => onTab(workspaceTab(workspace, "tasks"))}>
                  <ListChecks />
                  任务列表
                </button>
                <button onClick={() => onTab(workspaceTab(workspace, "diff"))}>
                  <FileDiff />
                  全局代码差异
                </button>
                {value?.tasks.map((task: WorkspaceTask) => (
                  <button key={task.id} title={task.brief.title} onClick={() => onTab(workspaceTab(workspace, "agent", task))}>
                    <SquareTerminal />
                    {task.member.name} · {task.brief.title}
                  </button>
                ))}
              </section>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
