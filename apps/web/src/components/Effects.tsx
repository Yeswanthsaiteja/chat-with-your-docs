"use client";

import { useEffect } from "react";

/**
 * Pointer effects for the whole app, from one set of delegated listeners:
 * - .spotlight / .btn: --mx/--my, the pointer's position inside the element
 * - .tilt: --rx/--ry, a few degrees of 3D tilt toward the pointer
 * - the backdrop: --px/--py on <html>, the pointer across the window (-1…1), for parallax
 * - .btn: a ripple span where it was pressed
 * Values are written through the CSSOM (style.setProperty), which the CSP allows; it only
 * blocks style attributes in markup. Nothing runs for touch-only devices or reduced motion.
 */
export function Effects() {
  useEffect(() => {
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
    const root = document.documentElement;
    let frame = 0;
    let last: PointerEvent | null = null;
    let tilted: HTMLElement | null = null;

    const apply = () => {
      frame = 0;
      const e = last;
      if (!e) return;
      root.style.setProperty("--px", ((e.clientX / window.innerWidth) * 2 - 1).toFixed(3));
      root.style.setProperty("--py", ((e.clientY / window.innerHeight) * 2 - 1).toFixed(3));
      const target = e.target instanceof Element ? e.target : null;
      const lit = target?.closest<HTMLElement>(".spotlight, .btn");
      if (lit) {
        const r = lit.getBoundingClientRect();
        lit.style.setProperty("--mx", `${e.clientX - r.left}px`);
        lit.style.setProperty("--my", `${e.clientY - r.top}px`);
      }
      const tilt = target?.closest<HTMLElement>(".tilt") ?? null;
      if (tilted && tilted !== tilt) {
        tilted.style.setProperty("--rx", "0deg");
        tilted.style.setProperty("--ry", "0deg");
      }
      tilted = tilt;
      if (tilt) {
        const r = tilt.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width - 0.5;
        const y = (e.clientY - r.top) / r.height - 0.5;
        tilt.style.setProperty("--rx", `${(-y * 6).toFixed(2)}deg`);
        tilt.style.setProperty("--ry", `${(x * 8).toFixed(2)}deg`);
      }
    };

    const onMove = (e: PointerEvent) => {
      if (still.matches || !fine.matches) return;
      last = e;
      if (!frame) frame = requestAnimationFrame(apply);
    };

    const onDown = (e: PointerEvent) => {
      if (still.matches || e.button !== 0) return;
      const btn = e.target instanceof Element ? e.target.closest<HTMLElement>(".btn") : null;
      if (!btn || (btn as HTMLButtonElement).disabled) return;
      const r = btn.getBoundingClientRect();
      const dot = document.createElement("span");
      dot.className = "ripple";
      dot.setAttribute("aria-hidden", "true");
      dot.style.setProperty("left", `${e.clientX - r.left}px`);
      dot.style.setProperty("top", `${e.clientY - r.top}px`);
      btn.appendChild(dot);
      dot.addEventListener("animationend", () => dot.remove(), { once: true });
    };

    document.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerdown", onDown, { passive: true });
    return () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerdown", onDown);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);
  return null;
}
