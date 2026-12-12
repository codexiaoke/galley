import { prepareBody } from "../prepare";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER, type Actor } from "../actor";
import { backupDue, backupsDir, KEEP, listStoredBackups, storedBackupPath, writeAutoBackup } from "../auto-backup";
import { createBackup, exportContent, restoreBackup } from "../backup";
import { closeDb, getDb, type Db } from "../db/client";
import { GalleyError } from "../errors";
import { parseMarkup } from "../markup/parse";
import { authenticateAgent, createAgent } from "../services/agents";
import { decideChangeSet, openChangeSet, submitChangeSet } from "../services/changeSets";
import { getPublishedDocument, saveDocument } from "../services/documents";
import { deleteMedia, findMediaFile, listMedia, MAX_AGENT_UNUSED_MEDIA, saveMedia, updateMediaAlt } from "../services/media";
import { DEFAULT_SETTINGS, getSiteSettings, updateSiteSettings } from "../services/settings";
import { settings as settingsTable } from "../db/schema";
import { DEFAULT_THEME, THEMES } from "../themes";
import { isSafeEntryName, packTar, unpackTar } from "../tar";

let db: Db;
let agent: Actor;
let dir: string;

/** 一张最小的 PNG：只有文件头，足够通过格式识别。 */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);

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

function publish(slug: string, body: string) {
  const cs = openChangeSet(db, agent, { kind: "article", title: `新文章：${slug}` });
  const saved = saveDocument(db, agent, { changeSetId: cs.id, kind: "article", slug, title: slug, summary: "摘要", body });
  if (!saved.saved) throw new Error(`保存失败：${JSON.stringify(saved.issues)}`);
  submitChangeSet(db, agent, cs.id);
  decideChangeSet(db, OWNER, cs.id, "approve");
  return saved.documentId;
}

beforeEach(() => {
  // 这些功能要读写磁盘上的文件，所以每个测试用一个独立的临时数据目录。
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "galley-test-"));
  process.env.GALLEY_DATA_DIR = dir;
  db = getDb();
  agent = authenticateAgent(db, createAgent(db, OWNER, "测试 Agent").token)!;
});

afterEach(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.GALLEY_DATA_DIR;
});

describe("站点设置", () => {
  it("没设置过时是默认值；站长可以修改，Agent 不行", () => {
    expect(getSiteSettings(db)).toEqual(DEFAULT_SETTINGS);
    expectError(() => updateSiteSettings(db, agent, { name: "x" }), "forbidden");
    updateSiteSettings(db, OWNER, { name: " 程序员小柯 ", url: "https://example.com/blog/" });
    expect(getSiteSettings(db)).toMatchObject({ name: "程序员小柯", url: "https://example.com" });
    // 只改一项时，其他项保持不变。
    updateSiteSettings(db, OWNER, { author: "小柯" });
    expect(getSiteSettings(db)).toMatchObject({ name: "程序员小柯", author: "小柯", url: "https://example.com" });
  });

  it("拒绝空的网站名和不合法的网址", () => {
    expectError(() => updateSiteSettings(db, OWNER, { name: "  " }), "invalid");
    expectError(() => updateSiteSettings(db, OWNER, { url: "example.com" }), "invalid", /合法的网址/);
    expectError(() => updateSiteSettings(db, OWNER, { url: "ftp://example.com" }), "invalid", /http/);
    expect(updateSiteSettings(db, OWNER, { url: "" }).url).toBe("");
  });
});

describe("页脚文字", () => {
  it("可以写一段文字和一个链接；链接要是完整的 http(s) 网址，可以带路径", () => {
    expect(getSiteSettings(db)).toMatchObject({ footerText: "", footerUrl: "" });
    updateSiteSettings(db, OWNER, { footerText: "  京ICP备  12345678号  ", footerUrl: "https://beian.miit.gov.cn/#/Integrated/index" });
    expect(getSiteSettings(db)).toMatchObject({ footerText: "京ICP备 12345678号", footerUrl: "https://beian.miit.gov.cn/#/Integrated/index" });

    expectError(() => updateSiteSettings(db, OWNER, { footerUrl: "beian.miit.gov.cn" }), "invalid", /合法的网址/);
    expectError(() => updateSiteSettings(db, OWNER, { footerUrl: "javascript:alert(1)" }), "invalid", /http/);
    expectError(() => updateSiteSettings(db, OWNER, { footerText: "字".repeat(121) }), "invalid", /120/);

    // 只改别的设置时，页脚保持不变；清空就是不显示。
    updateSiteSettings(db, OWNER, { name: "新名字" });
    expect(getSiteSettings(db).footerText).toBe("京ICP备 12345678号");
    updateSiteSettings(db, OWNER, { footerText: "", footerUrl: "" });
    expect(getSiteSettings(db)).toMatchObject({ footerText: "", footerUrl: "" });
  });
});

