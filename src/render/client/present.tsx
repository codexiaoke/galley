"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { advance, leadsOn, planBuild, type BuildState, type BuildStop } from "../build";
import { defaultPageStay } from "../pacing";
import { formatSpeed, PresentSpeed, SPEEDS } from "./speed";
import { printWhenDiagramsReady } from "../print-readiness";
import { turnKind } from "../turn";
import { Scene3DPlayer } from "./lazy";
import type { Scene3D } from "@/core/scene3d/schema";

/**
 * 演示模式：文章变成全屏的幻灯片。
 *
 * 翻页的规则：按"下一步"时，先看当前这一页里还有没有东西可走（顺序见 render/build.ts）：
 * - 文字一条一条出现：段落、列表的每一项，除了第一条都先藏着，按一下出一条；
 * - 页里的动画（代码演变、算法动画、场景）：给它发一个 "galley-step" 事件，它接了（preventDefault）就算这一步用掉了。
 * 都走完了，才翻到下一页。"上一步"原路退回。
 *
 * 转场：换页时旧的一页退出、新的一页进来，怎么动取决于两页的关系（见 render/turn.ts）：
 * 同一节里往下翻是上下接续，标题缩到左上角变成小字留在原处；换一节是左右推开；封面和结尾是推近拉远。
 * 同一节里相邻两页都有同一类大块（都是代码块、都是图、都是播放器）时，这个大块不跟着整页走，
 * 而是留在画面上从上一页的位置和大小变到这一页的，里面的内容交叉淡入：看起来是同一个窗口换了内容。
 * 用浏览器的视图过渡（View Transitions）做：换页前后各拍一张，中间的动画由 globals.css 里的规则决定。
 * 进出全屏三维页时不用视图过渡（三维画面是画布，拍下来的那一张跟不上），两页都留在舞台上用普通动画换。
 * 浏览器不支持、读者设置了减少动态效果、打印时，直接换页。
 *
 * 幻灯片按固定的设计尺寸排版（横屏 1600×900，竖屏 900×1600），整体缩放到窗口大小，
 * 所以在什么屏幕上看排版都一样。内容太多放不下时整页缩小一点。
 *
 * 自动播放：一步一步自己往下走，每一步停留的时间由动画告诉我们（事件里的 wait），
 * 没有动画的页按页面文字的长短估一个时间（见 render/pacing.ts）。
 */

export type PresentSlide = { title?: string; section?: string; text: number; content: ReactNode; scene3d?: { id: string; title: string; scene: Scene3D } };
export type Cover = { title: string; summary?: string; site: string; date?: string; url?: string };
type Orientation = "landscape" | "portrait";

type StepDetail = { dir: number; wait?: number };

type TransitionDocument = Document & { startViewTransition?: (update: () => void) => { finished: Promise<void>; ready: Promise<void> } };

/** 进出三维页时一次换页的长度：旧的一页 0.3 秒退出，新的一页延后 0.14 秒、用 0.6 秒进来（和 globals.css 一致） */
const SCENE_TURN_MS = 760;

/** 一页里能一条一条出现的文字：段落、引文、表格、提示框，以及列表的每一项 */
const BUILD_BLOCKS = "p, blockquote, .galley-table-wrap, .galley-callout";
/** 一页里的"大块"：相邻两页是同一类时，换页时把它们接起来 */
const HERO_BLOCKS = ":scope > figure, :scope > .galley-mermaid, :scope > .galley-chart, :scope > .galley-flow";

const proseOf = (slide: HTMLElement | null | undefined) => slide?.querySelector<HTMLElement>(".galley-slide-body > .galley-prose") ?? null;
const charsOf = (el: Element) => (el.textContent ?? "").replace(/\s+/g, "").length;

