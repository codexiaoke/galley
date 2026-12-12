type Step = { duration: number; stay: number };
type StepDetail = { dir: number; wait?: number };

/** WebGL 播放器共用的逐步时钟：每一帧按"第几步、这一步放到第几毫秒"绘制，跟随演示的速度，可以暂停。 */
export function createScenePlayback({ element, steps, speed, draw }: {
  element: HTMLElement; steps: readonly Step[]; speed: () => number;
  draw: (index: number, elapsed: number) => void;
}) {
  let index = -1, start = performance.now(), rate = speed(), animate = false, playing = false;
  let pausedMs: number | undefined;
  let raf = 0;
  const elapsed = () => {
    if (pausedMs !== undefined) return pausedMs;
    if (!animate) return Infinity;
    const now = performance.now(), ms = (now - start) * rate, nextRate = speed();
    if (nextRate !== rate) { start = now - ms / nextRate; rate = nextRate; }
    return ms;
  };
  const setPaused = (pause: boolean) => {
    if (pause && pausedMs === undefined) pausedMs = elapsed();
    else if (!pause && pausedMs !== undefined) {
      rate = speed(); start = performance.now() - pausedMs / rate; pausedMs = undefined;
    }
  };
  const render = () => {
    const ms = elapsed();
    const moving = String(index >= 0 && ms < steps[index].duration);
    if (element.dataset.animating !== moving) element.dataset.animating = moving;
    draw(index, ms);
  };
  const go = (next: number, animation: boolean, autoplay = false) => {
    index = Math.max(-1, Math.min(steps.length - 1, next));
    start = performance.now(); rate = speed(); animate = animation; playing = autoplay; pausedMs = undefined;
    element.dataset.step = String(index);
    render();
  };
  const toggle = () => {
    if (playing) { setPaused(true); playing = false; }
    else if (index < 0 || (index === steps.length - 1 && elapsed() >= steps[index].duration)) go(0, true, true);
    else {
      setPaused(false);
      animate = true; playing = true;
    }
  };
  const onStep = (event: Event) => {
    const e = event as CustomEvent<StepDetail>;
    const next = index + (e.detail.dir > 0 ? 1 : -1);
    if (next < -1 || next >= steps.length) return;
    e.preventDefault();
    if (next >= 0) e.detail.wait = steps[next].stay / speed();
    go(next, e.detail.dir > 0);
  };
  const tick = () => {
    render();
    if (playing && pausedMs === undefined && elapsed() >= steps[index].stay) {
      if (index < steps.length - 1) go(index + 1, true, true);
      else playing = false;
    }
    raf = requestAnimationFrame(tick);
  };
  element.addEventListener("galley-step", onStep);
  render(); raf = requestAnimationFrame(tick);
  return { go, toggle, setPaused, dispose() {
    cancelAnimationFrame(raf);
    element.removeEventListener("galley-step", onStep);
  } };
}