describe("媒体库", () => {
  it("GLB 与图片分开校验，场景引用保护模型不被删除", async () => {
    const json = Buffer.from(JSON.stringify({asset:{version:"2.0"},scenes:[{nodes:[]}],scene:0}));
    const padded = Buffer.concat([json, Buffer.alloc((4-json.length%4)%4,32)]), bytes = Buffer.alloc(20+padded.length);
    bytes.writeUInt32LE(0x46546c67,0);bytes.writeUInt32LE(2,4);bytes.writeUInt32LE(bytes.length,8);bytes.writeUInt32LE(padded.length,12);bytes.writeUInt32LE(0x4e4f534a,16);padded.copy(bytes,20);
    expectError(() => saveMedia(db, agent, {bytes, family:"image"}), "invalid");
    const model = saveMedia(db, agent, {bytes, family:"model"});
    expect(findMediaFile(db, model.name)?.mime).toBe("model/gltf-binary");
    const body = ':::scene3d\n```js\nnode("model",{kind:"model",src:"/media/'+model.name+'"});node("camera",{kind:"camera",position:[0,2,4]});shot("show","展示",2000);\n```\n:::';
    await prepareBody(body); publish("model-scene",body);
    expect(listMedia(db).find((m)=>m.id===model.id)?.usedBy).toBe(1);
    expectError(()=>deleteMedia(db,OWNER,model.id),"conflict");
    const missing=body.replace(model.name,"missing.glb");await prepareBody(missing);
    const cs=openChangeSet(db,agent,{kind:"article",title:"缺失模型"});
    expect(saveDocument(db,agent,{changeSetId:cs.id,kind:"article",slug:"missing-model",title:"缺失模型",body:missing}).saved).toBe(false);
  });

  it("按文件内容认格式，文件名由程序生成", () => {
    const item = saveMedia(db, OWNER, { bytes: PNG, originalName: "../../evil.svg", alt: "一张图" });
    expect(item.name).toMatch(/^[a-z0-9]+\.png$/);
    expect(item.originalName).toBe("evil.svg");
    expect(fs.existsSync(path.join(dir, "media", item.name))).toBe(true);
    expect(findMediaFile(db, item.name)?.mime).toBe("image/png");
    // 没登记过的文件名一律找不到，哪怕磁盘上真有这个文件。
    expect(findMediaFile(db, "../galley.db")).toBeUndefined();
  });

  it("拒绝不是图片的文件和空文件", () => {
    expectError(() => saveMedia(db, OWNER, { bytes: new TextEncoder().encode("<svg onload=alert(1)></svg>") }), "invalid", /只支持/);
    expectError(() => saveMedia(db, OWNER, { bytes: new Uint8Array() }), "invalid");
  });

  it("Agent 可以上传，记下是谁传的；但不能删除、不能改说明", () => {
    const item = saveMedia(db, agent, { bytes: PNG, alt: "Agent 传的" });
    expect(item.uploadedByKind).toBe("agent");
    expect(listMedia(db).find((m) => m.id === item.id)?.uploadedBy).toBe("测试 Agent");
    const mine = saveMedia(db, OWNER, { bytes: PNG });
    expect(listMedia(db).find((m) => m.id === mine.id)?.uploadedBy).toBeNull();
    expectError(() => deleteMedia(db, agent, item.id), "forbidden");
    expectError(() => updateMediaAlt(db, agent, item.id, "改一下"), "forbidden");
  });

  it("Agent 传了没用上的图片攒够就不让再传；用进文章里的不算", () => {
    const items = Array.from({ length: MAX_AGENT_UNUSED_MEDIA }, () => saveMedia(db, agent, { bytes: PNG, alt: "图" }));
    expectError(() => saveMedia(db, agent, { bytes: PNG }), "conflict", /没有用到任何文章/);
    // 站长自己传多少都不受这条限制
    expect(saveMedia(db, OWNER, { bytes: PNG }).uploadedByKind).toBe("owner");
    // 把其中一张用进文章，就空出一个位置
    publish("with-image", `正文。\n\n![图](/media/${items[0].name})`);
    expect(saveMedia(db, agent, { bytes: PNG, alt: "再传一张" }).uploadedByKind).toBe("agent");
  });

  it("正文只能引用媒体库里的图片", () => {
    const item = saveMedia(db, OWNER, { bytes: PNG, alt: "截图" });
    expect(parseMarkup("![外部](https://example.com/a.png)").issues[0].message).toMatch(/不在媒体库里/);
    expect(parseMarkup(`![截图](/media/${item.name})`).images).toEqual([{ name: item.name, line: 1 }]);

    const cs = openChangeSet(db, agent, { kind: "article", title: "带图的文章" });
    const base = { changeSetId: cs.id, kind: "article" as const, slug: "with-image", title: "带图" };
    const missing = saveDocument(db, agent, { ...base, body: "![没有的](/media/nope0000.png)" });
    expect(missing.saved).toBe(false);
    expect(missing.issues[0].message).toMatch(/媒体库里没有/);
    expect(saveDocument(db, agent, { ...base, body: `![截图](/media/${item.name})` }).saved).toBe(true);
  });

  it("还有文章在用的图片不能删", () => {
    const used = saveMedia(db, OWNER, { bytes: PNG });
    const unused = saveMedia(db, OWNER, { bytes: PNG });
    publish("uses-image", `![图](/media/${used.name})`);
    expect(listMedia(db).find((m) => m.id === used.id)?.usedBy).toBe(1);
    expectError(() => deleteMedia(db, OWNER, used.id), "conflict", /还有 1 篇文章/);
    deleteMedia(db, OWNER, unused.id);
    expect(fs.existsSync(path.join(dir, "media", unused.name))).toBe(false);
  });
});