/** 第一次进这一页时：找出能一条一条出现的文字，除了第一条都先藏起来（藏着的仍然占位，出现时版面不会跳） */
function prepareBuild(slide: HTMLElement) {
  const prose = proseOf(slide);
  if (!prose || prose.dataset.buildReady) return;
  prose.dataset.buildReady = "true";
  const units: HTMLElement[] = [];
  for (const child of Array.from(prose.children) as HTMLElement[]) {
    if (child.tagName === "UL" || child.tagName === "OL") units.push(...(Array.from(child.children) as HTMLElement[]).filter((item) => item.tagName === "LI"));
    else if (child.matches(BUILD_BLOCKS)) units.push(child);
  }
  // 以冒号结尾、而且紧挨着的就是下一条文字（或者一个列表，下一条是它的第一项）时，这一条是引子。
  // 后面跟着的是代码或图时不算：那是在引出它，不是引出再后面的文字。
  const leads = units.map((unit, i) => {
    const next = unit.nextElementSibling;
    return leadsOn(unit.textContent ?? "") && !!units[i + 1] && (next === units[i + 1] || next?.firstElementChild === units[i + 1]);
  });
  planBuild(leads).forEach((plan, i) => {
    units[i].dataset.build = plan.state;
    if (plan.lead) units[i].dataset.buildLead = "true";
  });
}

/** 这一页里能"走一步"的东西，按页面上的先后：藏着等出现的文字，和页里的播放器 */
function buildStops(slide: HTMLElement): BuildStop[] {
  return Array.from(slide.querySelectorAll<HTMLElement>("[data-build], [data-steppable]")).map((el) => {
    if (el.dataset.build) {
      return { type: "unit", state: el.dataset.build as BuildState, lead: !!el.dataset.buildLead, chars: charsOf(el), apply: (state) => void (el.dataset.build = state) };
    }
    return {
      type: "player",
      step: (dir) => {
        const detail: StepDetail = { dir };
        const event = new CustomEvent<StepDetail>("galley-step", { detail, cancelable: true });
        el.dispatchEvent(event);
        return event.defaultPrevented ? detail : null;
      },
    };
  });
}

/** 这一页的文字里，一进来就在的那几条占多大比例（按字数）。没有分步的页返回 0 */
function firstShare(slide: HTMLElement | null): number {
  const units = slide ? Array.from(slide.querySelectorAll<HTMLElement>("[data-build]")) : [];
  const total = units.reduce((sum, unit) => sum + charsOf(unit), 0);
  if (!total) return 0;
  return units.filter((unit) => unit.dataset.build === "first").reduce((sum, unit) => sum + charsOf(unit), 0) / total;
}

const DESIGN = { landscape: { w: 1600, h: 900 }, portrait: { w: 900, h: 1600 } };

