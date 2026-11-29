import React, { useMemo, useState } from "react";
import { Check, Copy, Flag, Trash2 } from "lucide-react";
import { isCompanionRole, MAX_WORKFLOW_ITERATIONS, type MetricDirection, type NodeRole, type WorkflowNodeSpec, type RpcParams } from "@simflow/protocol";
import { useAppStore } from "../../store/useAppStore";
import { AgentNodeForm } from "./forms/AgentNodeForm";
import { CheckNodeForm } from "./forms/CheckNodeForm";
import { ControlNodeForm } from "./forms/ControlNodeForm";
import { SimNodeForm } from "./forms/SimNodeForm";
import { NodeRuntimeHeader } from "./NodeRuntimeHeader";
import { PresetManager } from "./PresetManager";
import { btnClass, dangerBtnClass, inputClass, primaryBtnClass } from "./styles";

interface NodeInspectorFormProps {
  node: WorkflowNodeSpec;
  onOpenEdge: (edgeId: string) => void;
  onStartConnectFrom: (nodeId: string) => void;
}

export const NodeInspectorForm: React.FC<NodeInspectorFormProps> = ({
  node,
  onOpenEdge,
  onStartConnectFrom,
}) => {
  const edit = useAppStore((s) => s.editGraph);
  const graphEditable = useAppStore((s) => s.graphEditable);
  const paramsEditable = useAppStore((s) => s.paramsEditable);
  const entryId = useAppStore((s) => s.entryNodeId);
  const nodes = useAppStore((s) => s.nodes);
  const edges = useAppStore((s) => s.edges);
  const selectNode = useAppStore((s) => s.selectNode);
  const savePreset = useAppStore((s) => s.savePreset);

  const isAgent = node.type.startsWith("agent.");
  const isEntry = entryId === node.id;

  const [label, setLabel] = useState(node.label);
  const [role, setRole] = useState<NodeRole>(node.role);
  const [instructions, setInstructions] = useState(node.config.instructions ?? "");
  const [reuseSession, setReuseSession] = useState(node.config.reuseSession !== false);
  const [reviewerMode, setReviewerMode] = useState<"auto" | "refactor">(
    node.config.mode === "refactor" ? "refactor" : "auto",
  );
  const [structuredOutput, setStructuredOutput] = useState(Boolean(node.config.structuredOutput));
  const [timeoutSeconds, setTimeoutSeconds] = useState(
    node.config.timeoutSeconds !== undefined ? String(node.config.timeoutSeconds) : "",
  );
  const [maxReviewRetries, setMaxReviewRetries] = useState(
    node.config.maxReviewRetries !== undefined ? String(node.config.maxReviewRetries) : "2",
  );
  const [simCommand, setSimCommand] = useState(node.config.simCommand ?? "");
  const [seedMode, setSeedMode] = useState<"single" | "multi">(node.config.seedMode ?? "single");
  const [seedCount, setSeedCount] = useState(String(node.config.seedCount ?? 10));
  const [seedListText, setSeedListText] = useState((node.config.seedList ?? []).join(", "));
  const [seedWorkers, setSeedWorkers] = useState(String(node.config.seedWorkers ?? 4));
  const [seedRenderMode, setSeedRenderMode] = useState<"anomalies_and_median" | "none" | "all">(
    node.config.seedRenderMode ?? "anomalies_and_median",
  );
  const [watchdogEnabled, setWatchdogEnabled] = useState(node.config.watchdogEnabled !== false);
  const [watchdogInitialDelaySeconds, setWatchdogInitialDelaySeconds] = useState(
    String(node.config.watchdogInitialDelaySeconds ?? 300),
  );
  const [watchdogIntervalSeconds, setWatchdogIntervalSeconds] = useState(
    String(node.config.watchdogIntervalSeconds ?? 300),
  );
  const [watchdogOnStall, setWatchdogOnStall] = useState<"kill_and_feedback" | "warn_only">(
    node.config.watchdogOnStall ?? "kill_and_feedback",
  );
  const [watchdogConfidenceThreshold, setWatchdogConfidenceThreshold] = useState(
    String(node.config.watchdogConfidenceThreshold ?? 0.7),
  );
  const [watchdogNodeId, setWatchdogNodeId] = useState(node.config.watchdogNodeId ?? "");
  const selectedWatchdogId = nodes.some((n) => n.id === watchdogNodeId && n.type.startsWith("agent."))
    ? watchdogNodeId
    : "";
  const [checkCommand, setCheckCommand] = useState(node.config.checkCommand ?? "pytest -q");
  const [failMode, setFailMode] = useState<"retry_or_route" | "hard_fail">(
    node.config.failMode ?? "retry_or_route",
  );
  const [approvalPrompt, setApprovalPrompt] = useState(node.config.approvalPrompt ?? "");
  const [checklistText, setChecklistText] = useState((node.config.checklist ?? []).join("\n"));
  const [allowReject, setAllowReject] = useState(node.config.allowReject !== false);
  const [routingMode, setRoutingMode] = useState<"first_match" | "all_matches">(
    node.config.routingMode ?? "first_match",
  );
  const [unmatchedBehavior, setUnmatchedBehavior] = useState<"block" | "complete">(
    node.config.unmatchedBehavior ?? "block",
  );
  const [joinStrategy, setJoinStrategy] = useState<"all" | "any">(node.config.joinStrategy ?? "all");
  const [primaryMetric, setPrimaryMetric] = useState(node.config.primaryMetric ?? "");
  const [metricDirection, setMetricDirection] = useState<"" | MetricDirection>(node.config.metricDirection ?? "");
  const [passExpression, setPassExpression] = useState(node.config.passExpression ?? "");
  const [maxIterations, setMaxIterations] = useState(String(node.config.maxIterations ?? MAX_WORKFLOW_ITERATIONS));
  const [patience, setPatience] = useState(String(node.config.patience ?? 2));
  const [minImprovementPct, setMinImprovementPct] = useState(
    String(Math.round((node.config.minImprovementRatio ?? 0.02) * 1000) / 10),
  );

  const routerOutEdges = useMemo(
    () => (node.type === "control.router" ? edges.filter((e) => e.source === node.id) : []),
    [edges, node.id, node.type],
  );

  const [savingNode, setSavingNode] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  const handleSaveNode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!paramsEditable || savingNode) return;
    setSavingNode(true);
    setSavedNotice(false);
    try {
      const payload: Omit<RpcParams<"workflow/editGraph">, "runId"> = { action: "editNode", nodeId: node.id, label };
      if (isAgent) {
        if (graphEditable) payload.role = role;
        payload.instructions = instructions;
        payload.reuseSession = reuseSession;
        payload.timeoutSeconds = timeoutSeconds.trim() === "" ? "" : Number(timeoutSeconds);
        if (role === "reviewer") {
          payload.maxReviewRetries = maxReviewRetries.trim() === "" ? "" : Number(maxReviewRetries);
          payload.mode = reviewerMode;
          if (node.type === "agent.agy") payload.structuredOutput = structuredOutput;
        }
      } else if (node.type === "check.shell") {
        payload.checkCommand = checkCommand;
        payload.failMode = failMode;
        payload.timeoutSeconds = timeoutSeconds.trim() === "" ? "" : Number(timeoutSeconds);
        payload.maxReviewRetries = maxReviewRetries.trim() === "" ? "" : Number(maxReviewRetries);
      } else if (node.type === "sim.mujoco") {
        payload.simCommand = simCommand;
        payload.primaryMetric = primaryMetric;
        payload.metricDirection = metricDirection;
        payload.passExpression = passExpression;
        payload.timeoutSeconds = timeoutSeconds.trim() === "" ? "" : Number(timeoutSeconds);
        payload.seedMode = seedMode;
        if (seedMode === "multi") {
          payload.seedCount = seedCount.trim() === "" ? 10 : Number(seedCount);
          payload.seedWorkers = seedWorkers.trim() === "" ? 4 : Number(seedWorkers);
          payload.seedRenderMode = seedRenderMode;
          const explicitSeeds = seedListText
            .split(/[\s,，]+/)
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => Number(s))
            .filter((n) => Number.isInteger(n));
          payload.seedList = explicitSeeds.length > 0 ? explicitSeeds : "";
        }
        payload.watchdogEnabled = watchdogEnabled;
        if (watchdogEnabled) {
          payload.watchdogInitialDelaySeconds =
            watchdogInitialDelaySeconds.trim() === "" ? 300 : Number(watchdogInitialDelaySeconds);
          payload.watchdogIntervalSeconds =
            watchdogIntervalSeconds.trim() === "" ? 0 : Number(watchdogIntervalSeconds);
          payload.watchdogOnStall = watchdogOnStall;
          payload.watchdogConfidenceThreshold =
            watchdogConfidenceThreshold.trim() === "" ? 0.7 : Number(watchdogConfidenceThreshold);
          payload.watchdogNodeId = selectedWatchdogId;
        }
      } else if (node.type === "control.human_gate") {
        payload.approvalPrompt = approvalPrompt;
        payload.checklist = checklistText.split("\n").map((line) => line.trim()).filter(Boolean);
        payload.allowReject = allowReject;
      } else if (node.type === "control.router") {
        payload.routingMode = routingMode;
        payload.unmatchedBehavior = unmatchedBehavior;
      } else if (node.type === "control.join") {
        payload.joinStrategy = joinStrategy;
      } else if (node.type === "control.loop_gate") {
        payload.primaryMetric = primaryMetric;
        payload.metricDirection = metricDirection;
        payload.passExpression = passExpression;
        payload.maxIterations = Number(maxIterations);
        payload.patience = patience.trim() === "" ? "" : Number(patience);
        payload.minImprovementRatio =
          minImprovementPct.trim() === "" ? "" : Math.max(0, Number(minImprovementPct) / 100);
      }

      const res = await edit(payload);
      if (res.ok) {
        setSavedNotice(true);
        setTimeout(() => setSavedNotice(false), 1800);
      }
    } finally {
      setSavingNode(false);
    }
  };

  const handleDuplicate = async () => {
    const res = await edit({ action: "duplicateNode", nodeId: node.id });
    if (res.ok && res.nodeId) selectNode(res.nodeId);
  };

  return (
    <div className="space-y-3">
      <NodeRuntimeHeader node={node} isEntry={isEntry} />

      {!graphEditable && paramsEditable && (
        <div className="rounded-lg border border-[#2d4568] bg-[#121c2b] px-2.5 py-1.5 text-[10.5px] text-[#93c5fd]">
          暂停态支持热编辑节点参数，保存后自下次节点执行生效。
        </div>
      )}

      <form onSubmit={handleSaveNode} className="space-y-2.5">
        <label className="block space-y-1 text-[11px] text-[#9aa4b4]">
          <span>节点名称</span>
          <input
            className={inputClass}
            value={label}
            required
            disabled={!paramsEditable}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>

        {isAgent && (
          <AgentNodeForm
            node={node}
            isEntry={isEntry}
            graphEditable={graphEditable}
            paramsEditable={paramsEditable}
            role={role}
            setRole={setRole}
            instructions={instructions}
            setInstructions={setInstructions}
            timeoutSeconds={timeoutSeconds}
            setTimeoutSeconds={setTimeoutSeconds}
            maxReviewRetries={maxReviewRetries}
            setMaxReviewRetries={setMaxReviewRetries}
            reuseSession={reuseSession}
            setReuseSession={setReuseSession}
            reviewerMode={reviewerMode}
            setReviewerMode={setReviewerMode}
            structuredOutput={structuredOutput}
            setStructuredOutput={setStructuredOutput}
          />
        )}

        {node.type === "check.shell" && (
          <CheckNodeForm
            paramsEditable={paramsEditable}
            checkCommand={checkCommand}
            setCheckCommand={setCheckCommand}
            failMode={failMode}
            setFailMode={setFailMode}
            timeoutSeconds={timeoutSeconds}
            setTimeoutSeconds={setTimeoutSeconds}
            maxReviewRetries={maxReviewRetries}
            setMaxReviewRetries={setMaxReviewRetries}
          />
        )}

        {node.type === "sim.mujoco" && (
          <SimNodeForm
            nodes={nodes}
            paramsEditable={paramsEditable}
            seedMode={seedMode}
            setSeedMode={setSeedMode}
            seedCount={seedCount}
            setSeedCount={setSeedCount}
            seedWorkers={seedWorkers}
            setSeedWorkers={setSeedWorkers}
            seedListText={seedListText}
            setSeedListText={setSeedListText}
            seedRenderMode={seedRenderMode}
            setSeedRenderMode={setSeedRenderMode}
            simCommand={simCommand}
            setSimCommand={setSimCommand}
            primaryMetric={primaryMetric}
            setPrimaryMetric={setPrimaryMetric}
            metricDirection={metricDirection}
            setMetricDirection={setMetricDirection}
            timeoutSeconds={timeoutSeconds}
            setTimeoutSeconds={setTimeoutSeconds}
            passExpression={passExpression}
            setPassExpression={setPassExpression}
            watchdogEnabled={watchdogEnabled}
            setWatchdogEnabled={setWatchdogEnabled}
            selectedWatchdogId={selectedWatchdogId}
            setWatchdogNodeId={setWatchdogNodeId}
            watchdogInitialDelaySeconds={watchdogInitialDelaySeconds}
            setWatchdogInitialDelaySeconds={setWatchdogInitialDelaySeconds}
            watchdogIntervalSeconds={watchdogIntervalSeconds}
            setWatchdogIntervalSeconds={setWatchdogIntervalSeconds}
            watchdogOnStall={watchdogOnStall}
            setWatchdogOnStall={setWatchdogOnStall}
            watchdogConfidenceThreshold={watchdogConfidenceThreshold}
            setWatchdogConfidenceThreshold={setWatchdogConfidenceThreshold}
          />
        )}

        {(node.type === "control.human_gate" ||
          node.type === "control.router" ||
          node.type === "control.join" ||
          node.type === "control.loop_gate") && (
          <ControlNodeForm
            node={node}
            nodes={nodes}
            routerOutEdges={routerOutEdges}
            graphEditable={graphEditable}
            paramsEditable={paramsEditable}
            onOpenEdge={onOpenEdge}
            onStartConnectFrom={onStartConnectFrom}
            approvalPrompt={approvalPrompt}
            setApprovalPrompt={setApprovalPrompt}
            checklistText={checklistText}
            setChecklistText={setChecklistText}
            allowReject={allowReject}
            setAllowReject={setAllowReject}
            routingMode={routingMode}
            setRoutingMode={setRoutingMode}
            unmatchedBehavior={unmatchedBehavior}
            setUnmatchedBehavior={setUnmatchedBehavior}
            joinStrategy={joinStrategy}
            setJoinStrategy={setJoinStrategy}
            primaryMetric={primaryMetric}
            setPrimaryMetric={setPrimaryMetric}
            metricDirection={metricDirection}
            setMetricDirection={setMetricDirection}
            passExpression={passExpression}
            setPassExpression={setPassExpression}
            maxIterations={maxIterations}
            setMaxIterations={setMaxIterations}
            patience={patience}
            setPatience={setPatience}
            minImprovementPct={minImprovementPct}
            setMinImprovementPct={setMinImprovementPct}
          />
        )}

        {paramsEditable && (
          <div className="pt-1 space-y-1.5">
            <button type="submit" disabled={savingNode} className={`${primaryBtnClass} w-full`}>
              {savedNotice ? (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>已保存节点配置</span>
                </>
              ) : (
                <span>{savingNode ? "保存中…" : graphEditable ? "保存节点修改" : "热更新节点参数"}</span>
              )}
            </button>

            {graphEditable && (
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  className={btnClass}
                  disabled={isEntry || isCompanionRole(node.role)}
                  title={
                    isEntry
                      ? "已是入口节点"
                      : isCompanionRole(node.role)
                        ? "伴随节点独立于执行流，无需设为入口"
                        : "将该节点设为入口"
                  }
                  onClick={() => void edit({ action: "setEntry", nodeId: node.id })}
                >
                  <Flag className="w-3 h-3" />
                  <span>{isEntry ? "入口" : "设入口"}</span>
                </button>
                <button type="button" className={btnClass} onClick={() => void handleDuplicate()}>
                  <Copy className="w-3 h-3" />
                  <span>复制</span>
                </button>
                <button
                  type="button"
                  className={dangerBtnClass}
                  disabled={isEntry}
                  title={isEntry ? "请先把其他节点设为入口后再删除" : "删除该节点及其连线"}
                  onClick={() => void edit({ action: "removeNode", nodeId: node.id })}
                >
                  <Trash2 className="w-3 h-3" />
                  <span>删除</span>
                </button>
              </div>
            )}
          </div>
        )}
      </form>

      <PresetManager nodeId={node.id} defaultName={label || node.label} onSavePreset={savePreset} />
    </div>
  );
};