describe("压缩包的读写", () => {
  it("写进去的文件能原样读出来", () => {
    const entries = [
      { name: "manifest.json", data: Buffer.from("{}") },
      { name: "media/abc.png", data: Buffer.from(PNG) },
      { name: "empty", data: Buffer.alloc(0) },
      { name: "exactly-one-block", data: Buffer.alloc(512, 7) },
    ];
    expect(unpackTar(packTar(entries))).toEqual(entries);
  });

  it("拒绝会写到目录外面的文件名", () => {
    for (const name of ["../evil", "/etc/passwd", "a/../../b", "a//b", ""]) expect(isSafeEntryName(name)).toBe(false);
    expect(isSafeEntryName("media/abc.png")).toBe(true);
    // 手工伪造一个名字不安全的压缩包：读的时候要拒绝。
    const forged = packTar([{ name: "aa/evil", data: Buffer.from("x") }]);
    forged.write("..", 0, "ascii");
    expect(() => unpackTar(forged)).toThrow(/不安全/);
  });
});

describe("备份与恢复", () => {
  it("恢复之后，内容、设置和图片都回到备份时的样子", () => {
    updateSiteSettings(db, OWNER, { name: "备份前的站名" });
    const image = saveMedia(db, OWNER, { bytes: PNG });
    publish("kept", `备份时就有的文章。\n\n![图](/media/${image.name})`);
    const { archive, filename } = createBackup(db, OWNER);
    expect(filename).toMatch(/^galley-backup-\d{8}-\d{6}\.tar\.gz$/);

    // 备份之后又改了一些东西。
    updateSiteSettings(db, OWNER, { name: "备份后改的站名" });
    publish("added-later", "备份之后才写的文章。");
    fs.rmSync(path.join(dir, "media", image.name));

    const { previousDataDir, manifest } = restoreBackup(OWNER, archive);
    expect(manifest.media).toBe(1);
    db = getDb();
    expect(getSiteSettings(db).name).toBe("备份前的站名");
    expect(getPublishedDocument(db, "kept")).toBeDefined();
    expect(getPublishedDocument(db, "added-later")).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "media", image.name))).toBe(true);
    // 恢复前的数据没有删除，挪到了一边。
    expect(fs.existsSync(path.join(previousDataDir, "galley.db"))).toBe(true);
  });

  it("不是备份的文件、损坏的备份都不会动现有的数据", () => {
    publish("safe", "现有的文章。");
    expectError(() => restoreBackup(OWNER, Buffer.from("随便一个文件")), "invalid", /不是一份可以读取的备份/);
    const { archive } = exportContent(db, OWNER);
    expectError(() => restoreBackup(OWNER, archive), "invalid", /不是 Galley 的备份/);
    expectError(() => restoreBackup(agent, archive), "forbidden");
    expect(getPublishedDocument(getDb(), "safe")).toBeDefined();
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("before-restore") || name.startsWith(".restore"))).toEqual([]);
  });

  it("媒体文件缺失时，拒绝生成备份，并保留之前的自动备份", () => {
    const first = writeAutoBackup(db);
    const image = saveMedia(db, OWNER, { bytes: PNG });
    fs.unlinkSync(path.join(dir, "media", image.name));

    expectError(() => writeAutoBackup(db), "conflict", new RegExp(image.name));
    const file = storedBackupPath(first)!;
    expect(unpackTar(gunzipSync(fs.readFileSync(file))).map((entry) => entry.name)).toEqual(["manifest.json", "galley.db"]);
    expect(listStoredBackups().map(({ name }) => name)).toEqual([first]);
  });

  it("拒绝数据库中登记的媒体未打包的备份", () => {
    const image = saveMedia(db, OWNER, { bytes: PNG });
    const { archive } = createBackup(db, OWNER);
    const entries = unpackTar(gunzipSync(archive));
    const manifest = entries.find((entry) => entry.name === "manifest.json")!;
    manifest.data = Buffer.from(JSON.stringify({ ...JSON.parse(manifest.data.toString("utf8")), media: 0 }));
    const incomplete = gzipSync(packTar(entries.filter((entry) => entry.name !== `media/${image.name}`)));
    publish("keep-current", "只存在于当前数据库里的文章。");

    expectError(() => restoreBackup(OWNER, incomplete), "invalid", new RegExp(image.name));
    expect(getPublishedDocument(getDb(), "keep-current")).toBeDefined();
    expect(fs.existsSync(path.join(dir, "media", image.name))).toBe(true);
  });

  it("切换媒体失败时换回原数据库和媒体，之后仍能重试恢复", () => {
    const archivedImage = saveMedia(db, OWNER, { bytes: PNG });
    const { archive } = createBackup(db, OWNER);
    const currentImage = saveMedia(db, OWNER, { bytes: PNG });
    publish("keep-current", "只存在于当前数据库里的文章。");
    const rename = fs.renameSync;
    const failure = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const sourceDir = path.dirname(String(from));
      if (to === path.join(dir, "media") && path.dirname(sourceDir) === dir && path.basename(sourceDir).startsWith(".restore-")) {
        throw new Error("模拟无法切换媒体目录");
      }
      rename(from, to);
    });
    try {
      expectError(() => restoreBackup(OWNER, archive), "conflict", /退回恢复前的数据/);
    } finally {
      failure.mockRestore();
    }
    expect(getPublishedDocument(getDb(), "keep-current")).toBeDefined();
    expect(fs.existsSync(path.join(dir, "media", currentImage.name))).toBe(true);

    const { previousDataDir } = restoreBackup(OWNER, archive);
    expect(getPublishedDocument(getDb(), "keep-current")).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "media", archivedImage.name))).toBe(true);
    expect(fs.existsSync(path.join(previousDataDir, "media", currentImage.name))).toBe(true);
  });

  it("磁盘故障阻止回退时保留现场和原数据", () => {
    const { archive } = createBackup(db, OWNER);
    const image = saveMedia(db, OWNER, { bytes: PNG });
    const rename = fs.renameSync;
    const failure = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === path.join(dir, "media")) throw new Error("模拟媒体目录不可写");
      rename(from, to);
    });
    try {
      expectError(() => restoreBackup(OWNER, archive), "conflict", /未能自动回退.*before-restore-/);
    } finally {
      failure.mockRestore();
    }
    const staging = fs.readdirSync(dir).find((name) => name.startsWith(".restore-"))!;
    const saved = fs.readdirSync(path.join(dir, staging)).find((name) => name.startsWith("before-restore-"))!;
    expect(fs.existsSync(path.join(dir, staging, saved, "galley.db"))).toBe(true);
    expect(fs.existsSync(path.join(dir, staging, saved, "media", image.name))).toBe(true);
  });

  it("切换完成后，清理临时目录失败仍如实报告恢复成功", () => {
    const { archive } = createBackup(db, OWNER);
    publish("added-later", "只存在于当前数据库里的文章。");
    const remove = fs.rmSync;
    const failure = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (path.basename(String(target)).startsWith(".restore-")) throw new Error("模拟无法清理恢复临时目录");
      remove(target, options);
    });
    try {
      const { previousDataDir } = restoreBackup(OWNER, archive);
      expect(fs.existsSync(path.join(previousDataDir, "galley.db"))).toBe(true);
      expect(getPublishedDocument(getDb(), "added-later")).toBeUndefined();
    } finally {
      failure.mockRestore();
    }
  });

  it("只有站长可以备份和导出", () => {
    expectError(() => createBackup(db, agent), "forbidden");
    expectError(() => exportContent(db, agent), "forbidden");
  });

  it("导出的文章是带信息头的 Markdown", () => {
    publish("exported", "正文第一段。");
    const files = unpackTar(gunzipSync(exportContent(db, OWNER).archive));
    const post = files.find((f) => f.name === "posts/exported.md")!.data.toString("utf8");
    expect(post).toMatch(/^---\ntitle: "exported"\nslug: "exported"\nsummary: "摘要"\n/);
    expect(post).toMatch(/---\n\n正文第一段。\n$/);
    expect(files.map((f) => f.name)).toContain("blocks.json");
  });
});

