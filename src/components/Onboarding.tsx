import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Check,
  CircleHelp,
  FileText,
  ListFilter,
  Map as MapIcon,
  Radar,
  Star,
  TriangleAlert,
  X
} from "lucide-react";
import { cx } from "../lib/format";
import { markOnboardingSeen } from "../lib/onboarding";
import { VersionBadge } from "./VersionBadge";
import { Led, RadarGlyph, Screw, VerdictBadge } from "./ui";

interface TourStep {
  label: string;
  title: string;
  lead: string;
  points: string[];
}

const STEPS: TourStep[] = [
  {
    label: "Знакомство",
    title: "Добро пожаловать в SWEEP (24)",
    lead: "Это пульт перехвата выгодных объявлений. Он следит за лентой OLX.kz, сам оценивает цену телефона по рынку и показывает лоты, которые заметно дешевле. Базовый пульт бесплатен: лента, оценка, поиски и сигналы в пульте открыты сразу, без регистрации.",
    points: [
      "Один обход — все лоты: пульт проверяет новые объявления каждые 25 секунд.",
      "Ничего не покупает и не пишет продавцам — только подсказывает, что стоит посмотреть.",
      "В настольном приложении фоновый режим включён по умолчанию: «×» и «—» прячут окно в трей, и пульт продолжает следить за лентой. Выключить фон и включить автозапуск можно в «Настройках»."
    ]
  },
  {
    label: "Лента",
    title: "Лента сигналов",
    lead: "Раздел «Сигнал» — главный экран пульта. Здесь собраны свежие объявления с оценкой выгоды.",
    points: [
      "Плашка вердикта подсказывает, что перед вами: «Выгодно» — цена ниже рынка, «Проверь» — есть риск (например, просят предоплату), «По рынку» и «Дорого» — без сюрпризов, «Без оценки» — товар не из каталога телефонов, лот показан по вашему поиску.",
      "Нажмите на объявление — откроется карточка: рыночная цена, скидка, риск-флаги и продавец.",
      "Фильтры сверху помогают искать по вердикту, городу и словам; «По моим поискам» оставляет совпадения с вашими поисками, а звезда добавляет лот в избранное.",
      "Двойной клик по строке, Ctrl+Enter или кнопка «Открыть на OLX» в карточке открывают объявление на OLX.kz в браузере."
    ]
  },
  {
    label: "Поиски",
    title: "Создайте свой поиск",
    lead: "Откройте «Мои поиски» и напишите обычными словами, что ищете: телефон, ноутбук, приставку или что угодно ещё. Никакого кода и синтаксиса.",
    points: [
      "Например: «ноутбук ASUS Vivobook 16 до 250к Алматы» или «айфон 13 pro до 250к не битый». Строка «Понял так:» покажет товар, модель, память, бюджет, город и условия ещё до сохранения.",
      "Нажмите «Создать поиск» — пульт сразу проверит OLX, покажет, сколько совпадений нашлось, и откроет их в ленте кнопкой «Показать совпадения».",
      "Дальше поиск следит сам: новые подходящие лоты получают колокольчик и попадают в журнал совпадений. На платной подписке поиск дополнительно присылает Telegram-уведомления, а свой порог скидки настраивается в карточке поиска. На бесплатном тарифе активен только один поиск — остальные можно поставить на паузу и включать по очереди.",
      "Стартовые поиски уже созданы: их можно ставить на паузу, удалять и дополнять своими."
    ]
  },
  {
    label: "Покрытие",
    title: "Статус и покрытие",
    lead: "Раздел «Покрытие» показывает, как идут обходы: сколько объявлений собрано, среднее время от обновления OLX до обнаружения, ошибки и блокировки.",
    points: [
      "Если OLX временно отвечает 403 или 429, пульт делает паузу и продолжает обход автоматически — подробности видны в журнале «Покрытия».",
      "В панели слева внизу всегда показано состояние: связь с API, режим (демо или лента OLX.kz), последний обход и Telegram.",
      "В разделе «Настройки» настраиваются Telegram-уведомления (сразу или дайджестом, тихие часы, общий порог скидки, тестовая отправка), а в настольном приложении — фоновый режим и автозапуск.",
      "Кнопка «Статус работы» в правом верхнем углу открывает самодиагностику и обновления, а её индикатор показывает, идёт ли эфир прямо сейчас. «Тишина» или «Сбой» — повод заглянуть в «Покрытие»."
    ]
  },
  {
    label: "Паспорт",
    title: "Всё под рукой",
    lead: "В разделе «Паспорт» — полное руководство: как считается рыночная цена, какие бывают риски, что понимают поиски и чего пульт не делает.",
    points: [
      "Тему оформления можно переключить в правом верхнем углу — выбор запоминается.",
      "Это обучение можно открыть заново в любой момент: кнопка «Обучение» в правом верхнем углу или ссылка в «Паспорте».",
      "Начните с простого: выберите любой лот в ленте, а потом создайте свой первый поиск."
    ]
  }
];

