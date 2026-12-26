/**
 * Ревизия синхронизации профиля: монотонный счётчик изменений пользовательских
 * данных (поиски, настройки уведомлений, отметки объявлений). Вынесен в отдельный
 * модуль, чтобы сервисы подписки и поисков могли отмечать изменения без циклов
 * с `sync.ts`; `sync.ts` реэкспортирует эти функции для существующих вызовов.
 */
import { getMeta, setMeta, withTransaction, type Db } from "../db";
import { isDefaultUser, resolveUserId } from "./profiles";

export const SYNC_REVISION_META_KEY = "sync_server_revision";

function revisionKey(db: Db, userId?: string | number | null): string {
  const scope = resolveUserId(db, userId);
  return isDefaultUser(db, scope) ? SYNC_REVISION_META_KEY : `${SYNC_REVISION_META_KEY}:${scope}`;
}

export function getSyncRevision(db: Db, userId?: string | number | null): number {
  const raw = Number(getMeta(db, revisionKey(db, userId)));
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
}

export function bumpSyncRevision(db: Db, userId?: string | number | null): number {
  return withTransaction(db, () => {
    const next = getSyncRevision(db, userId) + 1;
    setMeta(db, revisionKey(db, userId), String(next));
    return next;
  });
}
