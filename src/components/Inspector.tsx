import { useState } from "react";
import { ArrowLeft, Bell, Check, Clock, ExternalLink, Flag, MapPin, ShieldAlert, Star, TriangleAlert } from "lucide-react";
import type { ListingDetailDTO, ListingStatus } from "../../shared/types";
import { api } from "../lib/api";
import {
  cx,
  formatDateTime,
  formatDiscountToMarket,
  formatDurationMs,
  formatNumber,
  formatTenge,
  formatTimeSec,
  plural,
  timeAgo,
  toSec
} from "../lib/format";
import { CONFIDENCE_LABEL, SEVERITY_LABEL, STATUS_LABEL, categoryLabel, conditionLabel } from "../lib/labels";
import { openOlxListing } from "../lib/olx";
import { VerdictBadge } from "./ui";

const STATUSES: ListingStatus[] = ["new", "contacted", "bought", "declined"];

interface InspectorProps {
  detail: ListingDetailDTO;
  now: number;
  onBack?: () => void;
  onPatched: (updated: ListingDetailDTO) => void;
  onReport?: () => void;
  reported?: boolean;
}

export function Inspector({ detail, now, onBack, onPatched, onReport, reported = false }: InspectorProps) {
  const [patching, setPatching] = useState(false);
  const [patchError, setPatchError] = useState<string | null>(null);
  const l = detail;
  const v = l.valuation;

  const patch = async (p: { favorite?: boolean; status?: ListingStatus }) => {
    setPatching(true);
    setPatchError(null);
    try {
      const updated = await api.patchListing(l.id, p);
      onPatched(updated);
    } catch (e) {
      setPatchError(e instanceof Error ? e.message : "Не удалось сохранить");
    } finally {
      setPatching(false);
    }
  };

  const hasMarket = l.marketEstimate != null && l.marketEstimate > 0 && l.rangeLow != null && l.rangeHigh != null;
  const priceHistory = l.priceHistory ?? [];
  const priceChanged = priceHistory.some((p) => p.kind !== "initial");
  const historyLabel =
    priceHistory.length > 1
      ? `${priceHistory.length} ${plural(priceHistory.length, ["замер", "замера", "замеров"])}`
      : "без изменений";
  const lo = hasMarket ? Math.min(l.rangeLow as number, l.price) * 0.93 : 0;
  const hi = hasMarket ? Math.max(l.rangeHigh as number, l.price) * 1.07 : 1;
  const pos = (val: number) => Math.max(0, Math.min(100, ((val - lo) / (hi - lo)) * 100));
  const bandLeft = hasMarket ? pos(l.rangeLow as number) : 0;
  const bandWidth = hasMarket ? Math.max(2, pos(l.rangeHigh as number) - pos(l.rangeLow as number)) : 0;
  const pricePos = hasMarket ? pos(l.price) : 0;
  const marketPos = hasMarket ? pos(l.marketEstimate as number) : 0;
  const marketLabelPos = Math.max(14, Math.min(86, marketPos));
  const priceLabelPos = Math.max(14, Math.min(86, pricePos));

  const stripDiscount =
    l.discountPct == null
      ? "—"
      : Math.abs(l.discountPct) < 0.05
        ? "0.0%"
        : `${l.discountPct > 0 ? "-" : "+"}${Math.abs(l.discountPct).toFixed(1)}%`;

  return (
    <div className="insp">
      <div
        className={cx(
          "insp__topline",
          l.verdict === "deal" && "insp__topline--deal",
          l.verdict === "suspicious" && "insp__topline--suspicious"
        )}
        aria-hidden="true"
      />

      <div className="insp__head">
        {onBack && (
          <button type="button" className="btn btn--sm btn--outline insp__back" onClick={onBack}>
            <ArrowLeft size={13} aria-hidden="true" /> К ЛЕНТЕ
          </button>
        )}
        <div className="insp__plate">
          <span className="mono-label">СИГНАЛ {l.id}</span>
          <span className="mono-label">{l.source === "olx" ? "ИСТОЧНИК OLX.KZ" : "ИСТОЧНИК DEMO-ПОТОК"}</span>
        </div>
        <h2 className="insp__title">{l.title}</h2>
        <div className="insp__chips">
          <span className="chip">
            <MapPin size={11} aria-hidden="true" /> {l.city}
            {l.district ? ` · ${l.district}` : ""}
          </span>
          {l.modelName && (
            <span className="chip">
              {l.modelName}
              {l.storageGb ? ` · ${l.storageGb} ГБ` : ""}
            </span>
          )}
          {l.category && l.category !== "phones" && (
            <span className="chip chip--cat">{categoryLabel(l.category)}</span>
          )}
          <span className="chip">{conditionLabel(l.condition)}</span>
          {v?.signals.batteryPct != null && <span className="chip">АКБ {v.signals.batteryPct}%</span>}
          <span className="chip chip--time">
            <Clock size={11} aria-hidden="true" /> {timeAgo(l.caughtAt, now)}
          </span>
        </div>
      </div>

      <div className="insp__pricebox">
        <div>
          <div className="mono-label">ЦЕНА ПРОДАВЦА</div>
          <div className="insp__price">{formatTenge(l.price)}</div>
        </div>
        <div className="insp__verdict">
          <VerdictBadge verdict={l.verdict} discountPct={l.discountPct} />
          {l.discountPct != null ? (
            <span className="insp__delta">
              {formatDiscountToMarket(l.discountPct)}
              {l.discountAbs != null && l.discountAbs > 0 ? ` · выгода ${formatTenge(l.discountAbs)}` : ""}
            </span>
          ) : l.verdict === "unknown" ? (
            <span className="insp__delta">Без рыночной оценки</span>
          ) : null}
        </div>
      </div>

      {l.source === "olx" && (
        <div className="insp__open">
          <button
            type="button"
            className="btn btn--primary insp__olx"
            onClick={() => {
              openOlxListing(l.url);
            }}
          >
            <ExternalLink size={14} aria-hidden="true" /> Открыть на OLX
          </button>
          <span className="mono-note">Откроется в браузере · 2× клик по строке ленты или Ctrl+Enter</span>
        </div>
      )}

      {hasMarket ? (
        <div className="range">
          <div className="range__track">
            <span className="range__band" style={{ left: `${bandLeft}%`, width: `${bandWidth}%` }} />
            <span className="range__market" style={{ left: `${marketPos}%` }} />
            <span className="range__market-label mono" style={{ left: `${marketLabelPos}%` }}>
              рынок ~{formatNumber(l.marketEstimate)} ₸
            </span>
            <span
              className={cx("range__price", l.verdict === "deal" && "range__price--deal")}
              style={{ left: `${pricePos}%` }}
            />
            <span
              className={cx("range__price-label mono", l.verdict === "deal" && "range__price-label--deal")}
              style={{ left: `${priceLabelPos}%` }}
            >
              лот {formatNumber(l.price)} ₸
            </span>
          </div>
          <div className="range__scale mono">
            <span>{formatNumber(Math.round(lo / 1000) * 1000)} ₸</span>
            <span>рыночный диапазон</span>
            <span>{formatNumber(Math.round(hi / 1000) * 1000)} ₸</span>
          </div>
        </div>
      ) : (
        <div className="range range--empty mono">
          {l.modelName
            ? `Оценка рынка недоступна: нет подходящих объявлений OLX для ${l.modelName}.`
            : "Оценка рынка недоступна: не удалось распознать модель по объявлению."}
        </div>
      )}

      <div className="insp__strip screen">
        <div className="strip__cell">
          <span className="screen__digits strip__digits">{l.score ?? "—"}</span>
          <span className="screen__caption">СКОР 0–100</span>
        </div>
        <div className="strip__cell">
          <span className={cx("screen__digits strip__digits", l.verdict === "deal" && "strip__digits--red")}>
            {stripDiscount}
          </span>
          <span className="screen__caption">К РЫНКУ</span>
        </div>
        <div className="strip__cell">
          <span className={cx("screen__digits strip__digits", l.verdict === "deal" && "strip__digits--red")}>
            {l.discoveryLatencyMs != null ? (
              <>
                {toSec(l.discoveryLatencyMs)}
                <small>с</small>
              </>
            ) : (
              "—"
            )}
          </span>
          <span className="screen__caption" title="Сколько прошло от обновления объявления на OLX до обнаружения пультом">
            ПОСЛЕ ОБНОВЛЕНИЯ
          </span>
        </div>
      </div>

      <div className="insp__block">
        <div className="insp__block-head">
          <span className="mono-label">ИСТОРИЯ ЦЕНЫ</span>
          <span className="mono-label">{historyLabel}</span>
        </div>
        {priceChanged ? (
          <ul className="price-history">
            {priceHistory.map((p) => {
              const delta = p.oldPrice != null ? p.price - p.oldPrice : null;
              const pct = p.oldPrice != null && p.oldPrice > 0 && delta != null ? (delta / p.oldPrice) * 100 : null;
              return (
                <li
                  key={p.id}
                  className={cx(
                    "price-history__row",
                    p.kind === "drop" && "price-history__row--drop",
                    p.kind === "rise" && "price-history__row--rise"
                  )}
                >
                  <span className="price-history__price">{formatTenge(p.price)}</span>
                  <span className="price-history__delta">
                    {delta != null
                      ? `${delta < 0 ? "−" : "+"}${formatTenge(Math.abs(delta))}${
                          pct != null
                            ? ` (${pct < 0 ? "−" : "+"}${Math.abs(pct).toFixed(1)}%)`
                            : ""
                        }`
                      : "первый замер"}
                  </span>
                  <span className="price-history__time" title={formatDateTime(p.observedAt)}>
                    {timeAgo(p.observedAt, now)}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="price-history__empty">
            Цена не менялась с момента обнаружения: {formatTenge(l.price)}.
          </p>
        )}
      </div>

      <div className="insp__block">
        <div className="insp__block-head">
          <span className="mono-label">РИСК-ФЛАГИ</span>
          <span className="mono-label">{l.risk.length > 0 ? `${l.risk.length} СРАБОТАЛО` : "ЧИСТО"}</span>
        </div>
        {l.risk.length > 0 ? (
          <ul className="risklist">
            {l.risk.map((r) => (
              <li key={r.code} className={cx("risk", `risk--${r.severity}`)}>
                {r.severity === "high" ? (
                  <TriangleAlert size={14} aria-hidden="true" />
                ) : (
                  <ShieldAlert size={14} aria-hidden="true" />
                )}
                <span className="risk__label">{r.label}</span>
                <span className="risk__sev">{SEVERITY_LABEL[r.severity] ?? r.severity}</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="risklist__empty">
            <Check size={14} aria-hidden="true" />
            <span>Явных признаков приманки нет: цена, фото и текст без стоп-сигналов.</span>
          </div>
        )}
      </div>

      <div className="insp__block">
        <div className="insp__block-head">
          <span className="mono-label">ПОЧЕМУ ТАКАЯ ОЦЕНКА</span>
          <span className="mono-label">
            {v?.method === "comparables"
              ? "СРЕДНЯЯ OLX"
              : v?.method === "prior"
                ? "ПРИОР"
                : "БЕЗ ОЦЕНКИ"}
          </span>
        </div>
        <ul className="reasons">
          {(v?.reasons ?? []).map((r, i) => (
            <li key={i} className={cx("reason", `reason--${r.tone}`)}>
              <span className="reason__label">{r.label}</span>
              <span className="reason__value">{r.value}</span>
            </li>
          ))}
        </ul>
        {v && (
          <details className="tech">
            <summary>ТЕХНИЧЕСКИЕ ДАННЫЕ ОЦЕНКИ</summary>
            <dl className="tech__grid">
              <div>
                <dt>Приор: Алматы, хорошее</dt>
                <dd>{v.method === "none" ? "—" : formatTenge(v.priorGoodRaw)}</dd>
              </div>
              <div>
                <dt>Приор: город и состояние лота</dt>
                <dd>{v.method === "none" ? "—" : formatTenge(v.priorTarget)}</dd>
              </div>
              <div>
                <dt>Компаров в выборке</dt>
                <dd>{v.method === "none" ? "—" : v.comps}</dd>
              </div>
              <div>
                <dt>Разброс цен (IQR)</dt>
                <dd>{v.method !== "none" && v.comps >= 3 ? `${Math.round(v.dispersion * 100)}%` : "—"}</dd>
              </div>
              <div>
                <dt>Уверенность</dt>
                <dd>{v.method !== "none" && l.confidence ? CONFIDENCE_LABEL[l.confidence] : "—"}</dd>
              </div>
              <div>
                <dt>Поправки на состояние</dt>
                <dd>
                  {v.signals.batteryPct != null ? `АКБ ${v.signals.batteryPct}%` : "без поправок"}
                  {v.signals.completeSet ? " · комплект" : ""}
                </dd>
              </div>
            </dl>
            {v.method === "none" && (
              <p className="tech__note">
                {l.category !== "phones"
                  ? "Товар не из каталога телефонов: пульт не сравнивает его с рынком, поэтому оценка, диапазон и уверенность не рассчитываются. Лот показан по вашему поиску — проверьте его вручную."
                  : "Модель не распознана, поэтому рыночная оценка, диапазон и уверенность не рассчитываются. Проверьте лот вручную."}
              </p>
            )}
            {v.method === "prior" && (
              <p className="tech__note">
                OLX-компаров по этому лоту пока нет, поэтому оценка опирается на приор модели. По мере накопления
                похожих объявлений метод переключится на среднюю цену OLX (80% от неё).
              </p>
            )}
          </details>
        )}
      </div>

      <div className="insp__block">
        <div className="insp__block-head">
          <span className="mono-label">ОПИСАНИЕ ПРОДАВЦА</span>
          <span className="mono-label">{l.source === "demo" ? "ДЕМО-ДАННЫЕ" : "OLX.KZ"}</span>
        </div>
        <p className="insp__desc">{l.description}</p>
        <dl className="specs">
          <div>
            <dt>Продавец</dt>
            <dd>
              {l.sellerName}{" "}
              {l.sellerRating != null ? (
                <span className="mono">★ {l.sellerRating.toFixed(1)}</span>
              ) : (
                <span className="mono">{l.source === "olx" ? "рейтинг не передаётся OLX" : "без рейтинга"}</span>
              )}
              {l.sellerNew ? (
                <span className="tag tag--red">НОВЫЙ</span>
              ) : l.sellerListings > 0 ? (
                <span className="mono"> · {l.sellerListings} объявл.</span>
              ) : null}
            </dd>
          </div>
          <div>
            <dt>Категория</dt>
            <dd>{categoryLabel(l.category)}</dd>
          </div>
          <div>
            <dt>Модель</dt>
            <dd>
              {l.modelName ?? (l.category !== "phones" ? "не применимо — не телефон" : "не распознана")}
              {l.storageGb ? ` · ${l.storageGb} ГБ` : ""}
              {l.ramGb ? ` · ${l.ramGb}/${l.storageGb} ГБ` : ""}
              {l.color ? ` · ${l.color}` : ""}
            </dd>
          </div>
          <div>
            <dt>Состояние</dt>
            <dd>{conditionLabel(l.condition)}</dd>
          </div>
          <div>
            <dt>Локация</dt>
            <dd>
              {l.city}
              {l.district ? `, ${l.district}` : ""}
            </dd>
          </div>
          <div>
            <dt>Опубликовано</dt>
            <dd>
              {formatDateTime(l.postedAt)} <span className="mono">({timeAgo(l.postedAt, now)})</span>
            </dd>
          </div>
          <div>
            <dt>Обнаружено</dt>
            <dd>
              {formatTimeSec(l.caughtAt)}{" "}
              <span className="mono">· объявлению было {formatDurationMs(l.latencyMs)}</span>
            </dd>
          </div>
          <div>
            <dt>После обновления OLX</dt>
            <dd>
              {l.discoveryLatencyMs != null ? (
                <span className="mono">{formatDurationMs(l.discoveryLatencyMs)}</span>
              ) : (
                <span className="mono">— нет замера</span>
              )}
            </dd>
          </div>
          <div>
            <dt>Ссылка</dt>
            <dd className="specs__url">
              <span>{l.url}</span>
              {l.source === "olx" && (
                <a href={l.url} target="_blank" rel="noreferrer noopener" aria-label="Открыть объявление на OLX"
                  onClick={event => { event.preventDefault(); openOlxListing(l.url); }}>
                  <ExternalLink size={13} aria-hidden="true" />
                </a>
              )}
            </dd>
          </div>
        </dl>
      </div>

      {l.matchedWatchlists.length > 0 && (
        <div className="insp__matched">
          <span className="mono-label">СОВПАЛО С ПОИСКАМИ:</span>
          <div className="insp__matched-list">
            {l.matchedWatchlists.map((w) => (
              <span
                key={w.id}
                className="match-chip"
                title={w.name !== w.query ? `Ключевые слова: ${w.query}` : undefined}
              >
                <Bell size={11} aria-hidden="true" /> {w.name}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="insp__actions">
        <button
          type="button"
          className={cx("btn btn--sm", l.favorite ? "btn--ink" : "btn--outline")}
          disabled={patching}
          aria-pressed={l.favorite}
          onClick={() => void patch({ favorite: !l.favorite })}
        >
          <Star size={13} fill={l.favorite ? "currentColor" : "none"} aria-hidden="true" />
          {l.favorite ? "В ИЗБРАННОМ" : "В ИЗБРАННОЕ"}
        </button>
        <div className="status-seg" role="group" aria-label="Статус в CRM">
          {STATUSES.map((s) => (
            <button
              key={s}
              type="button"
              className={cx("status-seg__btn", l.status === s && "is-active")}
              aria-pressed={l.status === s}
              disabled={patching}
              onClick={() => void patch({ status: s })}
            >
              {STATUS_LABEL[s]}
            </button>
          ))}
        </div>
        {onReport && (
          <button
            type="button"
            className={cx("btn btn--sm", reported ? "btn--ink" : "btn--outline")}
            onClick={onReport}
            aria-label={reported ? "Жалоба на объявление отправлена — изменить" : "Пожаловаться на объявление"}
          >
            <Flag size={13} aria-hidden="true" />
            {reported ? "ЖАЛОБА ОТПРАВЛЕНА" : "ПОЖАЛОВАТЬСЯ"}
          </button>
        )}
      </div>
      {patchError && <div className="notice notice--err">{patchError}</div>}
    </div>
  );
}
