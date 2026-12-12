"use client";

import { useEffect, useRef, useState } from "react";
import type { Scene3D } from "@/core/scene3d/schema";
import { createScene3DWorld } from "./scene3d-world";
import { createScenePlayback } from "./scene-playback";
import { usePresentSpeed } from "./speed";

type Props = { id: string; title: string; scene: Scene3D; fullScreen?: boolean };

/**
 * 三维场景的播放器：同一场景按镜头（shot）连续运镜。
 * - 文章里：自己从头播放；
 * - 演示里的三维页：由演示一步一步推进（"galley-step" 事件），一个镜头一步；
 * - 全屏（整篇文章就是一个三维场景时的演示页）：自己播放，空格暂停，R 重播，F 全屏。
 */
export function Scene3DPlayer({ title, scene, fullScreen = false }: Props) {
  const root = useRef<HTMLElement>(null), canvas = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState("");
  const speed = usePresentSpeed(), speedRef = useRef(speed);
  useEffect(() => { speedRef.current = speed; }, [speed]);
  useEffect(() => {
    const element = root.current!, surface = canvas.current!;
    let cancelled = false, cleanup: (() => void) | undefined;
    const setup = async () => {
      let world: Awaited<ReturnType<typeof createScene3DWorld>>;
      try { world = await createScene3DWorld(surface, element, scene);
        if (cancelled) { world.dispose(); return; } }
      catch (cause) {
        if (cancelled) return;
        element.dataset.error = cause instanceof Error ? cause.message : "三维场景资源加载失败";
        setError(element.dataset.error); return;
      }
      let offset = 0;
      const starts = scene.shots.map((shot) => { const start=offset; offset+=shot.duration; return start; });
      const steps = scene.shots.map((shot) => ({ duration: shot.duration, stay: shot.duration }));
      const playback = createScenePlayback({
        element, steps, speed: () => speedRef.current,
        draw(index, elapsed) {
          const time = index < 0 ? 0 : starts[index] + Math.min(1, elapsed / steps[index].stay) * scene.shots[index].duration;
          world.draw(time);
        },
      });
      const start = () => playback.go(0, true, true);
      const onKey = (event: KeyboardEvent) => {
        if (!fullScreen || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.code === "Space") { event.preventDefault(); playback.toggle(); }
        if (event.key.toLowerCase() === "r") start();
        if (event.key.toLowerCase() === "f") {
          if (document.fullscreenElement) void document.exitFullscreen();
          else void element.requestFullscreen();
        }
      };
      const onLost = (event: Event) => {
        event.preventDefault(); element.dataset.error = "WebGL 上下文丢失，请重新加载"; setError(element.dataset.error);
      };
      const onPause = (event: Event) => playback.setPaused((event as CustomEvent<{ paused: boolean }>).detail.paused);
      element.addEventListener("galley-scene-pause", onPause);
      window.addEventListener("keydown", onKey);
      surface.addEventListener("webglcontextlost", onLost);
      element.dataset.ready = "true";
      const readyFrame = requestAnimationFrame(() => { if (fullScreen || !element.closest(".galley-present")) start(); });
      cleanup = () => {
        delete element.dataset.ready;
        cancelAnimationFrame(readyFrame); playback.dispose(); world.dispose();
        window.removeEventListener("keydown", onKey);
        surface.removeEventListener("webglcontextlost", onLost);
        element.removeEventListener("galley-scene-pause", onPause);
      };
    };
    void setup();
    return () => { cancelled = true; cleanup?.(); };
  }, [scene, fullScreen]);
  return (
    <section ref={root} className={`galley-scene3d${fullScreen ? " galley-scene3d-film galley-present-stage" : ""}`} data-render-surface="scene3d" data-steppable={!fullScreen ? "scene3d" : undefined} aria-label={title}>
      <canvas ref={canvas} aria-label={title} />
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
