import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { type RpcResult, type WorkspaceMember, type WorkspaceRole, type WorkspaceTeam } from "@simflow/protocol";
import { getBridge } from "../../store/app-state";
import { useAppStore } from "../../store/useAppStore";
import { Avatar } from "./OrcaFrame";
import { MemberSelectors } from "./MemberSelectors";

const roles: Record<WorkspaceRole, string> = {
  lead: "Lead", developer: "开发者", architect: "架构师", designer: "设计师", reviewer: "审查员",
};

export function WorkspaceTeamForm({ projectId, original, onSave }: {
  projectId: string;
  original: WorkspaceTeam;
  onSave: (team: WorkspaceTeam) => Promise<void>;
}) {
  const [baseline, setBaseline] = useState(original);
  const [team, setTeam] = useState(original);
  const [changedRemotely, setChangedRemotely] = useState(false);
  const [emptyNumbers, setEmptyNumbers] = useState<string[]>([]);
  function requiredNumber(key: "concurrency" | "reminderSeconds" | "validationTimeoutSeconds") {
    return {
      value: emptyNumbers.includes(key) ? "" : team[key],
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
        const { value, valueAsNumber } = event.currentTarget;
        setEmptyNumbers(previous => [...previous.filter(field => field !== key), ...(!value ? [key] : [])]);
        if (Number.isFinite(valueAsNumber)) setTeam(previous => ({ ...previous, [key]: valueAsNumber }));
      },
    };
  }
  const dirty = emptyNumbers.length > 0 || JSON.stringify(team) !== JSON.stringify(baseline);
  if (original !== baseline) {
    const remoteChange = JSON.stringify(original) !== JSON.stringify(baseline);
    setBaseline(original);
    if (!dirty) setTeam(original);
    if (remoteChange) setChangedRemotely(dirty && JSON.stringify(team) !== JSON.stringify(original));
  }
  const [presets, setPresets] = useState<RpcResult<"workspace/teamPresets">>([]);
  const [name, setName] = useState("");
  const [profile, setProfile] = useState<RpcResult<"workspace/repoProfile">>();
  const [presetStatus, setPresetStatus] = useState("");
  useEffect(() => {
    let active = true;
    const bridge = getBridge();
    void Promise.all([bridge.rpc("workspace/teamPresets", {}), bridge.rpc("workspace/repoProfile", { projectId })])
      .then(([saved, detected]) => { if (active) { setPresets(saved); setProfile(detected); } })
      .catch(error => { if (active) setPresetStatus(String(error)); });
    return () => { active = false; };
  }, [projectId]);

  async function savePreset() {
    setSaving(true);
    try {
      await getBridge().rpc("workspace/savePreset", { name: name.trim(), team });
      setPresets(await getBridge().rpc("workspace/teamPresets", {}));
      setPresetStatus("预设已保存，其他项目可使用此编队。");
    } catch (error) { setPresetStatus(String(error)); }
    finally { setSaving(false); }
  }
  const [adding, setAdding] = useState<Exclude<WorkspaceRole, "lead">>("developer");
  const [saving, setSaving] = useState(false);
  const discovered = useAppStore(state => state.agentCliScan?.agents);
  const writer = (role: WorkspaceRole) => role === "lead" || role === "developer";
  const updateMember = (id: string, patch: Partial<WorkspaceMember>) =>
    setTeam(current => ({ ...current, members: current.members.map(member => member.id === id ? { ...member, ...patch } : member) }));

  function addMember() {
    const template = team.members.find(member => member.role === adding);
    setTeam(current => ({ ...current, members: [...current.members, {
      id: crypto.randomUUID(), name: roles[adding], role: adding,
      runtime: template?.runtime ?? "codex", model: template?.model ?? "", effort: template?.effort ?? "",
      capability: template?.capability ?? (writer(adding) ? "write" : "read"),
      when: template?.when ?? "有符合此角色职责的独立任务时调用。",
      instructions: template?.instructions ?? "按任务单执行，汇报实际验证和剩余问题。",
    }] }));
  }

  return (
    <form className="aw-settings" onSubmit={async event => {
      event.preventDefault();
      setSaving(true);
      try { await onSave(team); }
      finally { setSaving(false); }
    }}>
      <div className="aw-section-heading">
        <div>
          <h2>项目团队</h2>
          <p>配置在下次派发时生效。历史任务保留执行时的成员设置。</p>
        </div>
        <button type="submit" className="aw-button aw-primary" disabled={saving}>
          {saving ? "正在保存…" : "保存团队"}
        </button>
      </div>

      {dirty && (
        <div className="aw-dirty-bar" role="status">
          <span>{changedRemotely ? "团队设置已在其他会话更新，本地仍有未保存的改动。" : "有未保存的改动"}</span>
          <button type="button" className="aw-button" onClick={() => { setTeam(original); setEmptyNumbers([]); setChangedRemotely(false); }}>
            恢复已保存设置
          </button>
        </div>
      )}

      <div className="aw-members">
        {team.members.map(member => (
          <fieldset key={member.id} className="aw-member">
            <legend>{roles[member.role]}</legend>
            <div className="aw-member-head" data-role={member.role}>
              <span className="aw-member-role">
                <Avatar member={member} />
                <span>{roles[member.role]}</span>
              </span>
              {member.role !== "lead" && (
                <button
                  type="button"
                  className="sf-icon"
                  title={`移除 ${member.name}`}
                  aria-label={`移除 ${member.name}`}
                  onClick={() => setTeam({ ...team, members: team.members.filter(item => item.id !== member.id) })}
                >
                  <Trash2 />
                </button>
              )}
            </div>
            <div className="aw-member-fields">
              <label>
                名称
                <input required value={member.name} onChange={event => updateMember(member.id, { name: event.currentTarget.value })} />
              </label>
              <MemberSelectors member={member} onChange={selection => updateMember(member.id, selection)} />
              <label>
                能力
                <select value={member.capability} disabled={!writer(member.role)} onChange={event => {
                  const capability = event.currentTarget.value as WorkspaceMember["capability"];
                  if (capability === "read" && member.runtime.startsWith("cli:") &&
                      (member.role === "lead" || !discovered?.some(agent => agent.runtime === member.runtime && agent.supportsReadOnly))) {
                    updateMember(member.id, { capability, runtime: "codex", model: "", effort: "" });
                  } else {
                    updateMember(member.id, { capability });
                  }
                }}>
                  <option value="read">只读</option>
                  <option value="write">编辑工作树</option>
                </select>
              </label>
            </div>
            <div className="aw-member-prompts">
              <label>
                调用条件
                <textarea required rows={3} value={member.when} onChange={event => updateMember(member.id, { when: event.currentTarget.value })} />
              </label>
              <label>
                执行指令
                <textarea required rows={3} value={member.instructions} onChange={event => updateMember(member.id, { instructions: event.currentTarget.value })} />
              </label>
            </div>
          </fieldset>
        ))}
      </div>

      <div className="aw-settings-block">
        <h3>成员与编队预设</h3>
        <div className="aw-inline">
          <label className="sr-only" htmlFor="aw-add-role">选择要添加的角色</label>
          <select id="aw-add-role" value={adding} onChange={event => setAdding(event.currentTarget.value as typeof adding)}>
            {(["developer", "architect", "designer", "reviewer"] as const).map(role => <option value={role} key={role}>{roles[role]}</option>)}
          </select>
          <button type="button" className="aw-button" onClick={addMember} disabled={team.members.length >= 24}>
            <Plus />添加成员
          </button>
        </div>
        <div className="aw-inline">
          <label style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            团队预设
            <select value="" onChange={event => {
              const preset = presets.find(value => value.name === event.target.value);
              if (preset) {
                setEmptyNumbers(fields => fields.filter(field => field !== "concurrency"));
                setTeam({ ...team, members: preset.members, concurrency: preset.concurrency });
                setName(preset.name);
                setPresetStatus("");
              }
            }}>
              <option value="">选择编队</option>
              {presets.map(preset => <option key={preset.name}>{preset.name}</option>)}
            </select>
          </label>
          <input aria-label="预设名称" maxLength={100} placeholder="预设名称" value={name} onChange={event => setName(event.target.value)} />
          <button type="button" className="aw-button" disabled={saving || !name.trim() || !!emptyNumbers.length} onClick={() => void savePreset()}>
            {presets.some(preset => preset.name === name.trim()) ? "更新同名预设" : "保存为预设"}
          </button>
        </div>
        {presetStatus && <p role="status" className="sf-muted">{presetStatus}</p>}
      </div>

      <div className="aw-settings-block">
        <h3>执行策略与验证</h3>
        {profile && (
          <div className="aw-repo-profile">
            <p>仓库配置 · {profile.files.join("、") || "未发现常见配置文件"}</p>
            {profile.recommendedCommand && (
              <button type="button" className="aw-button" onClick={() => setTeam({ ...team, validationCommand: profile.recommendedCommand })}>
                使用推荐验证命令 <code>{profile.recommendedCommand}</code>
              </button>
            )}
          </div>
        )}
        <label>
          项目共享约束
          <textarea rows={3} maxLength={16000} value={team.sharedInstructions ?? ""}
            onChange={event => setTeam({ ...team, sharedInstructions: event.currentTarget.value })} />
        </label>
        <div className="aw-settings-policy">
          <label>子任务并发<input type="number" min="1" max="16" required {...requiredNumber("concurrency")} /></label>
          <label>执行提醒（秒）<input type="number" min="1" max="86400" required {...requiredNumber("reminderSeconds")} /></label>
          <label>任务预算（秒）<input type="number" min="1" max="86400" placeholder="无限制" value={team.taskBudgetSeconds ?? ""}
            onChange={event => setTeam({ ...team, taskBudgetSeconds: event.currentTarget.value === "" ? null : event.currentTarget.valueAsNumber })} /></label>
          <label>验证超时（秒）<input type="number" min="1" max="86400" required {...requiredNumber("validationTimeoutSeconds")} /></label>
          <label className="aw-verification-input">统一验证命令<input value={team.validationCommand}
            placeholder="留空则跳过统一验证" onChange={event => setTeam({ ...team, validationCommand: event.currentTarget.value })} /></label>
        </div>
      </div>
    </form>
  );
}