const STEP_ICONS = [Radar, Activity, ListFilter, MapIcon, FileText] as const;

function StepVisual({ step }: { step: number }) {
  if (step === 0) {
    return (
      <div className="onboarding__visual onboarding__visual--radar">
        <RadarGlyph size={148} />
        <span className="screen__caption">ОДИН ОБХОД — ВСЕ ЛОТЫ</span>
        <span className="onboarding__visual-led">
          <Led tone="red" pulse /> ЭФИР
        </span>
      </div>
    );
  }

  if (step === 1) {
    return (
      <div className="onboarding__visual onboarding__visual--feed">
        <span className="screen__caption">ЛЕНТА · НАЙДЕНО 42</span>
        <div className="onboarding__feed">
          <div className="onboarding__feed-row onboarding__feed-row--deal">
            <span className="onboarding__feed-main">
              <b>iPhone 13 Pro 256 ГБ</b>
              <small>Алматы · 215 000 ₸</small>
            </span>
            <VerdictBadge verdict="deal" discountPct={18} size="sm" />
          </div>
          <div className="onboarding__feed-row onboarding__feed-row--suspicious">
            <span className="onboarding__feed-main">
              <b>iPhone 14 Pro 256 ГБ</b>
              <small>Алматы · 190 000 ₸</small>
            </span>
            <VerdictBadge verdict="suspicious" size="sm" />
          </div>
          <div className="onboarding__feed-row onboarding__feed-row--fair">
            <span className="onboarding__feed-main">
              <b>Pixel 8 128 ГБ</b>
              <small>Астана · 165 000 ₸</small>
            </span>
            <VerdictBadge verdict="fair" size="sm" />
          </div>
        </div>
        <span className="onboarding__visual-hint">
          <Star size={11} aria-hidden="true" /> звезда — в избранное
        </span>
      </div>
    );
  }

  if (step === 2) {
    return (
      <div className="onboarding__visual onboarding__visual--query">
        <span className="screen__caption">ЗАПРОС ОБЫЧНЫМИ СЛОВАМИ</span>
        <p className="onboarding__query">«айфон 13 pro до 250к Алматы не битый»</p>
        <span className="onboarding__parse-arrow" aria-hidden="true">
          ↓
        </span>
        <div className="onboarding__tokens">
          <span>
            <small>МОДЕЛЬ</small>iPhone 13 Pro
          </span>
          <span className="is-accent">
            <small>БЮДЖЕТ</small>до 250 000 ₸
          </span>
          <span>
            <small>ГОРОД</small>Алматы
          </span>
          <span>
            <small>УСЛОВИЕ</small>не битый
          </span>
        </div>
      </div>
    );
  }

  if (step === 3) {
    return (
      <div className="onboarding__visual onboarding__visual--status">
        <span className="screen__caption">СОСТОЯНИЕ СИСТЕМЫ</span>
        <div className="onboarding__stat-rows">
          <div>
            <span>СВЯЗЬ С API</span>
            <b>
              <i className="onboarding__dot" aria-hidden="true" /> ОНЛАЙН
            </b>
          </div>
          <div>
            <span>ОБХОД</span>
            <b>
              <i className="onboarding__dot" aria-hidden="true" /> ОК
            </b>
          </div>
          <div>
            <span>ОБЪЯВЛЕНИЙ 24Ч</span>
            <b>1 284</b>
          </div>
          <div>
            <span>ГОРОДОВ</span>
            <b>20</b>
          </div>
        </div>
        <span className="onboarding__visual-hint">
          <TriangleAlert size={11} aria-hidden="true" /> 403/429 → пауза и повтор
        </span>
      </div>
    );
  }

  return (
    <div className="onboarding__visual onboarding__visual--manual">
      <span className="screen__caption">ПАСПОРТ ИЗДЕЛИЯ · 05</span>
      <div className="onboarding__checks">
        <span>
          <Check size={12} aria-hidden="true" /> Как считается рыночная цена
        </span>
        <span>
          <Check size={12} aria-hidden="true" /> Риски и вердикты
        </span>
        <span>
          <Check size={12} aria-hidden="true" /> Поисковые запросы
        </span>
        <span>
          <Check size={12} aria-hidden="true" /> Ограничения пульта
        </span>
      </div>
      <span className="onboarding__visual-hint">
        <CircleHelp size={12} aria-hidden="true" /> кнопка «Обучение» откроет тур снова
      </span>
    </div>
  );
}

