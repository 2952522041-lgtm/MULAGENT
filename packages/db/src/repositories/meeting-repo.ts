import type Database from "better-sqlite3";
import type { MeetingChannel, MeetingMessage, MeetingDmMessage, MeetingDmScope } from "@simflow/protocol";

type Stored<T> = T & { requestHash?: string };
type MessageRow = { seq: number; data: string };
function decode<T>(row: MessageRow): T { return { ...JSON.parse(row.data), seq: row.seq }; }
const dmWhere = "project_id = ? AND channel_id IS ? AND member_id = ?";
const dmArgs = (scope: MeetingDmScope) => [scope.projectId, scope.channelId ?? null, scope.memberId];

export class MeetingRepository {
  constructor(private readonly db: Database.Database) {}

  channels(projectId: string) {
    const rows = this.db.prepare(`SELECT c.data, m.data AS recent FROM meeting_channels c
      LEFT JOIN meeting_messages m ON m.seq = (SELECT max(seq) FROM meeting_messages WHERE channel_id = c.id)
      WHERE c.project_id = ? ORDER BY c.rowid`).all(projectId) as Array<{ data: string; recent: string | null }>;
    return rows.map(row => {
      const recent: MeetingMessage | null = row.recent ? JSON.parse(row.recent) : null;
      return { ...JSON.parse(row.data) as MeetingChannel, lastMessage: recent?.text.slice(0, 180) ?? null, lastMessageAt: recent?.time ?? null };
    });
  }

  channel(id: string): MeetingChannel | undefined {
    const row = this.db.prepare("SELECT data FROM meeting_channels WHERE id = ?").pluck().get(id) as string | undefined;
    return row ? JSON.parse(row) : undefined;
  }

  saveChannel(channel: MeetingChannel) {
    this.db.prepare(`INSERT INTO meeting_channels (id, project_id, data) VALUES (?,?,?)
      ON CONFLICT (id) DO UPDATE SET data = excluded.data`).run(channel.id, channel.projectId, JSON.stringify(channel));
    return channel;
  }

  deleteChannel(id: string) { this.db.prepare("DELETE FROM meeting_channels WHERE id = ?").run(id); }

  messages(channelId: string): MeetingMessage[] {
    const rows = this.db.prepare("SELECT seq,data FROM meeting_messages WHERE channel_id = ? ORDER BY seq").all(channelId) as MessageRow[];
    return rows.map(row => decode<MeetingMessage>(row));
  }

  request(channelId: string, requestId: string): Stored<MeetingMessage> | undefined {
    const row = this.db.prepare("SELECT seq,data FROM meeting_messages WHERE channel_id = ? AND request_id = ?").get(channelId, requestId) as MessageRow | undefined;
    return row && decode(row);
  }

  append(channelId: string, message: Stored<Omit<MeetingMessage, "seq" | "time" | "channelId">>, requestId?: string) {
    const data = { ...message, channelId, time: Date.now() };
    const result = this.db.prepare("INSERT INTO meeting_messages (channel_id,request_id,data) VALUES (?,?,?)")
      .run(channelId, requestId ?? null, JSON.stringify(data));
    return { ...data, seq: Number(result.lastInsertRowid) };
  }

  dmMessages(scope: MeetingDmScope): MeetingDmMessage[] {
    const rows = this.db.prepare(`SELECT seq,data FROM meeting_dm_messages WHERE ${dmWhere} ORDER BY seq`).all(...dmArgs(scope)) as MessageRow[];
    return rows.map(row => decode<MeetingDmMessage>(row));
  }

  dmRequest(scope: MeetingDmScope, requestId: string): Stored<MeetingDmMessage> | undefined {
    const row = this.db.prepare(`SELECT seq,data FROM meeting_dm_messages WHERE ${dmWhere} AND request_id = ?`)
      .get(...dmArgs(scope), requestId) as MessageRow | undefined;
    return row && decode(row);
  }

  appendDm(scope: MeetingDmScope, message: Stored<Omit<MeetingDmMessage, "seq" | "time">>, requestId?: string) {
    const data = { ...message, time: Date.now() };
    const result = this.db.prepare("INSERT INTO meeting_dm_messages (project_id,channel_id,member_id,request_id,data) VALUES (?,?,?,?,?)")
      .run(...dmArgs(scope), requestId ?? null, JSON.stringify(data));
    return { ...data, seq: Number(result.lastInsertRowid) };
  }
}