describe("自动备份", () => {
  it("没有备份时该备份了；存一份之后一天之内不用再备份；关掉后不备份", () => {
    expect(backupDue(db)).toBe(true);
    const name = writeAutoBackup(db);
    expect(listStoredBackups().map((b) => b.name)).toEqual([name]);
    expect(backupDue(db)).toBe(false);
    expect(backupDue(db, new Date(Date.now() + 25 * 60 * 60 * 1000))).toBe(true);
    updateSiteSettings(db, OWNER, { autoBackup: "off" });
    expect(backupDue(db, new Date(Date.now() + 25 * 60 * 60 * 1000))).toBe(false);
  });

  it("只留最近几份，旧的删掉", () => {
    fs.mkdirSync(backupsDir(), { recursive: true });
    // 先放几份"以前的"备份，修改时间依次往前推一天。
    for (let i = 1; i <= KEEP + 2; i++) {
      const file = path.join(backupsDir(), `galley-backup-2020010${i % 10}-0000${String(i).padStart(2, "0")}.tar.gz`);
      fs.writeFileSync(file, "old");
      const time = new Date(Date.now() - i * 24 * 60 * 60 * 1000);
      fs.utimesSync(file, time, time);
    }
    const name = writeAutoBackup(db);
    const kept = listStoredBackups();
    expect(kept).toHaveLength(KEEP);
    expect(kept[0].name).toBe(name);
    // 留下的是最新的那几份
    expect(kept.at(-1)!.createdAt.getTime()).toBeGreaterThan(Date.now() - KEEP * 24 * 60 * 60 * 1000);
  });

  it("按名字取备份时不接受奇怪的名字", () => {
    const name = writeAutoBackup(db);
    expect(storedBackupPath(name)).toBeTruthy();
    expect(storedBackupPath("../galley.db")).toBeUndefined();
    expect(storedBackupPath("galley-backup-20200101-000000.tar.gz")).toBeUndefined();
  });
});

describe("前台主题", () => {
  it("默认是书卷；只能选清单里有的", () => {
    expect(getSiteSettings(db).theme).toBe(DEFAULT_THEME);
    expect(THEMES.map((t) => t.name)).toContain(DEFAULT_THEME);
    for (const t of THEMES) expect(updateSiteSettings(db, OWNER, { theme: t.name }).theme).toBe(t.name);
    expectError(() => updateSiteSettings(db, OWNER, { theme: "不存在的主题" as never }), "invalid", /没有这套主题/);
    // 改坏了的不影响其他设置
    expect(getSiteSettings(db).theme).toBe(THEMES.at(-1)!.name);
  });

  it("存着的主题名不认识时退回默认，页面不会没有样式", () => {
    db.insert(settingsTable).values({ key: "theme", value: "从未来版本带回来的主题" }).onConflictDoUpdate({ target: settingsTable.key, set: { value: "从未来版本带回来的主题" } }).run();
    expect(getSiteSettings(db).theme).toBe(DEFAULT_THEME);
  });
});
