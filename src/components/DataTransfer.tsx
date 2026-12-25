import { useRef, useSyncExternalStore } from "react";
import { Check, Download, TriangleAlert, Upload } from "lucide-react";
import { createDataTransferController, type DataTransferController, type DataTransferState } from "../lib/dataTransfer";
import { isTelegramMiniApp } from "../lib/telegram";

export type TransferContext = "mini" | "local" | "remote";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function transferContext(): TransferContext {
  if (isTelegramMiniApp()) return "mini";
  if (typeof window !== "undefined" && LOCAL_HOSTNAMES.has(window.location.hostname)) return "local";
  return "remote";
}

export interface DataTransferViewProps {
  context: TransferContext;
  state: DataTransferState;
  dirty?: boolean;
  onDownload: () => void;
  onPick: (file: File | undefined) => void;
  onApply: () => void;
  onCancel: () => void;
}

/** Представление блока «Перенос данных» без побочных эффектов — удобно для SSR и тестов. */
export function DataTransferView({
  context,
  state,
  dirty = false,
  onDownload,
  onPick,
  onApply,
  onCancel
}: DataTransferViewProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  if (context === "remote") {
    return <p className="setfield__hint">Перенос данных доступен в локальном пульте на ПК или через Telegram.</p>;
  }
  const allowExport = context === "local";
  const { preview, busy, note } = state;
  return (
    <div className="data-transfer" aria-label="Перенос данных">
      <p className="setfield__hint">
        {context === "mini"
          ? "Импорт поисков, правил уведомлений, избранного и статусов из файла sweep-transfer-v1.json до 1 МиБ. Изменения применятся к вашему профилю в Telegram."
          : "Скачайте файл настроек этого пульта или выберите sweep-transfer-v1.json до 1 МиБ. Локальная база ПК и Mini App общие: поиски, избранное, статусы и правила уведомлений совпадают. Файл нужен для резервной копии или переноса на другой пульт."}
      </p>
      <div className="setactions">
        {allowExport && (
          <button type="button" className="btn btn--outline btn--sm" disabled={busy !== null} onClick={onDownload}>
            <Download size={13} aria-hidden="true" />
            {busy === "download" ? "Скачиваю…" : "Скачать файл"}
          </button>
        )}
        <button
          type="button"
          className="btn btn--outline btn--sm"
          disabled={busy !== null}
          onClick={() => fileInput.current?.click()}
        >
          <Upload size={13} aria-hidden="true" />
          {busy === "preview" ? "Проверяю…" : "Выбрать файл"}
        </button>
        <input
          ref={fileInput}
          id="data-transfer-file"
          type="file"
          accept=".json,application/json"
          style={{ display: "none" }}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            onPick(file);
          }}
        />
      </div>
      <p className="setfield__hint">
        Нужен файл sweep-transfer-v1.json из того же режима (OLX или демо), формат JSON до 1 МиБ.
      </p>
      {preview && (
        <div className="data-transfer__preview">
          <p className="setfield__hint">
            Новых поисков: <b>{preview.report.watchlistsAdded}</b>, уже есть:{" "}
            <b>{preview.report.watchlistsSkipped}</b>. Отметки избранного и статусы: применится{" "}
            <b>{preview.report.listingStatesApplied}</b>, пропущено <b>{preview.report.listingStatesSkipped}</b>.
            Правила уведомлений будут заменены.
          </p>
          {dirty && (
            <p className="setfield__hint" role="status">
              Сначала сохраните или сбросьте изменения в настройках — импорт заменит правила уведомлений.
            </p>
          )}
          <div className="setactions">
            <button type="button" className="btn btn--primary btn--sm" disabled={dirty || busy !== null} onClick={onApply}>
              {busy === "apply" ? "Импортирую…" : "Подтвердить импорт"}
            </button>
            <button type="button" className="btn btn--outline btn--sm" disabled={busy !== null} onClick={onCancel}>
              Отмена
            </button>
          </div>
        </div>
      )}
      {note && (
        <div
          className={note.type === "ok" ? "notice notice--ok" : "notice notice--err"}
          role={note.type === "err" ? "alert" : "status"}
        >
          {note.type === "ok" ? (
            <Check size={15} aria-hidden="true" />
          ) : (
            <TriangleAlert size={15} aria-hidden="true" />
          )}
          <span>{note.text}</span>
        </div>
      )}
    </div>
  );
}

interface Props {
  dirty?: boolean;
  onImported: () => void;
}

/** Самостоятельный блок «Перенос данных»: экспорт и импорт JSON через файл, без зависимости от Telegram. */
export function DataTransfer({ dirty = false, onImported }: Props) {
  const context = transferContext();
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const importedRef = useRef(onImported);
  importedRef.current = onImported;
  const controllerRef = useRef<DataTransferController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createDataTransferController({
      isDirty: () => dirtyRef.current,
      onImported: () => importedRef.current()
    });
  }
  const controller = controllerRef.current;
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  return (
    <DataTransferView
      context={context}
      state={state}
      dirty={dirty}
      onDownload={() => void controller.download()}
      onPick={(file) => void controller.pick(file)}
      onApply={() => void controller.apply()}
      onCancel={() => controller.cancel()}
    />
  );
}
