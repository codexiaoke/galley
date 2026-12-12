import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER, type Actor } from "../actor";
import { openDb, type Db } from "../db/client";
import { agentCalls, documentRevisions, refs } from "../db/schema";
import { GalleyError } from "../errors";
import { authenticateAgent, createAgent, disabledToolsOf, listAgents, setAgentCanDelete, setAgentCanPublish, setAgentDisabled, setAgentDisabledTools } from "../services/agents";
import { decideChangeSet, findChangeSet, openChangeSet, publishChangeSet, submitChangeSet, withdrawChangeSet } from "../services/changeSets";
import { createBlock, getBlockView, setBlockVisibility } from "../services/blocks";
import { addComment, listComments } from "../services/comments";
import { createDocumentAsOwner, deleteDocument, editDocumentAsOwner, getPublishedDocument, listDocuments, saveDocument, setDocumentPublished } from "../services/documents";
import { claimTopic, createTopic, decideTopic, listTopics } from "../services/topics";
import { listOperationLog } from "../services/oplog";
import { updateSiteSettings } from "../services/settings";
import {
  getDefaultSkill,
  getSkill,
  listSkills,
  listSkillSuggestions,
  resetSkill,
  resolveSkillSuggestion,
  saveSkill,
  skillHistory,
  suggestSkillChange,
} from "../services/skills";
import { TOOLS as ALL_TOOLS } from "../tools";
import { createMcpServer, registeredTools } from "../../mcp/server";

const TOOLS = ALL_TOOLS;
let db: Db;
let agent: Extract<Actor, { kind: "agent" }>;

function expectError(fn: () => unknown, code: GalleyError["code"], pattern?: RegExp) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(GalleyError);
    expect((e as GalleyError).code).toBe(code);
    if (pattern) expect((e as GalleyError).message).toMatch(pattern);
    return;
  }
  throw new Error("预期会抛出错误，但没有");
}

beforeEach(() => {
  db = openDb(":memory:");
  agent = authenticateAgent(db, createAgent(db, OWNER, "测试 Agent").token)!;
});

describe("技能", () => {
  it("没改过时用程序自带的默认技能", () => {
    const names = listSkills(db).map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["overview", "writing", "markup", "knowledge", "materials"]));
    expect(listSkills(db).every((s) => s.source === "default")).toBe(true);
    expect(getSkill(db, "overview")!.content).toContain("get_next_tasks");
    expect(getSkill(db, "../../etc/passwd")).toBeUndefined();
  });

  it("站长修改后以修改的为准，每次保存留一个版本；Agent 不能改", () => {
    expectError(() => saveSkill(db, agent, { name: "writing", description: "x", body: "被 Agent 改掉" }), "forbidden", /suggest_skill_change/);
    saveSkill(db, OWNER, { name: "writing", description: "写作要求", body: "第一版的要求。", note: "先写个简单的" });
    saveSkill(db, OWNER, { name: "writing", description: "写作要求", body: "第二版的要求。", note: "补了一条" });

    const skill = getSkill(db, "writing")!;
    expect(skill.source).toBe("modified");
    expect(skill.content).toBe("第二版的要求。");
    expect(skillHistory(db, "writing").map((r) => r.note)).toEqual(["补了一条", "先写个简单的"]);
    // 默认版本还在，可以用来对比和恢复。
    expect(getDefaultSkill("writing")!.body).not.toBe("第二版的要求。");
  });

  it("恢复默认会丢掉修改；站长自己新建的技能恢复默认就是删除", () => {
    saveSkill(db, OWNER, { name: "writing", description: "写作要求", body: "改过的。" });
    saveSkill(db, OWNER, { name: "fact-check", description: "核实事实的做法", body: "每个数字都要有来源。" });
    expect(listSkills(db).find((s) => s.name === "fact-check")?.source).toBe("custom");

    expectError(() => resetSkill(db, agent, "writing"), "forbidden");
    resetSkill(db, OWNER, "writing");
    expect(getSkill(db, "writing")!.source).toBe("default");
    resetSkill(db, OWNER, "fact-check");
    expect(getSkill(db, "fact-check")).toBeUndefined();
    expectError(() => resetSkill(db, OWNER, "overview"), "not_found");
    // 历史还在。
    expect(skillHistory(db, "fact-check")).toHaveLength(1);
  });

  it("拒绝不合法的名字、空内容和空说明", () => {
    expectError(() => saveSkill(db, OWNER, { name: "Bad Name", description: "x", body: "x" }), "invalid", /小写字母/);
    expectError(() => saveSkill(db, OWNER, { name: "ok", description: "x", body: "  " }), "invalid");
    expectError(() => saveSkill(db, OWNER, { name: "ok", description: " ", body: "x" }), "invalid", /一句说明/);
  });

  it("技能里由程序生成的部分，站长改过之后仍然会填上", () => {
    saveSkill(db, OWNER, { name: "markup", description: "正文写法", body: "可用的组件：\n\n{{components}}" });
    const skill = getSkill(db, "markup")!;
    expect(skill.body).toContain("{{components}}");
    expect(skill.content).toContain("callout");
    expect(skill.content).not.toContain("{{components}}");
  });
});

