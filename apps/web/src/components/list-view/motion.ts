import type { DropAnimation } from "@dnd-kit/core";
import type { Transition } from "framer-motion";

const durationMs = 180;
const easingCss = "cubic-bezier(0.2, 0, 0, 1)";
const easingMotion = [0.2, 0, 0, 1] as const;

export function getListMotionSettings(reduceMotion: boolean) {
  return {
    sortableTransition: {
      duration: reduceMotion ? 0 : durationMs,
      easing: easingCss,
    },
    rowTransition: (reduceMotion
      ? { duration: 0 }
      : {
          duration: durationMs / 1000,
          ease: easingMotion,
        }) satisfies Transition,
    dropAnimation: (reduceMotion
      ? null
      : {
          duration: durationMs,
          easing: easingCss,
        }) satisfies DropAnimation | null,
    transformTransition: `transform ${reduceMotion ? 0 : durationMs}ms ${easingCss}`,
  };
}