export function Onboarding({
  open,
  ingestMode,
  onClose
}: {
  open: boolean;
  ingestMode?: "demo" | "olx";
  onClose: () => void;
}) {
  const [step, setStep] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const total = STEPS.length;
  const current = STEPS[step];
  const Icon = STEP_ICONS[step];
  const isLast = step === total - 1;

  const finish = () => {
    markOnboardingSeen();
    onClose();
  };

  // Каждый показ начинается с первого шага; при закрытии возвращаем фокус и прокрутку
  useEffect(() => {
    if (!open) return;
    setStep(0);
    const previous = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusTimer = window.setTimeout(() => panelRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = prevOverflow;
      previous?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  const next = () => {
    if (isLast) finish();
    else setStep((s) => Math.min(total - 1, s + 1));
  };
  const back = () => setStep((s) => Math.max(0, s - 1));

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      finish();
      return;
    }
    if (e.key === "ArrowRight") {
      e.preventDefault();
      next();
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      back();
      return;
    }
    if (e.key === "Tab") {
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  return (
    <div
      className="onboarding"
      role="presentation"
      onKeyDown={onKeyDown}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) finish();
      }}
    >
      <div
        ref={panelRef}
        className="panel onboarding__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-title"
        tabIndex={-1}
      >
        <Screw className="panel__screw panel__screw--tl" />
        <Screw className="panel__screw panel__screw--tr" />
        <Screw className="panel__screw panel__screw--bl" />
        <Screw className="panel__screw panel__screw--br" />

        <header className="onboarding__head">
          <div className="onboarding__heading">
            <span className="kicker-row">
              <span className="mono-label onboarding__kicker">
                ПЕРВЫЙ ЗАПУСК · ШАГ {String(step + 1).padStart(2, "0")} / {String(total).padStart(2, "0")}
              </span>
              <VersionBadge size="sm" />
            </span>
            <h2 id="onboarding-title" className="onboarding__title">
              <Icon size={22} aria-hidden="true" />
              {current.title}
            </h2>
          </div>
          <button
            type="button"
            className="onboarding__close"
            onClick={finish}
            aria-label="Закрыть обучение"
            title="Закрыть обучение"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="onboarding__body">
          <StepVisual step={step} />

          <div className="onboarding__content">
            <p className="onboarding__lead">{current.lead}</p>

            {step === 0 && ingestMode === "demo" && (
              <p className="onboarding__mode onboarding__mode--demo">
                <Led tone="red" /> Сейчас включён демо-режим: объявления синтетические, их можно спокойно изучать. В
                настольном приложении по умолчанию работает боевая лента OLX.kz.
              </p>
            )}
            {step === 0 && ingestMode === "olx" && (
              <p className="onboarding__mode">
                <Led tone="ink" /> Сейчас работает боевой режим: в ленту попадают реальные объявления OLX.kz.
              </p>
            )}

            <ul className="onboarding__points">
              {current.points.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
            {step === 0 && (
              <p className="onboarding__mode onboarding__mode--version">
                <VersionBadge size="sm" />
                <span>
                  Релиз 1.0: бесплатный тариф — один активный поиск и сигналы в пульте; платная подписка SWEEP (24)
                  открывает безлимит активных поисков, синхронизацию ПК ↔ сервер, Telegram-уведомления, дайджест и
                  fast-режим. Оформить подписку можно в «Настройках», а версию и канал сборки показывает «Статус работы».
                </span>
              </p>
            )}
          </div>
        </div>

        <div className="onboarding__progress" aria-label="Прогресс обучения">
          {STEPS.map((s, i) => (
            <button
              key={s.label}
              type="button"
              className={cx(
                "onboarding__seg",
                i === step && "is-active",
                i < step && "is-done"
              )}
              onClick={() => setStep(i)}
              aria-label={`Шаг ${i + 1}: ${s.label}`}
              aria-current={i === step ? "step" : undefined}
            >
              <span />
            </button>
          ))}
        </div>

        <footer className="onboarding__foot">
          <button type="button" className="onboarding__skip" onClick={finish}>
            Пропустить
          </button>
          <div className="onboarding__nav">
            {step > 0 && (
              <button type="button" className="btn btn--outline btn--sm" onClick={back}>
                <ArrowLeft size={13} aria-hidden="true" /> Назад
              </button>
            )}
            <button type="button" className="btn btn--primary btn--sm" onClick={next}>
              {isLast ? (
                <>
                  <Check size={13} aria-hidden="true" /> Начать работу
                </>
              ) : (
                <>
                  Далее <ArrowRight size={13} aria-hidden="true" />
                </>
              )}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
