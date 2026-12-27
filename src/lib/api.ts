import type {
  AlertDTO,
  AccessStateDTO,
  CoverageDTO,
  CreateWatchlistResponse,
  DiagnosticsDTO,
  FastModeDTO,
  ListingDetailDTO,
  ListingQuery,
  ListingsResponse,
  ParsedQuery,
  StatsDTO,
  TickResponse,
  WatchlistDTO,
  WebUpdateStatusDTO
} from "../../shared/types";
import type { NotificationSettingsPatch, NotificationStateDTO } from "../../shared/notifications";
import type { TelegramConnectionDTO, TelegramLinkDTO, TelegramTransferFile } from "../../shared/telegram";
import type {
  AdminMeDTO,
  AdminPaymentDTO,
  AdminPaymentListDTO,
  AdminSettingsDTO,
  AdminStatsDTO,
  AdminUserDTO,
  AdminUserListDTO,
  KaspiReceiptInput,
  KaspiSubmitResponseDTO,
  SubscriptionInfoDTO,
  TariffSettings,
  UsdtCheckResponseDTO,
  UsdtInvoiceCreateResponseDTO,
  UserPaymentsDTO
} from "../../shared/subscription";
import type {
  ListingReportDTO,
  ListingReportListDTO,
  ListingReportReason,
  ListingReportSubmitDTO,
  UserListingReportDTO
} from "../../shared/reports";
import type {
  SyncLinkPollDTO,
  SyncLinkStartDTO,
  SyncLocalStatusDTO,
  SyncPairResultDTO,
  SyncRunResponseDTO,
  SyncServerSettingsDTO
} from "../../shared/sync";
import { getTelegramInitData, getTelegramMiniSession, setTelegramMiniSession } from "./telegram";
import { telegramErrorMessage } from "./telegramFeedback";

export interface TransferReport {
  watchlistsAdded: number;
  watchlistsSkipped: number;
  listingStatesApplied: number;
  listingStatesSkipped: number;
}

export interface MetaDTO {
  mode: "demo" | "olx";
  cities: { name: string; slug: string; factor: number }[];
  models: { key: string; name: string; brand: string; releaseYear: number; storages: number[] }[];
  verdictLabels: Record<string, string>;
  confidenceLabels: Record<string, string>;
}

/** Ошибка HTTP-ответа API: сообщение безопасно показывать, статус нужен для точечной обработки. */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Верхняя граница ожидания ответа API: зависший fetch превращается в ошибку, а не блокирует опрос. */
const REQUEST_TIMEOUT_MS = 12_000;
const NETWORK_ERROR_TEXT = "Нет связи с API. Запустите npm run dev или npm start.";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  const initData = getTelegramInitData();
  const miniSession = getTelegramMiniSession();
  const networkError = initData ? telegramErrorMessage("mini") : NETWORK_ERROR_TEXT;
  if (miniSession) headers["X-Sweep-Session"] = miniSession;
  if (initData) headers["X-Telegram-Init-Data"] = initData;
  if (init?.body) headers["content-type"] = "application/json";

  // Внешний AbortSignal (от usePolling при размонтировании/смене зависимостей) и таймаут
  // сводятся к одному контроллеру, который передаётся в fetch.
  const controller = new AbortController();
  const external = init?.signal ?? null;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    let res: Response;
    try {
      res = await fetch(`/api${path}`, {
        ...init,
        redirect: "error",
        signal: controller.signal,
        headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) }
      });
    } catch (e) {
      if (external?.aborted) throw e;
      throw new Error(networkError);
    }
    const refreshedSession = res.headers.get("x-sweep-session");
    if (refreshedSession) setTelegramMiniSession(refreshedSession);
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data?.error) message = data.error;
      } catch (e) {
        // Внешняя отмена во время чтения тела ошибки не должна превращаться в HTTP-ошибку
        if (external?.aborted) throw e;
      }
      throw new ApiError(initData && res.status === 401 ? telegramErrorMessage("mini", 401) : message, res.status);
    }
    try {
      return (await res.json()) as T;
    } catch (e) {
      if (external?.aborted) throw e;
      throw new Error(networkError);
    }
  } finally {
    window.clearTimeout(timeout);
    external?.removeEventListener("abort", onExternalAbort);
  }
}