describe("技能的修改建议", () => {
  it("Agent 提建议不会改变技能；站长处理后从待处理里消失", () => {
    const before = getSkill(db, "writing")!.content;
    const { suggestionId } = suggestSkillChange(db, agent, { skill: "writing", suggestion: "加一条：开头不要铺垫。", reason: "连续两次因为开头被打回" });
    expect(getSkill(db, "writing")!.content).toBe(before);

    const [open] = listSkillSuggestions(db);
    expect(open).toMatchObject({ skillName: "writing", suggestion: "加一条：开头不要铺垫。", agentName: "测试 Agent" });
    expectError(() => resolveSkillSuggestion(db, agent, suggestionId, "done"), "forbidden");
    resolveSkillSuggestion(db, OWNER, suggestionId, "done");
    expect(listSkillSuggestions(db)).toHaveLength(0);
    expect(listSkillSuggestions(db, "done")).toHaveLength(1);
  });

  it("只有 Agent 能提；技能要存在；内容不能为空；不能刷屏", () => {
    expectError(() => suggestSkillChange(db, OWNER, { skill: "writing", suggestion: "x" }), "forbidden");
    expectError(() => suggestSkillChange(db, agent, { skill: "nope", suggestion: "x" }), "not_found", /可用的技能/);
    expectError(() => suggestSkillChange(db, agent, { skill: "writing", suggestion: "  " }), "invalid");
    for (let i = 0; i < 10; i++) suggestSkillChange(db, agent, { skill: "writing", suggestion: `建议 ${i}` });
    expectError(() => suggestSkillChange(db, agent, { skill: "writing", suggestion: "第 11 条" }), "invalid", /先不要再提/);
  });
});

describe("按 Agent 开关工具", () => {
  it("清单和实际注册的工具一致，没有重复", () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(registeredTools(createMcpServer(db, agent)).sort()).toEqual([...names].sort());
  });

  it("关掉的工具不会注册；离不开的工具关不掉；不认识的名字被忽略", () => {
    expectError(() => setAgentDisabledTools(db, agent, agent.id, ["add_material"]), "forbidden");
    const saved = setAgentDisabledTools(db, OWNER, agent.id, ["add_material", "get_block", "get_next_tasks", "no_such_tool", "add_material"]);
    expect(saved).toEqual(["add_material", "get_block"]);
    expect([...disabledToolsOf(db, agent.id)].sort()).toEqual(["add_material", "get_block"]);
    expect(listAgents(db)[0].disabledTools).toEqual(["add_material", "get_block"]);

    const tools = registeredTools(createMcpServer(db, agent));
    expect(tools).not.toContain("add_material");
    expect(tools).not.toContain("get_block");
    expect(tools).toContain("get_next_tasks");
    expect(tools).toHaveLength(TOOLS.length - 2);

    // 别的 Agent 不受影响。
    const other = authenticateAgent(db, createAgent(db, OWNER, "另一个").token)!;
    expect(registeredTools(createMcpServer(db, other))).toHaveLength(TOOLS.length);

    setAgentDisabledTools(db, OWNER, agent.id, []);
    expect(registeredTools(createMcpServer(db, agent))).toHaveLength(TOOLS.length);
  });

  it("单独授权的工具都能关掉，仍不开放批准、留言、修改技能和权限", () => {
    const controlled = ["decide_topic", "delete_document", "publish_change_set", "set_document_published"];
    const sensitive = /approve|publish|decide|message|save_skill|update_skill|delete|permission|token/;
    expect(TOOLS.filter((t) => sensitive.test(t.name)).map((t) => t.name).sort()).toEqual(controlled);
    expect(setAgentDisabledTools(db, OWNER, agent.id, controlled)).toEqual(controlled);
    const registered = registeredTools(createMcpServer(db, agent));
    for (const name of controlled) expect(registered).not.toContain(name);
  });
});

