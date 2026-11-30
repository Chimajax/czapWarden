/** Resolves "done" after ms, or "aborted" as soon as the signal aborts. */
export function abortableDelay(ms: number, signal?: AbortSignal): Promise<"done" | "aborted"> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve("aborted");
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve("done"); }, ms);
    const onAbort = () => { clearTimeout(t); resolve("aborted"); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