export interface ListingSearch extends ListingQuery {
  alerted?: boolean;
}

function buildListingQuery(p: ListingSearch): string {
  const qs = new URLSearchParams();
  if (p.q) qs.set("q", p.q);
  if (p.verdict && p.verdict !== "all") qs.set("verdict", p.verdict);
  if (p.city) qs.set("city", p.city);
  if (p.model) qs.set("model", p.model);
  if (p.minDiscount != null) qs.set("minDiscount", String(p.minDiscount));
  if (p.minPrice != null) qs.set("minPrice", String(p.minPrice));
  if (p.maxPrice != null) qs.set("maxPrice", String(p.maxPrice));
  if (p.sort) qs.set("sort", p.sort);
  if (p.favorite) qs.set("favorite", "1");
  if (p.watchlistId != null) qs.set("watchlistId", String(p.watchlistId));
  if (p.status) qs.set("status", p.status);
  if (p.alerted) qs.set("alerted", "1");
  if (p.limit != null) qs.set("limit", String(p.limit));
  if (p.offset != null) qs.set("offset", String(p.offset));
  return qs.toString();
}

export const api = {
  telegramStatus: (signal?: AbortSignal) => request<TelegramConnectionDTO>("/telegram/status", { signal }),
  telegramConfigure: (token: string) =>
    request<TelegramConnectionDTO>("/telegram/configure", { method: "POST", body: JSON.stringify({ token }) }),
  telegramLink: () => request<TelegramLinkDTO>("/telegram/link", { method: "POST" }),
  telegramDisconnect: () => request<TelegramConnectionDTO>("/telegram/disconnect", { method: "POST" }),
  telegramRemoveConfiguration: () => request<TelegramConnectionDTO>("/telegram/configuration", { method: "DELETE" }),
  telegramMiniApp: (url: string | null) =>
    request<TelegramConnectionDTO>("/telegram/mini-app", { method: "PATCH", body: JSON.stringify({ url }) }),
  telegramExport: async () => {
    const file = await request<TelegramTransferFile>("/telegram/export");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" }));
    link.download = "sweep-transfer-v1.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  },
  telegramImportPreview: (file: TelegramTransferFile) =>
    request<TransferReport>("/telegram/import/preview", { method: "POST", body: JSON.stringify(file) }),
  telegramImport: (file: TelegramTransferFile) =>
    request<TransferReport>("/telegram/import", { method: "POST", body: JSON.stringify(file) }),
  /** Локальный пульт: состояние привязки устройства и синхронизации. */
  syncStatus: (signal?: AbortSignal) => request<SyncLocalStatusDTO>("/sync/status", { signal }),
  saveSyncServer: (url: string) =>
    request<SyncServerSettingsDTO>("/sync/server", {
      method: "POST",
      body: JSON.stringify({ url })
    }),
  startSyncLink: (payload: { deviceName?: string; platform?: string }) =>
    request<SyncLinkStartDTO>("/sync/link/start", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  pairSync: (payload: { code: string; url?: string; deviceName?: string; platform?: string }) =>
    request<SyncPairResultDTO>("/sync/pair", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  pollSyncLink: () => request<SyncLinkPollDTO>("/sync/link/poll", { method: "POST" }),
  unlinkSync: () => request<SyncServerSettingsDTO>("/sync/link", { method: "DELETE" }),
  runSync: () => request<SyncRunResponseDTO>("/sync/run", { method: "POST" }),
  stats: (signal?: AbortSignal) => request<StatsDTO>("/stats", { signal }),
  meta: (signal?: AbortSignal) => request<MetaDTO>("/meta", { signal }),
  listings: (params: ListingSearch = {}, signal?: AbortSignal) => {
    const qs = buildListingQuery(params);
    return request<ListingsResponse>(`/listings${qs ? `?${qs}` : ""}`, { signal });
  },
  listing: (id: string, signal?: AbortSignal) =>
    request<ListingDetailDTO>(`/listings/${encodeURIComponent(id)}`, { signal }),
  patchListing: (id: string, patch: { favorite?: boolean; status?: ListingStatusPatch }) =>
    request<ListingDetailDTO>(`/listings/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  listingReport: (id: string, signal?: AbortSignal) =>
    request<UserListingReportDTO>(`/listings/${encodeURIComponent(id)}/report`, { signal }),
  reportListing: (id: string, input: { reason: ListingReportReason; comment?: string | null }) =>
    request<ListingReportSubmitDTO>(`/listings/${encodeURIComponent(id)}/report`, {
      method: "POST",
      body: JSON.stringify(input)
    }),
  parse: (query: string) =>
    request<{ parsed: ParsedQuery }>("/parse", {
      method: "POST",
      body: JSON.stringify({ query })
    }),
  watchlists: (signal?: AbortSignal) => request<{ items: WatchlistDTO[] }>("/watchlists", { signal }),
  createWatchlist: (
    query: string,
    rules?: { name?: string | null; notify?: boolean; minDiscountPct?: number | null }
  ) =>
    request<CreateWatchlistResponse>("/watchlists", {
      method: "POST",
      body: JSON.stringify({ query, ...(rules ?? {}) })
    }),
  toggleWatchlist: (id: number, active: boolean) =>
    request<{ ok: true }>(`/watchlists/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ active })
    }),
  patchWatchlist: (
    id: number,
    patch: { name?: string | null; active?: boolean; notify?: boolean; minDiscountPct?: number | null }
  ) =>
    request<{ ok: true }>(`/watchlists/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  deleteWatchlist: (id: number) =>
    request<{ ok: true }>(`/watchlists/${id}`, {
      method: "DELETE"
    }),
  fastMode: (signal?: AbortSignal) => request<FastModeDTO>("/fast-mode", { signal }),
  updateFastMode: (enabled: boolean) =>
    request<FastModeDTO>("/fast-mode", {
      method: "PATCH",
      body: JSON.stringify({ enabled })
    }),
  notifications: (signal?: AbortSignal) => request<NotificationStateDTO>("/notifications", { signal }),
  updateNotificationSettings: (patch: NotificationSettingsPatch) =>
    request<NotificationStateDTO>("/notifications/settings", {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  testNotification: () =>
    request<{ ok: true }>("/notifications/test", {
      method: "POST",
      body: JSON.stringify({})
    }),
  alerts: (limit = 24, signal?: AbortSignal) =>
    request<{ items: AlertDTO[] }>(`/alerts?limit=${limit}`, { signal }),
  coverage: (signal?: AbortSignal) => request<CoverageDTO>("/coverage", { signal }),
  /** Нейтральная информация о режиме доступа, канале сборки и возможностях. */
  access: (signal?: AbortSignal) => request<AccessStateDTO>("/access", { signal }),
  diagnostics: (signal?: AbortSignal) => request<DiagnosticsDTO>("/diagnostics", { signal }),
  /** Веб-версия: только информация о релизе GitHub и ссылка; установка выполняется вручную. */
  updates: (refresh = false, signal?: AbortSignal) =>
    request<WebUpdateStatusDTO>(`/updates${refresh ? "?refresh=1" : ""}`, { signal }),
  demoTick: (count = 1) =>
    request<TickResponse>("/demo/tick", {
      method: "POST",
      body: JSON.stringify({ count })
    }),

  /* ─────────── Подписка SWEEP (24) ─────────── */
  /** Состояние тарифа профиля, срок, лимиты, цены и признак владельца (`isAdmin`). */
  subscription: (signal?: AbortSignal) => request<SubscriptionInfoDTO>("/subscription", { signal }),
  subscriptionPayments: (signal?: AbortSignal) =>
    request<UserPaymentsDTO>("/subscription/payments", { signal }),
  submitKaspiReceipt: (input: KaspiReceiptInput) =>
    request<KaspiSubmitResponseDTO>("/subscription/kaspi", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  /** Создаёт или переиспользует pending-счёт USDT (TON); rotate заменяет прежний счёт. */
  createUsdtInvoice: (rotate = false) =>
    request<UsdtInvoiceCreateResponseDTO>("/subscription/usdt", {
      method: "POST",
      body: JSON.stringify(rotate ? { rotate: true } : {})
    }),
  /** Проверяет перевод USDT в сети TON; при совпадении активирует подписку. */
  checkUsdtPayment: (paymentId?: number) =>
    request<UsdtCheckResponseDTO>("/subscription/usdt/check", {
      method: "POST",
      body: JSON.stringify(paymentId ? { paymentId } : {})
    }),

  /* ─────────── Админ-панель (/admin), только владелец бота ─────────── */
  adminMe: (signal?: AbortSignal) => request<AdminMeDTO>("/admin/me", { signal }),
  adminStats: (signal?: AbortSignal) => request<AdminStatsDTO>("/admin/stats", { signal }),
  adminSettings: (signal?: AbortSignal) => request<AdminSettingsDTO>("/admin/settings", { signal }),
  updateAdminSettings: (patch: Partial<TariffSettings>) =>
    request<AdminSettingsDTO & { changed: (keyof TariffSettings)[] }>("/admin/settings", {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  adminUsers: (
    params: { query?: string; limit?: number; offset?: number } = {},
    signal?: AbortSignal
  ) => request<AdminUserListDTO>(`/admin/users${adminQuery(params)}`, { signal }),
  adminGrantSubscription: (userId: string, days: number, note?: string) =>
    request<{ user: AdminUserDTO; payment: AdminPaymentDTO }>(
      `/admin/users/${encodeURIComponent(userId)}/subscription`,
      {
        method: "POST",
        body: JSON.stringify({ days, ...(note ? { note } : {}) })
      }
    ),
  adminRevokeSubscription: (userId: string) =>
    request<{ user: AdminUserDTO }>(`/admin/users/${encodeURIComponent(userId)}/subscription`, {
      method: "DELETE"
    }),
  adminBanUser: (userId: string, reason: string) =>
    request<{ user: AdminUserDTO }>(`/admin/users/${encodeURIComponent(userId)}/ban`, {
      method: "POST",
      body: JSON.stringify({ reason })
    }),
  adminUnbanUser: (userId: string) =>
    request<{ user: AdminUserDTO }>(`/admin/users/${encodeURIComponent(userId)}/unban`, {
      method: "POST",
      body: JSON.stringify({})
    }),
  adminPayments: (
    params: {
      status?: string;
      provider?: string;
      query?: string;
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal
  ) => request<AdminPaymentListDTO>(`/admin/payments${adminQuery(params)}`, { signal }),
  adminApprovePayment: (id: number, note?: string) =>
    request<{ payment: AdminPaymentDTO }>(`/admin/payments/${id}/approve`, {
      method: "POST",
      body: JSON.stringify(note ? { note } : {})
    }),
  adminRejectPayment: (id: number, note?: string) =>
    request<{ payment: AdminPaymentDTO }>(`/admin/payments/${id}/reject`, {
      method: "POST",
      body: JSON.stringify(note ? { note } : {})
    }),
  adminReports: (
    params: {
      status?: string;
      query?: string;
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal
  ) => request<ListingReportListDTO>(`/admin/reports${adminQuery(params)}`, { signal }),
  adminResolveReport: (id: number) =>
    request<{ report: ListingReportDTO }>(`/admin/reports/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({})
    }),
  adminDismissReport: (id: number) =>
    request<{ report: ListingReportDTO }>(`/admin/reports/${id}/dismiss`, {
      method: "POST",
      body: JSON.stringify({})
    })
};

/** Строка query-параметров для админ-списков: пустые значения опускаются. */
function adminQuery(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue;
    const text = String(value);
    if (!text || text === "all") continue;
    qs.set(key, text);
  }
  const query = qs.toString();
  return query ? `?${query}` : "";
}

type ListingStatusPatch = "new" | "contacted" | "bought" | "declined";
