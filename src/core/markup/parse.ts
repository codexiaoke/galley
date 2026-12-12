import { scene3dCache, scene3dKey } from "../scene3d/shared";
import { scene3dAssets } from "../scene3d/schema";
import type { Root } from "mdast";
import remarkDirective from "remark-directive";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import katex from "katex";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { toString } from "mdast-util-to-string";
import type { RefMode } from "../db/schema";
import { BLOCK_ID_PATTERN } from "../ids";
import { getComponent } from "./components";
import { mermaidResults } from "./mermaid-cache";
import { checkStructure, readScene3D, readScene } from "./structure";
import { sceneCache, sceneKey } from "../scene/shared";

export type ParsedRef = {
  mode: RefMode;
  blockId: string;
  ordinal: number;
  /** 依据引用：文章自己的那段文字 */
  spanText?: string;
  /** 取值嵌入：取哪个命名取值 */
  valueKey?: string;
  /** 来自哪个标记，以及组件参数名（组件引用数据块时） */
  directive: string;
  param?: string;
  line?: number;
};

export type MarkupIssue = { level: "error" | "warning"; message: string; line?: number };

/** 正文里的一张图片。name 是媒体库里的文件名。 */
export type ParsedImage = { name: string; line?: number };

/** 正文里对站内另一篇文章的引用（文章卡片）。 */
export type ParsedPostRef = { slug: string; line?: number };

export type ParsedMarkup = { refs: ParsedRef[]; images: ParsedImage[]; posts: ParsedPostRef[]; links: string[]; issues: MarkupIssue[] };

/** 媒体库里图片的地址：/media/ 加上程序生成的文件名。 */
export const MEDIA_URL_PATTERN = /^\/media\/([a-z0-9]+\.[a-z0-9]+)$/;

type DirectiveNode = {
  type: "textDirective" | "leafDirective" | "containerDirective";
  name: string;
  attributes?: Record<string, string | null | undefined> | null;
  children: unknown[];
  position?: { start: { line: number } };
};

const FORM_OF = { textDirective: "text", leafDirective: "leaf", containerDirective: "container" } as const;
const WRITTEN_AS = { text: ":", leaf: "::", container: ":::" } as const;

export function isDirective(node: { type: string }): boolean {
  return node.type === "textDirective" || node.type === "leafDirective" || node.type === "containerDirective";
}

/** 行文里单独出现的 :name，没有方括号也没有参数，按普通文字处理。 */
export function isBareText(d: { type: string; attributes?: object | null; children: unknown[] }): boolean {
  return d.type === "textDirective" && Object.keys(d.attributes ?? {}).length === 0 && d.children.length === 0;
}

/** 表格、删除线这些 GitHub 风格的写法，以及 $公式$，都支持，和页面上渲染时用的是同一套。 */
export const markdownProcessor = () => unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkDirective);

/** Mermaid 图第一行的图表类型。保存时只检查这一点：完整的语法要在浏览器里画的时候才知道。 */
export const MERMAID_TYPES = [
  "graph", "flowchart", "sequenceDiagram", "classDiagram", "stateDiagram", "stateDiagram-v2", "erDiagram", "gantt", "pie",
  "journey", "gitGraph", "mindmap", "timeline", "quadrantChart", "xychart-beta", "block-beta", "sankey-beta", "requirementDiagram", "C4Context",
];

export function parseToTree(body: string): Root {
  return markdownProcessor().parse(body) as Root;
}

/**
 * 解析正文，取出其中对知识块的引用，并做不依赖数据库的检查。
 * 知识块是否存在、类型是否匹配等检查在 services/documents.ts 里做。
 */
