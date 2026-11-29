import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface PaneConstraint {
  id: string;
  defaultSize: number;
  minSize?: number;
  maxSize?: number;
}

export interface SplitPaneSpec extends PaneConstraint {
  content: React.ReactNode;
}

export interface ResizableSplitProps {
  orientation: "horizontal" | "vertical";
  panes: SplitPaneSpec[];
  storageKey?: string;
  legacyStorageKey?: string;
  className?: string;
}

const DEFAULT_MIN = 10;
const DEFAULT_MAX = 90;

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function normalizeSplitSizes(rawSizes: readonly number[], specs: readonly PaneConstraint[]): number[] {
  const count = specs.length;
  if (count === 0) return [];
  if (count === 1) return [100];

  const mins = specs.map((s) => Math.max(1, Math.min(99, s.minSize ?? DEFAULT_MIN)));
  const maxs = specs.map((s, idx) => Math.max(mins[idx]!, Math.min(99, s.maxSize ?? DEFAULT_MAX)));

  const positive = rawSizes.map((v, idx) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : Math.max(1, specs[idx]!.defaultSize),
  );
  const rawSum = positive.reduce((acc, v) => acc + v, 0);
  const sizes = rawSum > 0 ? positive.map((v) => (v / rawSum) * 100) : specs.map(() => 100 / count);

  // Iteratively clamp and redistribute any surplus/deficit across unconstrained panes.
  for (let pass = 0; pass < 6; pass++) {
    let delta = 0;
    for (let i = 0; i < count; i++) {
      const clamped = Math.min(maxs[i]!, Math.max(mins[i]!, sizes[i]!));
      delta += sizes[i]! - clamped;
      sizes[i] = clamped;
    }
    if (Math.abs(delta) < 1e-4) break;

    const adjustable: number[] = [];
    for (let i = 0; i < count; i++) {
      if ((delta > 0 && sizes[i]! < maxs[i]! - 1e-4) || (delta < 0 && sizes[i]! > mins[i]! + 1e-4)) {
        adjustable.push(i);
      }
    }
    if (adjustable.length === 0) break;

    const share = delta / adjustable.length;
    for (const idx of adjustable) {
      sizes[idx] = sizes[idx]! + share;
    }
  }

  const rounded = sizes.map(round3);
  const sumExceptLast = rounded.slice(0, -1).reduce((acc, v) => acc + v, 0);
  rounded[count - 1] = round3(Math.max(1, 100 - sumExceptLast));
  return rounded;
}

export function sanitizeStoredLayout(raw: unknown, specs: readonly PaneConstraint[]): number[] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== specs.length) return null;

  const extracted: number[] = [];
  for (const spec of specs) {
    const val = record[spec.id];
    if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
      return null;
    }
    extracted.push(val);
  }
  const sum = extracted.reduce((acc, v) => acc + v, 0);
  if (!Number.isFinite(sum) || sum <= 0) return null;

  return normalizeSplitSizes(extracted, specs);
}

export function resizeAdjacentPanels(
  startSizes: readonly number[],
  leftIndex: number,
  deltaPct: number,
  specs: readonly PaneConstraint[],
): number[] {
  const rightIndex = leftIndex + 1;
  if (
    leftIndex < 0 ||
    rightIndex >= startSizes.length ||
    rightIndex >= specs.length ||
    !Number.isFinite(deltaPct)
  ) {
    return [...startSizes];
  }

  const sA = startSizes[leftIndex]!;
  const sB = startSizes[rightIndex]!;
  const pairTotal = sA + sB;
  const minA = specs[leftIndex]!.minSize ?? DEFAULT_MIN;
  const maxA = specs[leftIndex]!.maxSize ?? DEFAULT_MAX;
  const minB = specs[rightIndex]!.minSize ?? DEFAULT_MIN;
  const maxB = specs[rightIndex]!.maxSize ?? DEFAULT_MAX;

  const minDelta = Math.max(minA - sA, sB - maxB);
  const maxDelta = Math.min(maxA - sA, sB - minB);
  if (minDelta > maxDelta) return [...startSizes];

  const clamped = Math.min(maxDelta, Math.max(minDelta, deltaPct));
  const nextA = round3(sA + clamped);
  const nextB = round3(pairTotal - nextA);

  const next = [...startSizes];
  next[leftIndex] = nextA;
  next[rightIndex] = nextB;
  return next;
}

function toLayoutMap(sizes: readonly number[], specs: readonly PaneConstraint[]): Record<string, number> {
  const map: Record<string, number> = {};
  for (let i = 0; i < specs.length; i++) {
    map[specs[i]!.id] = sizes[i]!;
  }
  return map;
}

