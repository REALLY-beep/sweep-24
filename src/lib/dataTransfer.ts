import { TELEGRAM_TRANSFER_MAX_BYTES, type TelegramTransferFile } from "../../shared/telegram";
import { api, type TransferReport } from "./api";

export const TRANSFER_DONE_TEXT = "Данные перенесены.";
export const TRANSFER_SIZE_ERROR = "Файл больше 1 МиБ.";
export const TRANSFER_JSON_ERROR = "Файл не является корректным JSON.";
export const TRANSFER_READ_ERROR = "Не удалось прочитать файл.";

export type TransferStage = "preview" | "apply" | "export";

const STAGE_PREFIX: Record<TransferStage, string> = {
  preview: "Не удалось проверить файл.",
  apply: "Не удалось перенести данные.",
  export: "Не удалось скачать файл."
};

const GENERIC_ERROR: Record<TransferStage, string> = {
  preview: "Не удалось проверить файл. Попробуйте ещё раз.",
  apply: "Не удалось перенести данные. Попробуйте ещё раз.",
  export: "Не удалось скачать файл. Попробуйте ещё раз."
};

function formatError(stage: TransferStage): string {
  if (stage === "preview") {
    return "Не удалось проверить файл. Нужен sweep-transfer-v1.json из того же режима (OLX или демо), до 1 МиБ.";
  }
  if (stage === "apply") {
    return "Не удалось перенести данные. Нужен sweep-transfer-v1.json из того же режима (OLX или демо).";
  }
  return "Не удалось скачать файл. Попробуйте ещё раз.";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}

function errorStatus(error: unknown): number | null {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && Number.isFinite(status)) return status;
  }
  const match = /^HTTP (\d{3})$/.exec(errorMessage(error));
  return match ? Number(match[1]) : null;
}

function isNetworkFailure(error: unknown, message: string): boolean {
  const name =
    error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name ?? "") : "";
  return (
    message.includes("Нет связи с API") ||
    message.includes("Нет связи с пультом") ||
    /Failed to fetch|Load failed|NetworkError|fetch failed|ECONNREFUSED|ETIMEDOUT|ERR_NETWORK/i.test(message) ||
    name === "AbortError" ||
    name === "TimeoutError" ||
    /aborted|timeout/i.test(message)
  );
}

class TransferFailure extends Error {
  readonly code: "json" | "read" | "size";

  constructor(code: "json" | "read" | "size") {
    super(code);
    this.code = code;
  }
}

/** Текст ошибки для интерфейса: только понятные сообщения, без содержимого файла и сырых ответов. */
export function transferErrorMessage(error: unknown, stage: TransferStage): string {
  if (error instanceof TransferFailure) {
    if (error.code === "json") return TRANSFER_JSON_ERROR;
    if (error.code === "read") return TRANSFER_READ_ERROR;
    return TRANSFER_SIZE_ERROR;
  }
  const message = errorMessage(error);
  const status = errorStatus(error);
  if (status === 413 || message.includes("Файл больше 1 МиБ") || /\bHTTP 413\b/.test(message)) {
    return TRANSFER_SIZE_ERROR;
  }
  if (
    status === 400 ||
    /Не удалось выполнить запрос Telegram|Некорректный файл переноса SWEEP|Повреждённый JSON|^HTTP 400$/i.test(message)
  ) {
    return formatError(stage);
  }
  if (status === 401) {
    return message && message.startsWith("Сеанс завершён")
      ? message
      : "Сеанс завершён. Вернитесь в бота и нажмите «App».";
  }
  if (isNetworkFailure(error, message)) {
    return `${STAGE_PREFIX[stage]} Нет связи с API или истекло время ожидания. Проверьте подключение и попробуйте ещё раз.`;
  }
  return GENERIC_ERROR[stage];
}

export interface TransferSource {
  size: number;
  text(): Promise<string>;
}

export interface TransferPreview {
  file: TelegramTransferFile;
  report: TransferReport;
}

export interface TransferNote {
  type: "ok" | "err";
  text: string;
}

export type TransferBusy = "download" | "preview" | "apply" | null;

export interface DataTransferState {
  preview: TransferPreview | null;
  busy: TransferBusy;
  note: TransferNote | null;
}

export interface DataTransferControllerOptions {
  isDirty?: () => boolean;
  onImported?: () => void;
}

export interface DataTransferController {
  getState(): DataTransferState;
  subscribe(listener: () => void): () => void;
  pick(source: TransferSource | null | undefined): Promise<void>;
  apply(): Promise<boolean>;
  cancel(): void;
  download(): Promise<void>;
}

export function createDataTransferController(options: DataTransferControllerOptions = {}): DataTransferController {
  let state: DataTransferState = { preview: null, busy: null, note: null };
  const listeners = new Set<() => void>();

  const getState = () => state;
  const update = (patch: Partial<DataTransferState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const pick = async (source: TransferSource | null | undefined): Promise<void> => {
    if (!source || state.busy) return;
    update({ preview: null, note: null });
    if (source.size > TELEGRAM_TRANSFER_MAX_BYTES) {
      update({ note: { type: "err", text: TRANSFER_SIZE_ERROR } });
      return;
    }
    update({ busy: "preview" });
    try {
      let text: string;
      try {
        text = await source.text();
      } catch {
        throw new TransferFailure("read");
      }
      let parsed: TelegramTransferFile;
      try {
        parsed = JSON.parse(text) as TelegramTransferFile;
      } catch {
        throw new TransferFailure("json");
      }
      const report = await api.telegramImportPreview(parsed);
      update({ preview: { file: parsed, report }, busy: null });
    } catch (error) {
      update({ busy: null, note: { type: "err", text: transferErrorMessage(error, "preview") } });
    }
  };

  const apply = async (): Promise<boolean> => {
    const current = state.preview;
    if (!current || state.busy || options.isDirty?.()) return false;
    update({ busy: "apply", note: null });
    try {
      await api.telegramImport(current.file);
    } catch (error) {
      update({ busy: null, note: { type: "err", text: transferErrorMessage(error, "apply") } });
      return false;
    }
    update({ busy: null, preview: null, note: { type: "ok", text: TRANSFER_DONE_TEXT } });
    options.onImported?.();
    return true;
  };

  const cancel = (): void => {
    if (state.busy) return;
    update({ preview: null, note: null });
  };

  const download = async (): Promise<void> => {
    if (state.busy) return;
    update({ busy: "download", note: null });
    try {
      await api.telegramExport();
    } catch (error) {
      update({ busy: null, note: { type: "err", text: transferErrorMessage(error, "export") } });
      return;
    }
    update({ busy: null });
  };

  return { getState, subscribe, pick, apply, cancel, download };
}
