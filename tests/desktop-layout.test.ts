import { expect, it } from "vitest";
import {
  normalizeSplitSizes,
  resizeAdjacentPanels,
  sanitizeStoredLayout,
} from "../apps/desktop/src/renderer/src/components/ResizableSplit";

it("sanitizes corrupt stored layouts and computes bounded adjacent split resizes", () => {
  const specs = [
    { id: "sidebar", defaultSize: 16, minSize: 10, maxSize: 38 },
    { id: "workspace", defaultSize: 42, minSize: 18, maxSize: 82 },
    { id: "chat", defaultSize: 42, minSize: 18, maxSize: 82 },
  ];

  expect(sanitizeStoredLayout(null, specs)).toBeNull();
  expect(sanitizeStoredLayout([], specs)).toBeNull();
  expect(sanitizeStoredLayout({ sidebar: 0, workspace: 0, chat: 0 }, specs)).toBeNull();
  expect(sanitizeStoredLayout({ sidebar: "16%", workspace: "42%", chat: "42%" }, specs)).toBeNull();
  expect(sanitizeStoredLayout({ workspace: 50, chat: 50 }, specs)).toBeNull();
  expect(sanitizeStoredLayout({ sidebar: Number.NaN, workspace: 42, chat: 42 }, specs)).toBeNull();

  // Valid legacy values are normalized and clamped to constraints while summing to 100
  const clamped = sanitizeStoredLayout({ sidebar: 5, workspace: 90, chat: 5 }, specs);
  expect(clamped).not.toBeNull();
  expect(clamped![0]).toBeGreaterThanOrEqual(10);
  expect(clamped![2]).toBeGreaterThanOrEqual(18);
  expect(clamped!.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 2);

  // Adjacent drag respects pair budget and min/max bounds
  const start = normalizeSplitSizes([16, 42, 42], specs);
  const grewSidebar = resizeAdjacentPanels(start, 0, 50, specs);
  expect(grewSidebar[0]).toBe(38);
  expect(grewSidebar[1]).toBe(20);
  expect(grewSidebar[2]).toBe(42);

  const shrunkChat = resizeAdjacentPanels(start, 1, 30, specs);
  expect(shrunkChat[0]).toBe(16);
  expect(shrunkChat[1]).toBe(66);
  expect(shrunkChat[2]).toBe(18);
  expect(shrunkChat.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 2);
});