function loadLayoutForSignature(
  specs: readonly PaneConstraint[],
  storageKey?: string,
  legacyStorageKey?: string,
): number[] {
  const defaults = normalizeSplitSizes(
    specs.map((s) => s.defaultSize),
    specs,
  );
  if (!storageKey && !legacyStorageKey) return defaults;

  const signature = specs.map((s) => s.id).join(",");
  const candidates = [
    storageKey ? `${storageKey}:${signature}` : undefined,
    legacyStorageKey,
  ].filter((k): k is string => Boolean(k));

  for (const key of candidates) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as unknown;
      const sanitized = sanitizeStoredLayout(parsed, specs);
      if (sanitized) return sanitized;
    } catch {
      // Ignore corrupt or inaccessible storage entries.
    }
  }
  return defaults;
}

function saveLayoutForSignature(
  sizes: readonly number[],
  specs: readonly PaneConstraint[],
  storageKey?: string,
): void {
  if (!storageKey || sizes.length !== specs.length) return;
  const signature = specs.map((s) => s.id).join(",");
  try {
    localStorage.setItem(`${storageKey}:${signature}`, JSON.stringify(toLayoutMap(sizes, specs)));
  } catch {
    // Storage unavailable.
  }
}

export const ResizableSplit: React.FC<ResizableSplitProps> = ({
  orientation,
  panes,
  storageKey,
  legacyStorageKey,
  className = "",
}) => {
  const isHorizontal = orientation === "horizontal";
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  const signature = panes.map((p) => p.id).join(",");
  const constraints = useMemo<PaneConstraint[]>(
    () =>
      panes.map(({ id, defaultSize, minSize, maxSize }) => ({
        id,
        defaultSize,
        minSize,
        maxSize,
      })),
    // Recompute constraints only when pane topology or constraint values change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [signature, panes.map((p) => `${p.defaultSize}:${p.minSize ?? ""}:${p.maxSize ?? ""}`).join("|")],
  );

  const [sizesBySignature, setSizesBySignature] = useState<Record<string, number[]>>(() => ({
    [signature]: loadLayoutForSignature(constraints, storageKey, legacyStorageKey),
  }));
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);

  // Ensure the active pane signature always has a valid normalized size array.
  const activeSizes = useMemo(() => {
    const existing = sizesBySignature[signature];
    if (existing && existing.length === constraints.length) return existing;
    return loadLayoutForSignature(constraints, storageKey, legacyStorageKey);
  }, [sizesBySignature, signature, constraints, storageKey, legacyStorageKey]);

  const activeSizesRef = useRef(activeSizes);
  activeSizesRef.current = activeSizes;
  const constraintsRef = useRef(constraints);
  constraintsRef.current = constraints;
  const signatureRef = useRef(signature);
  signatureRef.current = signature;

  useEffect(() => {
    setSizesBySignature((prev) => {
      if (prev[signature] && prev[signature]!.length === constraints.length) return prev;
      return {
        ...prev,
        [signature]: loadLayoutForSignature(constraints, storageKey, legacyStorageKey),
      };
    });
  }, [signature, constraints, storageKey, legacyStorageKey]);

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
      cleanupDragRef.current = null;
    };
  }, []);

  const commitSizes = useCallback(
    (sig: string, nextSizes: number[], specs: readonly PaneConstraint[]) => {
      setSizesBySignature((prev) => ({ ...prev, [sig]: nextSizes }));
      saveLayoutForSignature(nextSizes, specs, storageKey);
    },
    [storageKey],
  );

  const startDrag = useCallback(
    (separatorIndex: number, startCoord: number, isTouch: boolean) => {
      const container = containerRef.current;
      if (!container) return;

      cleanupDragRef.current?.();

      const containerRect = container.getBoundingClientRect();
      const separatorTotalPx = Array.from(container.children)
        .filter((el) => el.hasAttribute("data-separator"))
        .reduce((sum, el) => {
          const r = el.getBoundingClientRect();
          return sum + (isHorizontal ? r.width : r.height);
        }, 0);
      const totalPx = isHorizontal ? containerRect.width : containerRect.height;
      const usablePx = Math.max(1, totalPx - separatorTotalPx);

      const startSizes = [...activeSizesRef.current];
      const specs = constraintsRef.current;
      const sig = signatureRef.current;
      let latestSizes = startSizes;

      setDraggingIndex(separatorIndex);

      const applyCoord = (clientCoord: number) => {
        const deltaPx = clientCoord - startCoord;
        const deltaPct = (deltaPx / usablePx) * 100;
        const nextSizes = resizeAdjacentPanels(startSizes, separatorIndex, deltaPct, specs);
        latestSizes = nextSizes;
        setSizesBySignature((prev) => ({ ...prev, [sig]: nextSizes }));
      };

      const onMouseMove = (ev: MouseEvent) => {
        ev.preventDefault();
        applyCoord(isHorizontal ? ev.clientX : ev.clientY);
      };

      const onTouchMove = (ev: TouchEvent) => {
        const touch = ev.touches[0];
        if (!touch) return;
        ev.preventDefault();
        applyCoord(isHorizontal ? touch.clientX : touch.clientY);
      };

      const finish = () => {
        cleanup();
        setDraggingIndex(null);
        saveLayoutForSignature(latestSizes, specs, storageKey);
      };

      const cleanup = () => {
        window.removeEventListener("mousemove", onMouseMove, true);
        window.removeEventListener("mouseup", finish, true);
        window.removeEventListener("touchmove", onTouchMove, true);
        window.removeEventListener("touchend", finish, true);
        window.removeEventListener("touchcancel", finish, true);
        window.removeEventListener("blur", finish);
        if (cleanupDragRef.current === cleanup) {
          cleanupDragRef.current = null;
        }
      };

      cleanupDragRef.current = cleanup;
      if (isTouch) {
        window.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
        window.addEventListener("touchend", finish, true);
        window.addEventListener("touchcancel", finish, true);
      } else {
        window.addEventListener("mousemove", onMouseMove, true);
        window.addEventListener("mouseup", finish, true);
      }
      window.addEventListener("blur", finish);
    },
    [isHorizontal, storageKey],
  );

  const handleReset = useCallback(() => {
    const specs = constraintsRef.current;
    const defaults = normalizeSplitSizes(
      specs.map((s) => s.defaultSize),
      specs,
    );
    commitSizes(signatureRef.current, defaults, specs);
  }, [commitSizes]);

  const handleSeparatorKeyDown = useCallback(
    (separatorIndex: number, event: React.KeyboardEvent<HTMLDivElement>) => {
      let delta = 0;
      if (isHorizontal && event.key === "ArrowLeft") delta = -2;
      else if (isHorizontal && event.key === "ArrowRight") delta = 2;
      else if (!isHorizontal && event.key === "ArrowUp") delta = -2;
      else if (!isHorizontal && event.key === "ArrowDown") delta = 2;
      else if (event.key === "Home") delta = -100;
      else if (event.key === "End") delta = 100;
      else return;

      event.preventDefault();
      const specs = constraintsRef.current;
      const next = resizeAdjacentPanels(activeSizesRef.current, separatorIndex, delta, specs);
      commitSizes(signatureRef.current, next, specs);
    },
    [isHorizontal, commitSizes],
  );

  return (
    <div
      ref={containerRef}
      data-group="true"
      className={`h-full w-full flex overflow-hidden ${isHorizontal ? "flex-row" : "flex-col"} ${className}`}
    >
      {panes.map((pane, index) => {
        const size = activeSizes[index] ?? pane.defaultSize;
        const leftIdx = index - 1;
        const leftSize = leftIdx >= 0 ? activeSizes[leftIdx] ?? panes[leftIdx]!.defaultSize : 0;
        const leftSpec = leftIdx >= 0 ? constraints[leftIdx] : undefined;
        const isDraggingThis = draggingIndex === leftIdx;

        return (
          <React.Fragment key={pane.id}>
            {index > 0 && (
              <div
                role="separator"
                tabIndex={0}
                aria-orientation={isHorizontal ? "vertical" : "horizontal"}
                aria-controls={leftSpec?.id}
                aria-valuemin={leftSpec?.minSize ?? DEFAULT_MIN}
                aria-valuemax={leftSpec?.maxSize ?? DEFAULT_MAX}
                aria-valuenow={Math.round(leftSize * 10) / 10}
                data-separator={isDraggingThis ? "active" : "inactive"}
                title="拖拽调整大小（双击重置默认比例）"
                className={isHorizontal ? "splitter-v" : "splitter-h"}
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  e.stopPropagation();
                  startDrag(leftIdx, isHorizontal ? e.clientX : e.clientY, false);
                }}
                onTouchStart={(e) => {
                  const touch = e.touches[0];
                  if (!touch) return;
                  e.preventDefault();
                  e.stopPropagation();
                  startDrag(leftIdx, isHorizontal ? touch.clientX : touch.clientY, true);
                }}
                onDoubleClick={(e) => {
                  e.preventDefault();
                  handleReset();
                }}
                onKeyDown={(e) => handleSeparatorKeyDown(leftIdx, e)}
              />
            )}
            <div
              id={pane.id}
              data-panel="true"
              style={{
                flexGrow: size,
                flexShrink: 1,
                flexBasis: 0,
                minWidth: isHorizontal ? 0 : undefined,
                minHeight: isHorizontal ? undefined : 0,
                height: isHorizontal ? "100%" : undefined,
                width: isHorizontal ? undefined : "100%",
                overflow: "hidden",
              }}
            >
              {pane.content}
            </div>
          </React.Fragment>
        );
      })}

      {draggingIndex !== null && (
        <div
          aria-hidden="true"
          className={`fixed inset-0 z-[9999] select-none ${isHorizontal ? "cursor-col-resize" : "cursor-row-resize"}`}
        />
      )}
    </div>
  );
};