export function Presentation({
  cover,
  slides,
  backHref,
  auto: autoParam = false,
  orientation: orientationParam,
  print = false,
}: {
  cover: Cover;
  slides: PresentSlide[];
  backHref: string;
  auto?: boolean;
  orientation?: Orientation;
  /** 打印（存成 PDF）：所有页一页接一页排好，打开浏览器的打印对话框 */
  print?: boolean;
}) {
  // 第 0 页是封面，最后一页是结尾
  const total = slides.length + 2;
  const [page, setPage] = useState(0);
  /** 进出三维页时的换页动画：离开的那一页在动画期间还留在画面上 */
  const [turning, setTurning] = useState<{ from: number; to: number; kind: string; dir: string } | null>(null);
  const [auto, setAuto] = useState(autoParam);
  const [orientation, setOrientation] = useState<Orientation>(orientationParam ?? "landscape");
  const [run, setRun] = useState(0); // 变了就把所有页重新挂载，动画回到开头
  // 自动播放的速度：翻页的停留时间和页里的动画一起按这个速度走（见 speed.ts）
  const [speed, setSpeed] = useState(1);
  const changeSpeed = (dir: number) => setSpeed((v) => SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, SPEEDS.indexOf(v) + dir))]);
  const [scale, setScale] = useState(1);
  const [viewport, setViewport] = useState(DESIGN.landscape);
  const [resourcesReady, setResourcesReady] = useState(false);
  const [resourceError, setResourceError] = useState("");
  const [chrome, setChrome] = useState(!autoParam);
  const slideRefs = useRef<(HTMLElement | null)[]>([]);
  const stageRef = useRef<HTMLDivElement>(null);
  const size = DESIGN[orientation];

  // ---- 换页和转场 ----
  const pageRef = useRef(0);
  useEffect(() => {
    pageRef.current = page;
  }, [page]);
  const turnToken = useRef(0);
  /** 自动播放时，当前这一页按计划是什么时刻开始的（见自动播放那一段） */
  const planned = useRef<number | null>(null);
  const autoWait = useRef<{ page: number; ms: number } | null>(null);
  const navigation = useRef({ epoch: 0 });

  // 三维页的模型、贴图都加载好了才开始翻页和自动播放（隐藏的三维页也先加载）；加载失败时显示原因。
  useEffect(() => {
    const stage = stageRef.current!;
    let cancelled = false, fontsReady = false;
    const check = () => {
      if (cancelled || !fontsReady) return;
      const failed = stage.querySelector<HTMLElement>("[data-render-surface][data-error]");
      if (failed) {
        setResourceError(failed.dataset.error!); setResourcesReady(false); return;
      }
      const slots = Array.from(stage.querySelectorAll("[data-scene3d-slot]"));
      if (slots.some((slot) => !slot.querySelector('[data-render-surface][data-ready="true"]'))) return;
      setResourcesReady(true);
    };
    const observer = new MutationObserver(check);
    observer.observe(stage, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-ready", "data-error"] });
    void document.fonts.ready.then(() => { fontsReady = true; check(); });
    return () => { cancelled = true; observer.disconnect(); };
  }, [run]);

  /** 换到第 to 页。animate 为 false 时不放转场（比如重新播放时回到封面） */
  const turnTo = useCallback(
    (to: number, animate = true) => {
      const from = pageRef.current;
      const next = Math.max(0, Math.min(total - 1, to));
      if (next === from) return;
      navigation.current.epoch++; autoWait.current = null;
      pageRef.current = next;
      // 离开的这一页：内容的进场动画到此为止；上一次转场接过的大块也放开
      const leaving = slideRefs.current[from];
      if (leaving) delete leaving.dataset.enter;
      leaving?.querySelector('[data-render-surface="scene3d"]')?.dispatchEvent(new CustomEvent("galley-scene-pause", { detail: { paused: true } }));
      document.querySelectorAll("[data-slide-hero]").forEach((el) => el.removeAttribute("data-slide-hero"));
      const doc = document as TransitionDocument;
      const kind = turnKind(slides, from, next);
      const dir = next > from ? "forward" : "back";
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      // 进出三维页：用舞台里的普通动画换页（样式见 globals.css 的"三维页的换页"），动画结束后放下旧的一页
      if (animate && !print && !reducedMotion && kind.startsWith("scene-")) {
        const token = ++turnToken.current;
        setTurning({ from, to: next, kind, dir });
        setPage(next);
        setTimeout(() => {
          if (turnToken.current === token) setTurning(null);
        }, SCENE_TURN_MS);
        return;
      }
      // 页面在后台时浏览器不出画面，视图过渡会一直等着：直接换页
      if (!animate || print || !doc.startViewTransition || document.hidden || reducedMotion) {
        setPage(next);
        return;
      }
      // 转场的种类和方向写在 <html> 上，样式按它选动画；转场结束后拿掉
      const root = document.documentElement;
      const token = ++turnToken.current;
      root.dataset.slideTurn = kind;
      root.dataset.slideDir = dir;
      if (kind === "within") {
        // 两页都有同一类大块：标成同一个东西，转场时从上一页的位置变到这一页的
        const a = proseOf(slideRefs.current[from])?.querySelector<HTMLElement>(HERO_BLOCKS);
        const b = proseOf(slideRefs.current[next])?.querySelector<HTMLElement>(HERO_BLOCKS);
        if (a && b && a.classList[0] === b.classList[0]) {
          a.dataset.slideHero = "true";
          b.dataset.slideHero = "true";
        }
      }
      const transition = doc.startViewTransition(() => flushSync(() => setPage(next)));
      const clear = () => {
        // 连着翻页时，上一次转场结束得晚：不要把这一次的标记拿掉
        if (turnToken.current !== token) return;
        delete root.dataset.slideTurn;
        delete root.dataset.slideDir;
      };
      transition.finished.then(clear, clear);
      // 连着翻页时上一次转场会被新的顶掉，浏览器用一个被拒绝的 Promise 通知这件事：这是正常情况，不算出错
      transition.ready.catch(() => {});
    },
    [total, print, slides],
  );

  const rewind = useCallback(() => {
    turnTo(0, false);
    planned.current = null; autoWait.current = null;
    setResourcesReady(false); setResourceError(""); setRun((n) => n + 1);
  }, [turnTo]);

  // 没有指定画幅时跟随屏幕方向。
  // 只认手机、平板这类触屏设备：电脑上把窗口拉窄不是要竖屏演示，画幅跟着变反而突兀。
  useLayoutEffect(() => {
    if (orientationParam || !window.matchMedia("(pointer: coarse)").matches) return;
    const adapt = () => setOrientation(window.innerHeight > window.innerWidth ? "portrait" : "landscape");
    adapt();
    window.addEventListener("resize", adapt);
    return () => window.removeEventListener("resize", adapt);
  }, [orientationParam]);

  // 缩放到窗口大小
  useLayoutEffect(() => {
    const fit = () => {
      setViewport({ w: window.innerWidth, h: window.innerHeight });
      setScale(Math.min(window.innerWidth / size.w, window.innerHeight / size.h));
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [size.w, size.h]);

  // 内容放不下时整页缩小：文字、播放器、按钮一起等比缩小（只缩字的话播放器还是会超出去）。
  // 用 transform 缩放不影响元素自己的高度，所以可以一直拿它和可用的高度比；
  // 再用负的下边距把缩小后多出来的空白收回去，页面里的垂直居中才是对的。
  // 内容的高度会变（比如 Mermaid 图加载完、动画换了一页），所以一直盯着它重新算。
  // 打印时每一页都要算，平时只算当前这一页。
  useLayoutEffect(() => {
    const targets = print ? slideRefs.current : [slideRefs.current[page]];
    const observers = targets.map((slide) => {
      const el = slide?.querySelector<HTMLElement>(".galley-slide-body");
      if (!slide || !el || slide.hasAttribute("data-scene3d-slot")) return null;
      const fit = () => fitSlide(slide, el);
      fit();
      const ro = new ResizeObserver(fit);
      ro.observe(el);
      return ro;
    });
    return () => observers.forEach((ro) => ro?.disconnect());
  }, [page, run, orientation, print]);

  // 打印：屏幕上按窗口宽度缩小预览，真正打印时恢复原大（一页 PDF 正好是一页幻灯片）。
  // 打印前后的切换直接改样式：打印对话框弹出之前浏览器就要排版，等 React 重新渲染来不及。
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!print || !stage) return;
    const preview = () => void (stage.style.zoom = String(Math.min(1, (window.innerWidth - 32) / size.w)));
    const actual = () => void (stage.style.zoom = "1");
    preview();
    window.addEventListener("resize", preview);
    window.addEventListener("beforeprint", actual);
    window.addEventListener("afterprint", preview);
    return () => {
      window.removeEventListener("resize", preview);
      window.removeEventListener("beforeprint", actual);
      window.removeEventListener("afterprint", preview);
    };
  }, [print, size.w]);

  // 打印：等待所有 Mermaid 页完成渲染和布局，避免导出的 PDF 留下占位框。
  useEffect(() => {
    const stage = stageRef.current;
    if (!print || !stage) return;
    return printWhenDiagramsReady(stage, document.fonts.ready, () => window.print());
  }, [print]);

  /** 这一页至少停留多久（毫秒，已经按速度算过）：按页面文字的长短估 */
  const pageStay = useCallback(
    (p: number) => {
      const slide = p >= 1 && p <= slides.length ? slides[p - 1] : null;
      return (slide ? defaultPageStay(slide.text) : 1000) / speed;
    },
    [slides, speed],
  );

  /** 让当前页里的东西走一步；返回它接没接，以及建议等多久再走下一步 */
  const stepInside = useCallback(
    (dir: number): StepDetail | null => {
      const slide = slideRefs.current[page];
      if (!slide) return null;
      const stops = buildStops(slide);
      const result = advance(stops, dir);
      if (!result) return null;
      if ("player" in result) return { dir, ...result.player };
      // 出现了一条文字：自动播放时，它按自己的字数分摊这一页的时间
      const total = stops.reduce((sum, stop) => sum + (stop.type === "unit" ? stop.chars : 0), 0);
      return { dir, wait: total ? (pageStay(page) * result.chars) / total : undefined };
    },
    [page, pageStay],
  );

  // 进到一页：这一页的内容依次进场；能一条一条出现的文字先藏好。
  // 用 layout effect：要赶在这一页第一次画出来之前（也赶在转场拍"之后"那一张之前）。
  useLayoutEffect(() => {
    if (print) return;
    slideRefs.current.forEach((slide, i) => {
      if (!slide) return;
      if (i === page) slide.dataset.enter = "true";
      else delete slide.dataset.enter;
    });
    const slide = slideRefs.current[page];
    if (slide) prepareBuild(slide);
  }, [page, run, print]);

  const move = useCallback(
    (dir: number) => {
      if (!resourcesReady) return null;
      navigation.current.epoch++; autoWait.current = null;
      const inner = stepInside(dir);
      if (inner) return inner;
      turnTo(page + dir);
      return null;
    },
    [stepInside, turnTo, page, resourcesReady],
  );

  // 放大图表时暂停自动翻页，让读者能停下来查看细节。
  useEffect(() => {
    const pause = () => setAuto(false);
    window.addEventListener("galley-diagram-open", pause);
    return () => window.removeEventListener("galley-diagram-open", pause);
  }, []);

  // 键盘（打印模式下不翻页）
  useEffect(() => {
    if (print) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector(".galley-diagram-dialog[open]")) return;
      if (e.key === "Escape") {
        if (!document.fullscreenElement) window.location.href = backHref;
        return;
      }
      const next = ["ArrowRight", "ArrowDown", "PageDown", " ", "Enter"].includes(e.key);
      const prev = ["ArrowLeft", "ArrowUp", "PageUp", "Backspace"].includes(e.key);
      if (next || prev) {
        // 自动播放时按方向键就停下来，改成手动翻
        e.preventDefault();
        if (auto) setAuto(false);
        move(next ? 1 : -1);
      } else if (e.key === "a" || e.key === "A") setAuto((v) => !v);
      else if (e.key === "r" || e.key === "R") { rewind(); setAuto(true); }
      else if (e.key === "-" || e.key === "_") changeSpeed(-1);
      else if (e.key === "=" || e.key === "+") changeSpeed(1);
      else if (e.key === "Home") turnTo(0);
      else if (e.key === "End") turnTo(total - 1);
      else if (e.key === "f" || e.key === "F") {
        if (document.fullscreenElement) void document.exitFullscreen();
        else void document.documentElement.requestFullscreen?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [auto, move, turnTo, rewind, total, backHref, print]);

  // 控制条：鼠标不动两秒后隐藏
  useEffect(() => {
    if (autoParam) return;
    let t: ReturnType<typeof setTimeout>;
    const wake = () => {
      setChrome(true);
      clearTimeout(t);
      t = setTimeout(() => setChrome(false), 2200);
    };
    wake();
    window.addEventListener("mousemove", wake);
    return () => {
      clearTimeout(t);
      window.removeEventListener("mousemove", wake);
    };
  }, [autoParam]);

  // 自动播放
  const previousAuto = useRef(auto);
  useEffect(() => {
    if (previousAuto.current === auto) return;
    previousAuto.current = auto;
    slideRefs.current[page]?.querySelector('[data-render-surface="scene3d"]')?.dispatchEvent(new CustomEvent("galley-scene-pause", { detail: { paused: !auto } }));
  }, [auto, page]);

  useEffect(() => {
    if (!auto || !resourcesReady) return;
    if (page >= total - 1) {
      const t = setTimeout(() => {
        if (!autoParam) setAuto(false);
      }, pageStay(page));
      return () => clearTimeout(t);
    }
    const reading = pageStay(page);
    const cursor = navigation.current, epoch = cursor.epoch;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    // 按计划的时刻排，不按"上一下实际发生的时刻"排：定时器每次都会晚一点点，一拍一拍累加起来，
    // 长的演示到后面就越走越慢。at 是下一件事按计划该发生的时刻；这一页按计划的开始时刻接着上一页的结束时刻
    // （差得太多说明中间暂停过、手动翻过页，就从现在重新算）。
    const now = performance.now();
    const pageStart = planned.current !== null && Math.abs(planned.current - now) < 250 ? planned.current : now;
    let at = pageStart;
    const after = (ms: number, fn: () => void) => {
      at += ms;
      timer = setTimeout(fn, Math.max(0, at - performance.now()));
    };
    const tick = () => {
      if (cancelled) return;
      const inner = stepInside(1);
      if (inner) {
        // 页里动画给的等待时间已经按速度算过了（它们也在用同一个速度）
        after(inner.wait ?? 600, tick);
        return;
      }
      // 页里的东西都走完了：这一页还没停够就等够，然后翻页
      const left = pageStart + reading - at;
      if (left > 1) after(left, tick);
      else {
        planned.current = at;
        turnTo(page + 1);
      }
    };
    // 先让这一页显示出来、动画开始，再开始往下走。
    // 文字一条一条出现的页：一进来就在的那几条，先留出它们那一份时间。
    const share = firstShare(slideRefs.current[page]);
    const lead = share > 0 ? reading * share : 0;
    const remaining = autoWait.current;
    autoWait.current = null;
    after(remaining?.page === page ? remaining.ms / speed : Math.max(1200 / speed, lead), tick);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (cursor.epoch === epoch) autoWait.current = { page, ms: Math.max(0, at - performance.now()) * speed };
    };
  }, [auto, autoParam, speed, page, total, stepInside, turnTo, pageStay, resourcesReady]);

  /** 一页在三维换页中的角色：离开的那一页留在画面上退出，进来的那一页按同样的种类和方向进场 */
  const turnProps = (i: number) => {
    if (!turning || (i !== turning.from && i !== turning.to)) return { hidden: !print && page !== i };
    return { hidden: false, "data-turn": turning.kind, "data-dir": turning.dir, "data-leaving": i === turning.from || undefined };
  };
  const immersive = !!slides[page - 1]?.scene3d;
  const immersiveFrame = immersive || !!(turning && (slides[turning.from - 1]?.scene3d || slides[turning.to - 1]?.scene3d));

  return (
    <div
      className="galley-present"
      data-orientation={orientation}
      data-chrome={chrome || undefined}
      data-print={print || undefined}
      data-immersive={immersive || undefined}
      style={print ? ({ "--slide-w": `${size.w}px`, "--slide-h": `${size.h}px` } as CSSProperties) : undefined}
      onClick={(e) => !auto && e.target === e.currentTarget && move(1)}
    >
      {resourceError && <p role="alert" className="galley-present-resource-error">{resourceError}</p>}
      <div
        ref={stageRef}
        className="galley-present-stage"
        style={
          (print
            ? { width: size.w }
            : { width: immersiveFrame ? viewport.w / scale : size.w, height: immersiveFrame ? viewport.h / scale : size.h, transform: `translate(-50%, -50%) scale(${scale})` }) as CSSProperties
        }
      >
        <PresentSpeed.Provider value={speed}>
        <div key={run} className="galley-present-slides">
          <section ref={(el) => void (slideRefs.current[0] = el)} className="galley-slide galley-slide-cover" data-current={page === 0 || undefined} {...turnProps(0)}>
            <p className="galley-slide-site">{cover.site}</p>
            <h1>{cover.title}</h1>
            {cover.summary && <p className="galley-slide-summary">{cover.summary}</p>}
            {cover.date && <p className="galley-slide-date">{cover.date}</p>}
          </section>
          {slides.map((s, i) => (
            <section key={i} ref={(el) => void (slideRefs.current[i + 1] = el)} className="galley-slide" data-scene3d-slot={s.scene3d ? "" : undefined} data-current={page === i + 1 || undefined} {...turnProps(i + 1)}>
              {s.scene3d ? <Scene3DPlayer {...s.scene3d} /> : <div className="galley-slide-body galley-prose">
                {s.section && <p className="galley-slide-section">{s.section}</p>}
                {s.content}
              </div>}
            </section>
          ))}
          <section ref={(el) => void (slideRefs.current[total - 1] = el)} className="galley-slide galley-slide-cover" data-current={page === total - 1 || undefined} {...turnProps(total - 1)}>
            <h1>{cover.title}</h1>
            <p className="galley-slide-site">{cover.site}</p>
            {cover.url && <p className="galley-slide-date">{cover.url.replace(/^https?:\/\//, "")}</p>}
          </section>
        </div>
        </PresentSpeed.Provider>
      </div>

      {print && (
        <>
          {/* 纸张大小跟着幻灯片走：一页 PDF 就是一页幻灯片 */}
          <style>{`@page { size: ${size.w}px ${size.h}px; margin: 0; }`}</style>
          <p className="galley-present-print-hint">
            打印对话框里选「存储为 PDF」，边距选「无」，勾上「背景图形」。没有弹出的话按 ⌘P 或 Ctrl+P。<a href={backHref}>返回</a>
          </p>
        </>
      )}

      {!autoParam && !print && (
        <>
          <div className="galley-present-progress" aria-hidden="true">
            <i style={{ width: `${(page / (total - 1)) * 100}%` }} />
          </div>
          <nav className="galley-present-bar" aria-label="演示控制">
            <a href={backHref} aria-label="退出演示" title="退出（Esc）">
              ✕
            </a>
            <button type="button" onClick={() => move(-1)} aria-label="上一步" title="上一步（←）">
              ←
            </button>
            <span className="galley-present-count">
              {page + 1} / {total}
            </span>
            <button type="button" onClick={() => move(1)} aria-label="下一步" title="下一步（→ 或空格）">
              →
            </button>
            <button type="button" className="galley-present-auto" onClick={() => setAuto((v) => !v)} aria-pressed={auto} title="自动播放（A）">
              {auto ? "❚❚ 暂停" : "▶ 自动播放"}
            </button>
            <span className="galley-present-speed" role="group" aria-label="自动播放的速度">
              <button type="button" onClick={() => changeSpeed(-1)} disabled={speed === SPEEDS[0]} aria-label="慢一点" title="慢一点（-）">
                −
              </button>
              <span>{formatSpeed(speed)}</span>
              <button type="button" onClick={() => changeSpeed(1)} disabled={speed === SPEEDS[SPEEDS.length - 1]} aria-label="快一点" title="快一点（=）">
                +
              </button>
            </span>
            <button
              type="button"
              onClick={() => (document.fullscreenElement ? void document.exitFullscreen() : void document.documentElement.requestFullscreen?.())}
              title="全屏（F）"
            >
              全屏
            </button>
            {/* 存成 PDF：换成打印模式（网址加上 print=1），所有页排好后打开打印对话框 */}
            <a href={`?print=1&orientation=${orientation}`} title="存成 PDF（每页一张幻灯片）">
              PDF
            </a>
          </nav>
        </>
      )}
    </div>
  );
}

/** 一页内容放不下时整页等比缩小，见上面用到它的地方。 */
function fitSlide(slide: HTMLElement, el: HTMLElement) {
  const style = getComputedStyle(slide);
  const available = slide.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const natural = el.offsetHeight;
  const f = natural > available ? Math.max(0.5, available / natural) : 1;
  el.style.transform = f < 1 ? `scale(${f})` : "";
  el.style.marginBottom = f < 1 ? `${-natural * (1 - f)}px` : "";
  // 缩到最小还放不下时从顶部开始排，至少标题和开头不会被裁掉
  if (natural * f > available + 1) slide.dataset.overflow = "true";
  else delete slide.dataset.overflow;
}
