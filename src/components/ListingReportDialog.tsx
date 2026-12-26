import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Flag, TriangleAlert, X } from "lucide-react";
import {
  LISTING_REPORT_LIMITS,
  LISTING_REPORT_REASONS,
  LISTING_REPORT_REASON_LABELS,
  type ListingReportDTO,
  type ListingReportReason
} from "../../shared/reports";
import { api } from "../lib/api";

export interface ListingReportTarget {
  id: string;
  title: string;
}

export interface ListingReportDialogProps {
  listing: ListingReportTarget;
  onClose: () => void;
  onSubmitted?: (report: ListingReportDTO, created: boolean) => void;
}

/**
 * Окно жалобы на объявление: причина, необязательный комментарий и отправка
 * в API. При повторном открытии подтягивает прежнюю жалобу пользователя.
 */
export function ListingReportDialog({ listing, onClose, onSubmitted }: ListingReportDialogProps) {
  const [checking, setChecking] = useState(true);
  const [existing, setExisting] = useState<ListingReportDTO | null>(null);
  const [reason, setReason] = useState<ListingReportReason | "">("");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<{ report: ListingReportDTO; created: boolean } | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setChecking(true);
    api
      .listingReport(listing.id, controller.signal)
      .then((res) => {
        if (cancelled) return;
        if (res.report) {
          setExisting(res.report);
          setReason(res.report.reason);
          setComment(res.report.comment ?? "");
        }
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return;
        setError(
          err instanceof Error && err.message
            ? `Не удалось проверить прежнюю жалобу (${err.message}). Новую отправить можно.`
            : "Не удалось проверить прежнюю жалобу. Новую отправить можно."
        );
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [listing.id]);

  const locked = busy || checking;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (locked) return;
    if (!reason) {
      setError("Выберите причину жалобы");
      return;
    }
    if (comment.length > LISTING_REPORT_LIMITS.commentMax) {
      setError(`Комментарий длиннее ${LISTING_REPORT_LIMITS.commentMax} символов`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.reportListing(listing.id, {
        reason,
        comment: comment.trim() ? comment : null
      });
      setExisting(result.report);
      setSubmitted({ report: result.report, created: result.created });
      onSubmitted?.(result.report, result.created);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось отправить жалобу");
    } finally {
      setBusy(false);
    }
  };

  const wasClosed = existing !== null && existing.status !== "open";

  return (
    <div
      className="report-modal"
      role="presentation"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) {
          event.stopPropagation();
          onClose();
        }
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="panel report-modal__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-dialog-title"
        aria-describedby="report-dialog-desc"
      >
        <header className="report-modal__head">
          <div>
            <span className="mono-label">ЖАЛОБА НА ОБЪЯВЛЕНИЕ · ID {listing.id}</span>
            <h2 id="report-dialog-title" className="report-modal__title">
              <Flag size={19} aria-hidden="true" /> Пожаловаться на объявление
            </h2>
            <p className="report-modal__listing">{listing.title}</p>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="report-modal__close"
            aria-label="Закрыть окно жалобы"
            onClick={onClose}
            disabled={busy}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        {submitted ? (
          <div className="report-modal__success" role="status">
            <span className="report-modal__success-icon" aria-hidden="true">
              <Check size={18} />
            </span>
            <div>
              <strong>{submitted.created ? "Жалоба отправлена" : "Жалоба обновлена"}</strong>
              <p>
                {submitted.created
                  ? "Владелец SWEEP (24) увидит её в админ-панели. Спасибо, что помогаете держать ленту чистой."
                  : "Жалоба снова открыта и появится у владельца в админ-панели в числе актуальных."}
              </p>
            </div>
            <div className="report-modal__actions">
              <button type="button" className="btn btn--ink" onClick={onClose}>
                ЗАКРЫТЬ
              </button>
            </div>
          </div>
        ) : (
          <form className="report-modal__form" onSubmit={(event) => void submit(event)}>
            <p id="report-dialog-desc" className="report-modal__hint">
              Сообщите, что не так с объявлением. Жалоба уйдёт владельцу в админ-панель; продавцу она не отправляется.
            </p>

            {wasClosed && (
              <p className="report-modal__existing">
                Прежняя жалоба уже обработана владельцем. Если проблема осталась, отправьте её снова — запись
                переоткроется.
              </p>
            )}
            {existing?.status === "open" && (
              <p className="report-modal__existing">
                Жалоба на этот лот уже есть. Можно изменить причину или комментарий и обновить её.
              </p>
            )}

            <fieldset className="report-reasons" disabled={locked}>
              <legend className="mono-label">ПРИЧИНА ЖАЛОБЫ</legend>
              {LISTING_REPORT_REASONS.map((value) => (
                <label
                  key={value}
                  className={`report-reason${reason === value ? " is-selected" : ""}`}
                >
                  <input
                    type="radio"
                    name="report-reason"
                    value={value}
                    checked={reason === value}
                    onChange={() => {
                      setReason(value);
                      if (error) setError(null);
                    }}
                  />
                  <span className="report-reason__label">{LISTING_REPORT_REASON_LABELS[value]}</span>
                </label>
              ))}
            </fieldset>

            <label className="report-modal__comment">
              <span className="mono-label">КОММЕНТАРИЙ · НЕОБЯЗАТЕЛЬНО</span>
              <textarea
                className="input input--area"
                rows={3}
                value={comment}
                maxLength={LISTING_REPORT_LIMITS.commentMax}
                disabled={locked}
                placeholder="Что именно смутило: завышенная цена, просьба предоплаты, дубль…"
                onChange={(event) => {
                  setComment(event.target.value);
                  if (error) setError(null);
                }}
              />
              <span className="report-modal__counter" aria-hidden="true">
                {comment.length}/{LISTING_REPORT_LIMITS.commentMax}
              </span>
            </label>

            {checking && (
              <p className="report-modal__checking" role="status">
                Проверяем, есть ли уже ваша жалоба…
              </p>
            )}

            {error && (
              <div className="notice notice--err" role="alert">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            <div className="report-modal__actions">
              <button type="button" className="btn btn--outline" onClick={onClose} disabled={busy}>
                ОТМЕНА
              </button>
              <button type="submit" className="btn btn--primary" disabled={locked || !reason}>
                <Flag size={14} aria-hidden="true" />{" "}
                {busy
                  ? "ОТПРАВЛЯЕМ…"
                  : existing?.status === "open"
                    ? "ОБНОВИТЬ ЖАЛОБУ"
                    : "ОТПРАВИТЬ ЖАЛОБУ"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
