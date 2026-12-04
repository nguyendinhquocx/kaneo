import { describe, expect, it } from "vitest";
import { getListMotionSettings } from "./motion";

describe("List drag motion settings", () => {
  it("disables sortable, row, and overlay animation when reduced motion is preferred", () => {
    expect(getListMotionSettings(true)).toEqual({
      sortableTransition: {
        duration: 0,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
      },
      rowTransition: { duration: 0 },
      dropAnimation: null,
      transformTransition: "transform 0ms cubic-bezier(0.2, 0, 0, 1)",
    });
  });

  it("keeps the short 180ms settle animation when reduced motion is not preferred", () => {
    expect(getListMotionSettings(false)).toEqual({
      sortableTransition: {
        duration: 180,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
      },
      rowTransition: { duration: 0.18, ease: [0.2, 0, 0, 1] },
      dropAnimation: {
        duration: 180,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
      },
      transformTransition: "transform 180ms cubic-bezier(0.2, 0, 0, 1)",
    });
  });
});