export function parseMarkup(body: string): ParsedMarkup {
  const refs: ParsedRef[] = [];
  const images: ParsedImage[] = [];
  const posts: ParsedPostRef[] = [];
  const links: string[] = [];
  const definitions = new Map<string, string>();
  const linkReferences = new Set<string>();
  const issues: MarkupIssue[] = [];
  let ordinal = 0;

  const error = (message: string, line?: number): void => void issues.push({ level: "error", message, line });
  const warn = (message: string, line?: number): void => void issues.push({ level: "warning", message, line });

  const addRef = (ref: Omit<ParsedRef, "ordinal">) => {
    if (!BLOCK_ID_PATTERN.test(ref.blockId)) {
      error(`"${ref.blockId}" 不是合法的知识块编号。编号是 8 位小写字母和数字。`, ref.line);
      return;
    }
    refs.push({ ...ref, ordinal: ordinal++ });
  };

  const handle = (d: DirectiveNode, parent: DirectiveNode | undefined): void => {
    const form = FORM_OF[d.type];
    const attrs = d.attributes ?? {};
    const line = d.position?.start.line;

    // 行文里单独出现的 :name（没有方括号也没有参数）是普通文字，例如 "key:value"。
    if (isBareText(d)) return;

    const expectForm = (expected: keyof typeof WRITTEN_AS) => {
      if (form === expected) return true;
      error(`${d.name} 应该写成 ${WRITTEN_AS[expected]}${d.name}，而不是 ${WRITTEN_AS[form]}${d.name}。`, line);
      return false;
    };

    if (d.name === "cite") {
      if (!expectForm("text")) return;
      const spanText = toString(d as never).trim();
      const ids = (attrs.b ?? "").split(/\s+/).filter(Boolean);
      if (!spanText) return error("cite 的方括号里需要有文字，例如 :cite[这段文字]{b=编号}。", line);
      if (ids.length === 0) return error("cite 缺少知识块编号，例如 :cite[这段文字]{b=编号}。", line);
      for (const blockId of ids) addRef({ mode: "cite", blockId, spanText, directive: "cite", line });
      return;
    }

    if (d.name === "value") {
      if (!expectForm("text")) return;
      if (!attrs.b || !attrs.key) return error("value 需要 b 和 key 两个参数，例如 :value{b=编号 key=version}。", line);
      addRef({ mode: "value", blockId: attrs.b, valueKey: attrs.key, directive: "value", line });
      return;
    }

    if (d.name === "block") {
      if (!expectForm("leaf")) return;
      if (!attrs.id) return error("block 缺少 id 参数，例如 ::block{id=编号}。", line);
      addRef({ mode: "embed", blockId: attrs.id, directive: "block", line });
      return;
    }

    const component = getComponent(d.name);
    if (!component) {
      // 未登记的名称按普通文字处理。只有看起来像是有意写的标记才提醒。
      const looksIntentional = form !== "text" || Object.keys(attrs).length > 0 || d.children.length > 0;
      if (looksIntentional) warn(`"${d.name}" 不是已登记的标记或组件，会被当作普通文字显示。`, line);
      return;
    }
    if (!expectForm(component.form)) return;
    if (component.inside && !(parent && isDirective(parent) && parent.name === component.inside)) {
      return error(`${component.name} 只能写在 ${component.inside} 里面。`, line);
    }

    const parsed = component.params.safeParse(attrs);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "参数"}: ${i.message}`).join("；");
      return error(`${component.name} 的参数不合法：${detail}`, line);
    }
    const data = parsed.data as Record<string, unknown>;
    for (const param of component.postParams ?? []) {
      const slug = data[param];
      if (typeof slug === "string") posts.push({ slug, line });
    }
    for (const param of component.mediaParams ?? []) {
      const match = MEDIA_URL_PATTERN.exec(String(data[param] ?? ""));
      if (match) images.push({ name: match[1], line });
    }
    for (const param of Object.keys(component.blockParams ?? {})) {
      const blockId = data[param];
      if (typeof blockId !== "string") continue;
      const valueKey = component.valueKeyParam ? String(data[component.valueKeyParam] ?? "") : undefined;
      addRef({ mode: valueKey !== undefined ? "value" : "embed", blockId, valueKey, directive: component.name, param, line });
    }
    for (const message of checkStructure(component.name, d as never, body)) error(message, line);
    if (component.name === "scene3d") {
      const sc = readScene3D(d as never), result = sc.code === undefined ? undefined : scene3dCache.get(scene3dKey(sc.code));
      if (result?.ok) for (const url of scene3dAssets(result.scene)) images.push({name: MEDIA_URL_PATTERN.exec(url)![1], line});
    }
    if (component.name === "scene") {
      // 场景里用到的图片也算这篇文章引用的图片：和正文里的图片一样检查在不在媒体库、记录用到了哪些
      const sc = readScene(d as never);
      const result = sc.code === undefined ? undefined : sceneCache.get(sceneKey(sc.code, sc.ratio));
      if (result?.ok) {
        for (const node of result.scene.nodes) {
          const match = node.kind === "image" ? MEDIA_URL_PATTERN.exec(String(node.props.src ?? "")) : null;
          if (match) images.push({ name: match[1], line });
        }
      }
    }
    for (const message of component.validate?.(data) ?? []) error(message, line);
  };

  // 注意：访问函数不能有返回值，unist-util-visit 会把返回的数字当作"跳到第几个子节点"。
  visit(parseToTree(body), (node, _index, parent) => {
    if (isDirective(node)) handle(node as unknown as DirectiveNode, parent as unknown as DirectiveNode | undefined);
    if (node.type === "link") links.push(node.url);
    if (node.type === "linkReference") linkReferences.add(node.identifier);
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (node.type === "math" || node.type === "inlineMath") {
      // 公式在保存时就渲染一遍，写错的地方直接告诉作者，不要等到页面上显示成红字。
      try {
        katex.renderToString(node.value, { displayMode: node.type === "math", throwOnError: true, strict: "ignore" });
      } catch (e) {
        const reason = e instanceof Error ? e.message.replace(/^KaTeX parse error:\s*/, "") : String(e);
        error(`公式写错了：${reason}。公式是「${node.value}」。正文里要写美元符号本身时，写成反斜杠加美元符号。`, node.position?.start.line);
      }
    }
    if (node.type === "code" && /(^|\s)run(\s|$)/.test((node.meta ?? "").replace(/title=(?:"[^"]*"|'[^']*'|\S+)/, ""))) {
      // 读者能在浏览器里运行的只有 JavaScript（在沙箱里跑，见 render/client/run-sandbox.ts）
      if (!["js", "javascript", "mjs"].includes((node.lang ?? "").toLowerCase())) {
        error(`只有 JavaScript 代码块可以加 run 让读者运行，这个代码块是「${node.lang ?? "没写语言"}」。去掉 run，或者改写成 JavaScript。`, node.position?.start.line);
      }
    }
    if (node.type === "code" && node.lang === "mermaid") {
      const first = node.value.trim().split(/\s+/)[0] ?? "";
      const checked = mermaidResults.get(node.value);
      if (!MERMAID_TYPES.includes(first)) {
        error(`Mermaid 图的第一行要写图表类型，比如 flowchart LR、sequenceDiagram、classDiagram。现在是「${first}」。`, node.position?.start.line);
      } else if (checked) {
        // 保存前已经在服务端检查过（见 mermaid.ts），这里取结果
        error(`Mermaid ${checked}`, node.position?.start.line);
      }
    }
    if (node.type === "image") {
      // 图片只能用媒体库里的：外部图片会失效，也会让读者的浏览器去访问别的网站。
      const line = node.position?.start.line;
      const match = MEDIA_URL_PATTERN.exec(node.url);
      if (match) images.push({ name: match[1], line });
      else error(`图片 "${node.url}" 不在媒体库里。图片要先由站长上传到媒体库，再用 /media/ 开头的地址引用，不能直接引用外部图片。`, line);
    }
  });

  // 引用式链接的定义可以写在正文末尾，只计入实际用到的链接。
  for (const id of linkReferences) {
    const url = definitions.get(id);
    if (url) links.push(url);
  }
  return { refs, images, posts, links, issues };
}
