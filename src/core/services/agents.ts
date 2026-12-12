import { desc, eq } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import type { Actor } from "../actor";
import type { Db } from "../db/client";
import { agentCalls, agents } from "../db/schema";
import { forbidden, invalid, notFound } from "../errors";
import { newId } from "../ids";
import { normalizeDisabledTools, type ToolInfo } from "../tools";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * 接入一个 Agent。密钥只在这里返回一次，数据库里只保存它的校验值。
 * 只有站长能调用。
 */
export function createAgent(db: Db, actor: Actor, name: string) {
  if (actor.kind !== "owner") throw forbidden("只有站长可以接入新的 Agent。");
  const trimmed = name.trim();
  if (!trimmed) throw invalid("Agent 需要一个名称。");
  const token = `gly_${randomBytes(24).toString("base64url")}`;
  const row = {
    id: newId(),
    name: trimmed,
    tokenHash: hashToken(token),
    disabled: false,
    disabledTools: [],
    lastSeenAt: null,
    createdAt: new Date(),
  };
  db.insert(agents).values(row).run();
  return { agent: { id: row.id, name: row.name }, token };
}

/** 用密钥换取身份。密钥无效或 Agent 已停用时返回 null。 */
export function authenticateAgent(db: Db, token: string): Extract<Actor, { kind: "agent" }> | null {
  if (!token.startsWith("gly_")) return null;
  const agent = db.select().from(agents).where(eq(agents.tokenHash, hashToken(token))).get();
  if (!agent || agent.disabled) return null;
  db.update(agents).set({ lastSeenAt: new Date() }).where(eq(agents.id, agent.id)).run();
  return { kind: "agent", id: agent.id, name: agent.name };
}

export function listAgents(db: Db) {
  return db
    .select({
      id: agents.id,
      name: agents.name,
      disabled: agents.disabled,
      disabledTools: agents.disabledTools,
      canPublish: agents.canPublish,
      canDelete: agents.canDelete,
      lastSeenAt: agents.lastSeenAt,
      createdAt: agents.createdAt,
    })
    .from(agents)
    .orderBy(desc(agents.createdAt))
    .all();
}

/** 站长对某个 Agent 关掉一部分工具。运营流程离不开的工具关不掉。传空数组表示全部打开。 */
export function setAgentDisabledTools(db: Db, actor: Actor, agentId: string, toolNames: string[], tools?: ToolInfo[]): string[] {
  if (actor.kind !== "owner") throw forbidden("只有站长可以调整 Agent 能用哪些工具。");
  const disabledTools = normalizeDisabledTools(toolNames, tools);
  const result = db.update(agents).set({ disabledTools }).where(eq(agents.id, agentId)).run();
  if (result.changes === 0) throw notFound(`Agent ${agentId} 不存在。`);
  return disabledTools;
}

/** 某个 Agent 被关掉的工具。 */
export function disabledToolsOf(db: Db, agentId: string): Set<string> {
  const row = db.select({ disabledTools: agents.disabledTools }).from(agents).where(eq(agents.id, agentId)).get();
  return new Set(row?.disabledTools ?? []);
}

/**
 * 给一个 Agent 开或关"直接上线"的权限。默认是关的。
 *
 * 开的通常是站长自己在旁边用的那个（比如电脑上的 Claude Code）：人就在跟前，
 * 写完还要去后台点一次批准只是麻烦。定时自己跑的那个该留着关，让它提交审阅。
 */
export function setAgentCanPublish(db: Db, actor: Actor, agentId: string, canPublish: boolean) {
  if (actor.kind !== "owner") throw forbidden("只有站长可以给 Agent 开直接上线的权限。");
  const result = db.update(agents).set({ canPublish }).where(eq(agents.id, agentId)).run();
  if (result.changes === 0) throw notFound(`Agent ${agentId} 不存在。`);
}

export function setAgentCanDelete(db: Db, actor: Actor, agentId: string, canDelete: boolean) {
  if (actor.kind !== "owner") throw forbidden("只有站长可以调整 Agent 的删除文章权限。");
  const result = db.update(agents).set({ canDelete }).where(eq(agents.id, agentId)).run();
  if (result.changes === 0) throw notFound(`Agent ${agentId} 不存在。`);
}

/** 每次操作都查当前授权，站长收回后无需重新连接。 */
export function assertAgentPermission(db: Pick<Db, "select">, actor: Actor, permission: "canPublish" | "canDelete") {
  if (actor.kind === "owner") return;
  const agent = db.select({ allowed: agents[permission], disabled: agents.disabled }).from(agents).where(eq(agents.id, actor.id)).get();
  if (agent?.disabled) throw forbidden("这个 Agent 已停用。");
  if (agent?.allowed) return;
  if (permission === "canDelete") throw forbidden("需要站长在后台给这个 Agent 打开删除文章权限。");
  throw forbidden("你没有直接上线的权限。需要站长在后台给这个 Agent 打开直接上线权限。变更集可以用 submit_change_set 提交审阅。");
}

export function setAgentDisabled(db: Db, actor: Actor, agentId: string, disabled: boolean) {
  if (actor.kind !== "owner") throw forbidden("只有站长可以停用或启用 Agent。");
  db.update(agents).set({ disabled }).where(eq(agents.id, agentId)).run();
}

export function logAgentCall(db: Db, agentId: string, tool: string, error?: string) {
  db.insert(agentCalls)
    .values({ id: newId(), agentId, tool, ok: !error, error: error ?? null, createdAt: new Date() })
    .run();
}

export function recentAgentCalls(db: Db, limit = 30) {
  return db
    .select({
      id: agentCalls.id,
      agentName: agents.name,
      tool: agentCalls.tool,
      ok: agentCalls.ok,
      error: agentCalls.error,
      createdAt: agentCalls.createdAt,
    })
    .from(agentCalls)
    .innerJoin(agents, eq(agentCalls.agentId, agents.id))
    .orderBy(desc(agentCalls.createdAt))
    .limit(limit)
    .all();
}

/** 重新生成访问密钥。原来的密钥立即失效。只有站长可以。 */
export function regenerateAgentToken(db: Db, actor: Actor, agentId: string) {
  if (actor.kind !== "owner") throw forbidden("只有站长可以重新生成密钥。");
  const agent = db.select().from(agents).where(eq(agents.id, agentId)).get();
  if (!agent) throw notFound("Agent 不存在。");
  const token = `gly_${randomBytes(24).toString("base64url")}`;
  db.update(agents).set({ tokenHash: hashToken(token) }).where(eq(agents.id, agentId)).run();
  return { agent: { id: agent.id, name: agent.name }, token };
}
