export interface DebouncedRangeSliderOptions {
  onPreviewLabel: (value: number) => void;
  onCommit: (value: number) => void;
  debounceMs?: number;
}

/**
 * Zero-lag range slider binder:
 * - On `input` (while dragging): coalesces via rAF and ONLY updates text labels.
 * - On `change` / `pointerup` / `touchend`: debounces `debounceMs` (default 120ms)
 *   and commits at most ONCE with the latest value.
 */
export function bindDebouncedRangeSlider(
  input: HTMLInputElement,
  opts: DebouncedRangeSliderOptions
): () => void {
  const debounceMs = opts.debounceMs ?? 120;
  let rafPending: number | null = null;
  let commitTimer: ReturnType<typeof setTimeout> | null = null;
  let lastCommittedVal: number | null = null;

  const schedulePreview = () => {
    if (rafPending !== null) return;
    const run = () => {
      rafPending = null;
      opts.onPreviewLabel(Number(input.value));
    };
    if (typeof requestAnimationFrame === "function") {
      rafPending = requestAnimationFrame(run);
    } else {
      rafPending = setTimeout(run, 0) as unknown as number;
    }
  };

  const cancelPreview = () => {
    if (rafPending === null) return;
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafPending);
    } else {
      clearTimeout(rafPending as unknown as ReturnType<typeof setTimeout>);
    }
    rafPending = null;
  };

  const scheduleCommit = () => {
    if (commitTimer !== null) clearTimeout(commitTimer);
    const val = Number(input.value);
    commitTimer = setTimeout(() => {
      commitTimer = null;
      cancelPreview();
      if (lastCommittedVal !== null && Math.abs(lastCommittedVal - val) < 1e-9) {
        return;
      }
      lastCommittedVal = val;
      opts.onPreviewLabel(val);
      opts.onCommit(val);
    }, debounceMs);
  };

  const onInput = () => {
    lastCommittedVal = null;
    schedulePreview();
  };

  const onRelease = () => {
    scheduleCommit();
  };

  input.addEventListener("input", onInput);
  input.addEventListener("change", onRelease);
  input.addEventListener("pointerup", onRelease);
  input.addEventListener("touchend", onRelease);

  return () => {
    cancelPreview();
    if (commitTimer !== null) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
    input.removeEventListener("input", onInput);
    input.removeEventListener("change", onRelease);
    input.removeEventListener("pointerup", onRelease);
    input.removeEventListener("touchend", onRelease);
  };
}
