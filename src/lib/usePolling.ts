import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

/**
 * Опрашивает API с фиксированным интервалом, пока вкладка видима.
 * Следующий запрос планируется только после завершения предыдущего, поэтому медленный
 * ответ не подавляется новым опросом; устаревшие ответы после смены зависимостей
 * игнорируются и в успешной, и в ошибочной ветке.
 * Каждый запрос получает AbortSignal: при размонтировании, смене зависимостей или
 * ручном refresh предыдущий запрос отменяется, а таймер не остаётся висеть.
 * Возвращает последние данные (не сбрасывает их во время обновления и при ошибке),
 * функцию немедленного обновления, время последнего успешного ответа и локальный setter.
 */
export function usePolling<T>(loader: (signal: AbortSignal) => Promise<T>, intervalMs: number, deps: readonly unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastSuccessAt, setLastSuccessAt] = useState<number | null>(null);
  const [nonce, setNonce] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const seq = useRef(0);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let inflight: AbortController | null = null;

    const clearTimer = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };

    const schedule = (delay: number) => {
      if (cancelled) return;
      clearTimer();
      timer = window.setTimeout(() => {
        timer = undefined;
        void run();
      }, delay);
    };

    const run = async () => {
      if (cancelled) return;
      if (document.visibilityState !== "visible") {
        schedule(intervalMs);
        return;
      }
      const mySeq = ++seq.current;
      inflight?.abort();
      const controller = new AbortController();
      inflight = controller;
      try {
        const res = await loaderRef.current(controller.signal);
        if (cancelled || controller.signal.aborted || mySeq !== seq.current) return;
        setData(res);
        setError(null);
        setLastSuccessAt(Date.now());
      } catch (e) {
        if (cancelled || controller.signal.aborted || mySeq !== seq.current) return;
        setError(e instanceof Error ? e.message : "Ошибка сети");
      } finally {
        if (inflight === controller) inflight = null;
        if (!cancelled && mySeq === seq.current) schedule(intervalMs);
      }
    };

    void run();
    return () => {
      cancelled = true;
      clearTimer();
      inflight?.abort();
      inflight = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, intervalMs, nonce]);

  return {
    data,
    error,
    lastSuccessAt,
    loading: data === null && error === null,
    refresh,
    setData: setData as Dispatch<SetStateAction<T | null>>
  };
}
