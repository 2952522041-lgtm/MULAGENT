import { z } from "zod";
import { AgentRuntimeSchema } from "./models.js";
import { WorkspaceDetailsSchema, WorkspaceModeSchema, WorkspaceRoleSchema, type WorkspaceMember } from "./workspace.js";

export function routedMeetingMentions(text: string, members: Pick<WorkspaceMember, "id" | "name">[], explicit: string[] = [], followups = false) {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const aliases = new Map<string, string[]>();
  for (const member of members) {
    for (const alias of new Set([member.name.toLowerCase(), member.id.toLowerCase()])) {
      aliases.set(alias, [...(aliases.get(alias) ?? []), member.id]);
    }
  }
  aliases.set("all", ["all"]);
  const selected = new Set<string>();
  function select(value: string, explicitId = false) {
    const ids = aliases.get(value.replace(/^@/, "").toLowerCase());
    if (!ids) throw new Error(`频道内找不到成员 ${value}`);
    const direct = ids.find(id => id === value);
    if (ids.length === 1) selected.add(ids[0]!);
    else if (direct && (explicitId || !ids.some(id => selected.has(id)))) selected.add(direct);
    else if (!followups && !ids.some(id => selected.has(id))) throw new Error(`有多个成员名为 ${value}，请从 @ 列表选择成员`);
  }
  for (const id of explicit) select(id, true);
  const names = [...aliases.keys()].sort((a, b) => b.length - a.length).map(escape).join("|");
  const match = new RegExp(`(?<![\\w@])@(${names})(?![\\w-])`, "giu");
  const prose = followups ? text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`/g, " ") : text;
  for (const m of prose.matchAll(match)) {
    if (!followups || m[1]!.toLowerCase() !== "all") select(m[1]!);
  }
  if (followups) {
    const ask = new RegExp(`(?:请|需要|希望)\\s*@?(${names})\\s*(?:再|来|继续)?(?:回应|回复|确认|解释|补充|复核|回答)`, "giu");
    for (const m of prose.matchAll(ask)) select(m[1]!);
  }
  return [...selected];
}

const id = z.string().trim().min(1).max(120);
const rounds = z.number().int().min(1).max(5);
const members = id.array().min(1).max(24);
const requestId = z.string().uuid();
const mode = WorkspaceModeSchema;
const seq = z.number().int().nonnegative();
const content = z.string().trim().min(1).max(8000);
const ok = z.object({ ok: z.boolean() });
const channel = z.object({ channelId: id });
const dm = z.object({ projectId: id, channelId: id.optional(), memberId: id });
export type MeetingDmScope = z.infer<typeof dm>;

export const MeetingChannelSchema = z.object({
  id, projectId: id, name: id, memberIds: id.array().max(24), maxRounds: rounds.default(3),
  createdAt: z.number(), updatedAt: z.number(),
});
export type MeetingChannel = z.infer<typeof MeetingChannelSchema>;

const tool = z.object({ id: z.string(), name: z.string(), ok: z.boolean().optional(), summary: z.string().optional() });
export const MeetingLiveSpeakerSchema = z.object({
  memberId: id, speaker: z.string(), role: WorkspaceRoleSchema, text: z.string(), thinking: z.string().optional(),
  status: z.string().optional(), toolCalls: tool.array().optional(),
});
export type MeetingLiveSpeaker = z.infer<typeof MeetingLiveSpeakerSchema>;

const message = z.object({
  seq, author: z.string(), text: z.string(), time: z.number(),
  toolCalls: tool.array().optional(), workspaceId: id.optional(), workspaceMode: mode.optional(),
});
export const MeetingMessageSchema = message.extend({
  channelId: id, kind: z.enum(["user", "agent", "system", "error", "handoff"]), memberId: id.optional(),
  role: WorkspaceRoleSchema.optional(), runtime: AgentRuntimeSchema.optional(), model: z.string().optional(),
  conclusion: z.boolean().optional(), round: rounds.optional(), mentions: id.array().optional(),
});
export type MeetingMessage = z.infer<typeof MeetingMessageSchema>;
export const MeetingDmMessageSchema = message.extend({ kind: z.enum(["user", "agent", "system", "error", "synced", "handoff"]) });
export type MeetingDmMessage = z.infer<typeof MeetingDmMessageSchema>;

const handoff = { mode, requireReview: z.boolean().optional(), goal: content.max(4000), requestId };
export const meetingRpcMethods = {
  "meeting/channels": { params: z.object({ projectId: id }), result: MeetingChannelSchema.extend({
    running: z.boolean(), currentSpeaker: z.string().nullable(), lastMessage: z.string().nullable(), lastMessageAt: z.number().nullable(),
  }).array() },
  "meeting/createChannel": { params: z.object({ projectId: id, name: id, memberIds: members, maxRounds: rounds.optional() }), result: MeetingChannelSchema },
  "meeting/updateChannel": { params: channel.extend({ name: id.optional(), memberIds: members.optional(), maxRounds: rounds.optional() }), result: MeetingChannelSchema },
  "meeting/deleteChannel": { params: channel, result: ok },
  "meeting/state": { params: channel, result: z.object({ channel: MeetingChannelSchema, messages: MeetingMessageSchema.array(),
    running: z.boolean(), currentRound: seq, maxRounds: rounds, activeSpeakers: MeetingLiveSpeakerSchema.array() }) },
  "meeting/send": { params: channel.extend({ text: content, mentions: id.array().max(25).optional(),
    mode: z.enum(["auto", "direct", "roundtable"]).optional(), requestId }), result: ok },
  "meeting/stop": { params: channel, result: ok },
  "meeting/handoff": { params: channel.extend({ ...handoff, memberId: id.optional(), through: seq }), result: WorkspaceDetailsSchema },
  "meeting/dmState": { params: dm, result: z.object({ messages: MeetingDmMessageSchema.array(), running: z.boolean(),
    live: MeetingLiveSpeakerSchema.nullable(), startedAt: z.number().nullable(), context: z.string(), channelName: z.string().optional() }) },
  "meeting/dmSend": { params: dm.extend({ text: content, requestId }), result: ok },
  "meeting/dmStop": { params: dm, result: ok },
  "meeting/dmSyncToChannel": { params: dm.extend({ channelId: id, summary: content, requestId }), result: ok },
  "meeting/dmHandoff": { params: dm.extend({ ...handoff, targetMemberId: id.optional() }), result: WorkspaceDetailsSchema },
} as const;