function publishedArticle(slug = "post", body = "正文。", title = "文章") {
  const result = createDocumentAsOwner(db, OWNER, { kind: "article", slug, title, body });
  if (!result.saved) throw new Error("保存失败");
  return result.documentId;
}

describe("决定选题和管理文章", () => {
  it("直接上线权限同时控制选题和上下线，收回后立即失效", () => {
    const topic = createTopic(db, agent, { title: "候选" });
    const id = publishedArticle();
    const denied = () => {
      expectError(() => decideTopic(db, agent, topic.id, "accept"), "forbidden", /直接上线/);
      expectError(() => decideTopic(db, agent, topic.id, "drop"), "forbidden", /直接上线/);
      expectError(() => setDocumentPublished(db, agent, id, false), "forbidden", /直接上线/);
      expectError(() => setDocumentPublished(db, agent, id, true), "forbidden", /直接上线/);
    };
    denied();
    setAgentCanPublish(db, OWNER, agent.id, true);
    decideTopic(db, agent, topic.id, "drop");
    expect(listTopics(db)[0].status).toBe("dropped");
    decideTopic(db, agent, topic.id, "accept");
    expect(listTopics(db)[0].status).toBe("accepted");
    setDocumentPublished(db, agent, id, false);
    expect(getPublishedDocument(db, "post")).toBeUndefined();
    setDocumentPublished(db, agent, id, true);
    expect(getPublishedDocument(db, "post")?.id).toBe(id);
    setAgentCanPublish(db, OWNER, agent.id, false);
    denied();
  });

  it("已认证的 Agent 停用后不能采纳选题、上下线或删除文档，重新启用后权限恢复", () => {
    const topic = createTopic(db, agent, { title: "候选" });
    const id = publishedArticle();
    setAgentCanPublish(db, OWNER, agent.id, true);
    setAgentCanDelete(db, OWNER, agent.id, true);
    setAgentDisabled(db, OWNER, agent.id, true);
    expectError(() => decideTopic(db, agent, topic.id, "accept"), "forbidden", /停用/);
    expectError(() => setDocumentPublished(db, agent, id, false), "forbidden", /停用/);
    setDocumentPublished(db, OWNER, id, false);
    expectError(() => setDocumentPublished(db, agent, id, true), "forbidden", /停用/);
    expectError(() => deleteDocument(db, agent, id), "forbidden", /停用/);
    expect(listTopics(db)[0].status).toBe("proposed");
    expect(listDocuments(db)[0].status).toBe("unpublished");

    setAgentDisabled(db, OWNER, agent.id, false);
    decideTopic(db, agent, topic.id, "accept");
    expect(listTopics(db)[0].status).toBe("accepted");
    setDocumentPublished(db, agent, id, true);
    expect(getPublishedDocument(db, "post")?.id).toBe(id);
    setDocumentPublished(db, agent, id, false);
    deleteDocument(db, agent, id);
    expect(listDocuments(db)).toEqual([]);
  });

  it("有权限也不能改在写或已写完的选题，不能上线未批准的草稿", () => {
    setAgentCanPublish(db, OWNER, agent.id, true);
    const topic = createTopic(db, OWNER, { title: "在写" });
    const { changeSet } = claimTopic(db, agent, topic.id);
    expectError(() => decideTopic(db, agent, topic.id, "drop"), "conflict", /在写/);
    const draft = saveDocument(db, agent, { changeSetId: changeSet.id, kind: "article", slug: "post", title: "文章", body: "正文。" });
    if (!draft.saved) throw new Error("保存失败");
    expectError(() => setDocumentPublished(db, agent, draft.documentId, true), "conflict", /还没有批准过/);
    publishChangeSet(db, agent, changeSet.id);
    expectError(() => decideTopic(db, agent, topic.id, "accept"), "conflict", /写完/);
  });

  it("删除权限独立、按 Agent 授予和收回，只有站长能改；已上线不能删", () => {
    const id = publishedArticle();
    expect(listAgents(db)[0].canDelete).toBe(false);
    expectError(() => setAgentCanDelete(db, agent, agent.id, true), "forbidden");
    setAgentCanPublish(db, OWNER, agent.id, true);
    expectError(() => deleteDocument(db, agent, id), "forbidden", /删除文章/);
    setAgentCanPublish(db, OWNER, agent.id, false);
    setAgentCanDelete(db, OWNER, agent.id, true);
    expectError(() => setDocumentPublished(db, agent, id, false), "forbidden");
    expectError(() => deleteDocument(db, agent, id), "conflict", /先下线/);
    expectError(() => deleteDocument(db, OWNER, id), "conflict", /先下线/);
    setDocumentPublished(db, OWNER, id, false);
    const other = authenticateAgent(db, createAgent(db, OWNER, "另一个").token)!;
    expectError(() => deleteDocument(db, other, id), "forbidden");
    setAgentCanDelete(db, OWNER, agent.id, false);
    expectError(() => deleteDocument(db, agent, id), "forbidden");
    setAgentCanDelete(db, OWNER, agent.id, true);
    deleteDocument(db, agent, id);
    expectError(() => deleteDocument(db, agent, id), "not_found");
  });

  it("进行中、待审、已打回都不能删除，撤回后站长可以删除未上线的页面", () => {
    const cs = openChangeSet(db, agent, { kind: "page", title: "关于页" });
    const page = saveDocument(db, agent, { changeSetId: cs.id, kind: "page", slug: "about", title: "关于", body: "正文。" });
    if (!page.saved) throw new Error("保存失败");
    const remove = () => deleteDocument(db, OWNER, page.documentId);
    expectError(remove, "conflict", /关于页.*撤回/);
    submitChangeSet(db, agent, cs.id);
    expectError(remove, "conflict", /关于页.*撤回/);
    decideChangeSet(db, OWNER, cs.id, "reject");
    expectError(remove, "conflict", /关于页.*撤回/);
    withdrawChangeSet(db, agent, cs.id);
    remove();
    expect(listDocuments(db)).toEqual([]);
  });

  it.each([
    "::post{slug=post}",
    "[原文](/posts/post)",
    "[原文](/posts/post/?from=reader#intro)",
    "[原文][ref]\n\n[ref]: ./post",
    "[原文](./p%6fst)",
    "[原文](https://blog.example/posts/post)",
    "[演示](/posts/post/present)",
  ])("当前版本仍有引用时不能删除，移除引用后可以删除 %s", (body) => {
    updateSiteSettings(db, OWNER, { url: "https://blog.example" });
    const id = publishedArticle();
    const reader = publishedArticle("reader", body, "延伸阅读");
    setDocumentPublished(db, OWNER, id, false);
    setAgentCanDelete(db, OWNER, agent.id, true);
    expectError(() => deleteDocument(db, agent, id), "conflict", /延伸阅读.*reader/);
    expect(getPublishedDocument(db, "reader")?.body).toBe(body);

    expect(editDocumentAsOwner(db, OWNER, { documentId: reader, title: "延伸阅读", body: "已移除引用。" }).saved).toBe(true);
    deleteDocument(db, agent, id);
    expect(listDocuments(db).map((d) => d.id)).toEqual([reader]);
  });

  it("删除时列出下线文档和未结束草稿里的引用，撤回的草稿不再阻止删除", () => {
    const id = publishedArticle();
    const reader = publishedArticle("reader", "[原文](/posts/post)", "相关资料");
    setDocumentPublished(db, OWNER, reader, false);
    const cs = openChangeSet(db, agent, { kind: "page", title: "写关于页" });
    const draft = saveDocument(db, agent, { changeSetId: cs.id, kind: "page", slug: "about", title: "关于本站", body: '::post{slug="post"}' });
    expect(draft.saved).toBe(true);
    setDocumentPublished(db, OWNER, id, false);
    const remove = () => deleteDocument(db, OWNER, id);
    expectError(remove, "conflict", /(?=.*相关资料.*reader)(?=.*关于本站.*about)/);
    expect(editDocumentAsOwner(db, OWNER, { documentId: reader, title: "相关资料", body: "已移除引用。" }).saved).toBe(true);
    expectError(remove, "conflict", /关于本站.*about/);
    submitChangeSet(db, agent, cs.id);
    expectError(remove, "conflict", /关于本站.*about/);
    decideChangeSet(db, OWNER, cs.id, "reject");
    expectError(remove, "conflict", /关于本站.*about/);
    withdrawChangeSet(db, agent, cs.id);
    remove();
  });

  it("指向关于页的站内链接会阻止删除页面", () => {
    const page = createDocumentAsOwner(db, OWNER, { kind: "page", slug: "about", title: "关于", body: "介绍。" });
    if (!page.saved) throw new Error("保存失败");
    publishedArticle("intro", "[关于我](/about#me)", "自我介绍");
    setDocumentPublished(db, OWNER, page.documentId, false);
    expectError(() => deleteDocument(db, OWNER, page.documentId), "conflict", /自我介绍.*intro/);
  });

  it("自身引用、代码示例、外站链接、相似别名和未用的链接定义不阻止删除", () => {
    const id = publishedArticle("post", "[本文](/posts/post)");
    const body = [
      "`[原文](/posts/post)`",
      "```md\n::post{slug=post}\n```",
      "[外站](https://other.example/posts/post)",
      "[另一篇](/posts/post-more)",
      "[unused]: /posts/post",
    ].join("\n\n");
    publishedArticle("reader", body);
    setDocumentPublished(db, OWNER, id, false);
    deleteDocument(db, OWNER, id);
    expect(listDocuments(db).map((d) => d.slug)).toEqual(["reader"]);
  });

  it("只删除目标文档的所有版本、引用和批注，保留同批文章、知识块和选题历史", () => {
    const topic = createTopic(db, OWNER, { title: "同一个选题" });
    const { changeSet } = claimTopic(db, agent, topic.id);
    const changeSetId = changeSet.id;
    const block = createBlock(db, agent, { changeSetId, type: "opinion", title: "观点", body: "我的看法。" });
    if (!block.created) throw new Error("无法创建知识块");
    const body = `正文里引用 :cite[观点]{b=${block.blockId}}。`;
    const article = saveDocument(db, agent, { changeSetId, kind: "article", slug: "post", title: "删除", body });
    const kept = saveDocument(db, agent, { changeSetId, kind: "article", slug: "kept", title: "保留", body });
    if (!article.saved || !kept.saved) throw new Error("保存失败");
    submitChangeSet(db, agent, changeSetId);
    addComment(db, OWNER, { changeSetId, targetType: "document", targetRevisionId: article.revisionId, body: "文档批注" });
    addComment(db, OWNER, { changeSetId, targetType: "block", targetRevisionId: block.revisionId, body: "知识块批注" });
    decideChangeSet(db, OWNER, changeSetId, "approve");
    const documentId = article.documentId;
    expect(editDocumentAsOwner(db, OWNER, { documentId, title: "第二版", body }).saved).toBe(true);
    setDocumentPublished(db, OWNER, documentId, false);
    expect(db.select().from(refs).all()).toHaveLength(3);
    deleteDocument(db, OWNER, documentId);
    expect(listDocuments(db).map((d) => d.id)).toEqual([kept.documentId]);
    expect(db.select().from(documentRevisions).all().map((r) => r.id)).toEqual([kept.revisionId]);
    expect(db.select().from(refs).all().map((r) => r.documentRevisionId)).toEqual([kept.revisionId]);
    expect(listComments(db, changeSetId).map((c) => c.body)).toEqual(["知识块批注"]);
    expect(getBlockView(db, block.blockId)?.revisionId).toBe(block.revisionId);
    expect(listTopics(db)[0]).toMatchObject({ id: topic.id, status: "done", changeSetId });
    expect(findChangeSet(db, changeSetId).topicId).toBe(topic.id);
  });

  it("删除最后一步失败时，已经清理的版本也会回滚", () => {
    const documentId = publishedArticle();
    setDocumentPublished(db, OWNER, documentId, false);
    db.$client.exec("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON documents BEGIN SELECT RAISE(ABORT, '删除失败'); END");
    expect(() => deleteDocument(db, OWNER, documentId)).toThrow(/删除失败/);
    expect(listDocuments(db)).toMatchObject([{ id: documentId, title: "文章", revNo: 1, status: "unpublished" }]);
  });

  it("从 MCP 调用时记录调用者和成败，上下线成功后才刷新前台", async () => {
    const onPublicChange = vi.fn();
    const server = createMcpServer(db, agent, { onPublicChange });
    const client = new Client({ name: "测试", version: "1" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    try {
      const { tools } = await client.listTools();
      expect(tools.find((t) => t.name === "delete_document")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      const topicId = createTopic(db, agent, { title: "候选" }).id;
      const documentId = publishedArticle();
      const offline = { name: "set_document_published", arguments: { documentId, published: false } };
      expect((await client.callTool(offline)).isError).toBe(true);
      expect(onPublicChange).not.toHaveBeenCalled();
      setAgentCanPublish(db, OWNER, agent.id, true);
      setAgentCanDelete(db, OWNER, agent.id, true);
      await client.callTool({ name: "decide_topic", arguments: { topicId, decision: "accept" } });
      expect(listTopics(db)[0].status).toBe("accepted");
      await client.callTool(offline);
      expect(onPublicChange).toHaveBeenCalledTimes(1);
      await client.callTool({ name: "delete_document", arguments: { documentId } });
      expect(listDocuments(db)).toEqual([]);
      expect(db.select().from(agentCalls).all()).toMatchObject([
        { agentId: agent.id, tool: "set_document_published", ok: false },
        { agentId: agent.id, tool: "decide_topic", ok: true },
        { agentId: agent.id, tool: "set_document_published", ok: true },
        { agentId: agent.id, tool: "delete_document", ok: true },
      ]);
    } finally {
      await client.close();
    }
  });
});

describe("直接上线", () => {
  const writeSomething = () => {
    const cs = openChangeSet(db, agent, { kind: "knowledge", title: "整理" });
    const made = createBlock(db, agent, { changeSetId: cs.id, type: "opinion", title: "观点", body: "我认为这样更好。" });
    if (!made.created) throw new Error("没建成");
    return cs.id;
  };

  it("默认不行，提示去提交审阅", () => {
    expect(listAgents(db)[0].canPublish).toBe(false);
    expectError(() => publishChangeSet(db, agent, writeSomething()), "forbidden", /submit_change_set/);
  });

  it("站长开了之后可以，内容真的上线，并且标出没经过审阅", () => {
    setAgentCanPublish(db, OWNER, agent.id, true);
    const id = writeSomething();
    const result = publishChangeSet(db, agent, id, "上线一条观点");
    expect(result.changeSet.status).toBe("approved");
    expect(result.affected.blockIds).toHaveLength(1);
    expect(findChangeSet(db, id).publishedWithoutReview).toBe(true);
    expect(listOperationLog(db)[0]).toMatchObject({ withoutReview: true, title: "整理" });
  });

  it("只能上线自己的；站长收回后立刻失效", () => {
    setAgentCanPublish(db, OWNER, agent.id, true);
    const other = authenticateAgent(db, createAgent(db, OWNER, "另一个").token)!;
    setAgentCanPublish(db, OWNER, other.id, true);
    const mine = writeSomething();
    expectError(() => publishChangeSet(db, other, mine), "forbidden", /不是你创建的/);

    setAgentCanPublish(db, OWNER, agent.id, false);
    expectError(() => publishChangeSet(db, agent, mine), "forbidden", /没有直接上线的权限/);
  });

  it("空的变更集上线不了；Agent 自己不能给自己开权限", () => {
    setAgentCanPublish(db, OWNER, agent.id, true);
    const empty = openChangeSet(db, agent, { kind: "knowledge", title: "空的" });
    expectError(() => publishChangeSet(db, agent, empty.id), "invalid", /还没有任何内容/);
    expectError(() => setAgentCanPublish(db, agent, agent.id, true), "forbidden");
  });

  it("发布时引用校验失败，仍可修改原草稿并重新发布", () => {
    setAgentCanPublish(db, OWNER, agent.id, true);
    const cs = openChangeSet(db, agent, { kind: "article", title: "临时文章" });
    const block = createBlock(db, agent, { changeSetId: cs.id, type: "opinion", title: "观点", body: "观点内容。" });
    if (!block.created) throw new Error("无法创建知识块");
    const draft = saveDocument(db, agent, { changeSetId: cs.id, kind: "article", slug: "draft", title: "临时文章", body: `这是 :cite[观点]{b=${block.blockId}}。` });
    if (!draft.saved) throw new Error("无法保存草稿");
    setBlockVisibility(db, OWNER, block.blockId, "private");

    expectError(() => publishChangeSet(db, agent, cs.id), "invalid", /私密知识块/);
    expect(findChangeSet(db, cs.id)).toMatchObject({ status: "open", submittedAt: null, decidedAt: null });
    expect(getPublishedDocument(db, "draft")).toBeUndefined();

    expect(saveDocument(db, agent, { changeSetId: cs.id, documentId: draft.documentId, title: "临时文章", body: "已移除引用。" }).saved).toBe(true);
    const { changeSet } = publishChangeSet(db, agent, cs.id);
    expect(changeSet).toMatchObject({ status: "approved", submittedAt: expect.any(Date), publishedWithoutReview: true });
    expect(getPublishedDocument(db, "draft")?.body).toBe("已移除引用。");
  });
});
