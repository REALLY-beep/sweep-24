import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopUpdateState } from "../../shared/types";
import { getDesktopBridge } from "./desktop";

/**
 * Состояние настольного обновлятора: начальное состояние из главного процесса,
 * подписка на изменения и один фоновая проверка после запуска (без ручного refresh).
 * В веб-версии возвращает bridge = null и state = null.
 */
export function useDesktopUpdater() {
  const bridge = useMemo(() => getDesktopBridge(), []);
  const [state, setState] = useState<DesktopUpdateState | null>(null);
  const [ipcError, setIpcError] = useState<string | null>(null);
  const bgCheckedRef = useRef(false);
  const aliveRef = useRef(true);

  const applyState = useCallback((next: DesktopUpdateState | null | undefined) => {
    if (next && typeof next === "object" && typeof next.phase === "string") {
      setState(next);
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    if (!bridge) return;
    const off = bridge.updates.onChanged((next) => {
      if (aliveRef.current) applyState(next);
    });
    void (async () => {
      try {
        const initial = await bridge.updates.getState();
        if (!aliveRef.current) return;
        applyState(initial);
        setIpcError(null);
        // Мягкая фоновая проверка после запуска: только если обновлятор поддерживается
        // и ничего не скачано/не проверено. Пользователь может проверить вручную в любой момент.
        if (!bgCheckedRef.current && initial && initial.supported && initial.phase === "idle") {
          bgCheckedRef.current = true;
          try {
            const checked = await bridge.updates.check(false);
            if (aliveRef.current) applyState(checked);
          } catch (err) {
            if (aliveRef.current) setIpcError(err instanceof Error ? err.message : "Не удалось проверить обновления");
          }
        }
      } catch (err) {
        if (aliveRef.current) {
          setIpcError(err instanceof Error ? err.message : "Обновлятор недоступен");
        }
      }
    })();
    return () => {
      aliveRef.current = false;
      off();
    };
  }, [bridge, applyState]);

  const invoke = useCallback(
    async (fn: (b: NonNullable<typeof bridge>["updates"]) => Promise<DesktopUpdateState>) => {
      if (!bridge) return;
      try {
        const next = await fn(bridge.updates);
        if (aliveRef.current) {
          applyState(next);
          setIpcError(null);
        }
      } catch (err) {
        if (aliveRef.current) setIpcError(err instanceof Error ? err.message : "Не удалось выполнить действие");
      }
    },
    [bridge, applyState]
  );

  const actions = useMemo(
    () => ({
      check: () => void invoke((u) => u.check(true)),
      download: () => void invoke((u) => u.download()),
      cancel: () => void invoke((u) => u.cancel()),
      apply: () => void invoke((u) => u.apply())
    }),
    [invoke]
  );

  return { bridge, state, ipcError, actions };
}
