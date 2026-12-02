import { expect, it } from "vitest";
import { parsePatch } from "../apps/desktop/src/renderer/src/components/workspace/DiffPatch";

it("anchors inline comments on their original side across hunks and header-like content", () => {
  const patch = [
    "diff --git a/a.txt b/a.txt", "--- a/a.txt", "+++ b/a.txt", "@@ -4,2 +4,2 @@",
    "--- removed", "+++ inserted", " same", "@@ -22 +26 @@ function", "-old", "+new", "",
  ].join("\n");
  expect(parsePatch(patch).filter(row => row.kind !== "hunk")).toEqual([
    { kind: "del", oldLine: 4, text: "-- removed" }, { kind: "add", newLine: 4, text: "++ inserted" },
    { kind: "context", oldLine: 5, newLine: 5, text: "same" },
    { kind: "del", oldLine: 22, text: "old" }, { kind: "add", newLine: 26, text: "new" },
  ]);
});
it("waits for the rest of a paginated line before allowing a comment on it", () => {
  const start = "@@ -0,0 +1,2 @@\n+first\n+sec";
  expect(parsePatch(start, true).at(-1)).toMatchObject({ text: "first", newLine: 1 });
  expect(parsePatch(start + "ond\n").at(-1)).toMatchObject({ text: "second", newLine: 2 });
});
