import { useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  ArrowUpRight,
  Bell,
  BookOpen,
  Check,
  ChevronDown,
  Clock,
  Gauge,
  MapPin,
  Radar,
  ShieldAlert,
  TriangleAlert
} from "lucide-react";
import { api } from "../lib/api";
import { APP_VERSION, DONATE_URL, REPO_URL } from "../lib/build";
import { cx, formatNumber, formatTenge, timeAgo } from "../lib/format";
import { usePolling } from "../lib/usePolling";
import { useNow } from "../lib/useNow";
import { Barcode, Brand, BrandMark, Led, SectionHeading, VerdictBadge } from "../components/ui";
import { VersionBadge } from "../components/VersionBadge";
import { ThemeToggle } from "../components/ThemeToggle";

const MODULES = [
  {
    n: "01",
    icon: Radar,
    title: "Перехват",
    text: "Пульт опрашивает публичную ленту OLX.kz по всему Казахстану каждые 25 секунд: новые лоты подхватываются на очередном опросе, а при первом запуске после старта приложение запрашивает первые две страницы ленты. Поиски без модели телефона дополнительно идут текстовыми запросами OLX по любым товарам.",
    spec: "ТАКТ 25 С · ВЕСЬ КАЗАХСТАН"
  },
  {
    n: "02",
    icon: Gauge,
    title: "Оценка",
    text: "Для каждого телефонного лота считается рыночная цена по средней похожих объявлений OLX с поправками на аккумулятор, комплект, город и состояние: рынок — 80% средней OLX, диапазон — от 60% до 100%. Скидка к рынку начисляется только ниже нижней границы диапазона: внутри полосы она нулевая («в пределах рынка»), а выше верхней становится отрицательной (наценка). Если OLX-компаров ещё нет, используется приор модели и памяти. В карточке видно, из чего сложилась цифра. Произвольные нетелефонные лоты показываются без оценки рынка — с честным вердиктом «БЕЗ ОЦЕНКИ».",
    spec: "40 МОДЕЛЕЙ · 10 БРЕНДОВ · КОМПАРЫ"
  },
  {
    n: "03",
    icon: ShieldAlert,
    title: "Риски",
    text: "Шесть риск-флагов отделяют реальную выгоду от приманки: слишком щедрая скидка, предоплата в тексте, нет фото, новый продавец, дефекты, нераспознанная модель.",
    spec: "6 ФЛАГОВ · ВЕРДИКТ «ПРОВЕРЬ»"
  },
  {
    n: "04",
    icon: Bell,
    title: "Сигналы",
    text: "Вы описываете нужное словами — пульт превращает фразу в поиск и следит за ним, включая произвольные товары вроде ноутбука или приставки. Совпадение сразу приходит в ленту, а на платной подписке — ещё и в Telegram: сразу или дайджестом, с тихими часами, повторами и порогами скидки для каждого поиска. Статусы «в работе / куплено / отказ» не дают потерять сделку.",
    spec: "ЕСТЕСТВЕННЫЙ ЯЗЫК · TELEGRAM"
  }
];

const PIPELINE = [
  { n: "01", name: "Источник", sub: "OLX.kz / демо" },
  { n: "02", name: "Дедупликация", sub: "без повторов" },
  { n: "03", name: "Нормализация", sub: "модель · память · город" },
  { n: "04", name: "Поиски", sub: "совпадение с запросом" },
  { n: "05", name: "Оценка", sub: "рынок и выгода" },
  { n: "06", name: "Риски", sub: "флаги приманок" },
  { n: "07", name: "Алерт", sub: "лента · Telegram" }
];

const OBJECTIONS = [
  {
    q: "Зачем сервер, если можно сидеть в приложении с телефона?",
    a: "Телефон спит, теряет сеть и блокируется, пока вы на сделке или за рулём. Свежий лот живёт минуты, и окно звонка — первые 5–10 минут. Пульт на VPS в дата-центре работает 24/7 без выходных: недорогой сервер окупается одной выгодной сделкой на месяцы вперёд. Настольное приложение ловит лоты, пока компьютер включён и пульт запущен; фоновый режим в трее включён по умолчанию — «×» и «—» прячут окно, а пульт продолжает работу."
  },
  {
    q: "Почему я сам не увижу эти объявления?",
    a: "Увидите — если готовы обновлять выдачу каждые пару минут и вручную сравнивать цены. Пульт делает три вещи, которые человек не делает вручную: не пропускает ночные публикации, считает рынок по каждому лоту за доли секунды и отсеивает приманки с предоплатой до того, как вы потратите время на звонок."
  },
  {
    q: "А если я в Шымкенте? Там же нет Pixel и китайцев — только iPhone?",
    a: "Нет. Лента OLX.kz общая по всему Казахстану, поэтому в пульт попадают объявления из Шымкента, Караганды, Актобе, Тараза, Усть-Каменогорска и малых городов — с настоящим городом в каждом сигнале. В таблице покрытия — 20 крупнейших городов, в каталоге — 40 моделей 10 брендов: iPhone и Samsung, Google Pixel, Xiaomi / Redmi / Poco, Realme, OnePlus, Tecno, Infinix, Honor и Nothing. Город можно указать в поиске, а региональные коэффициенты цены считают рынок Шымкента честнее."
  },
  {
    q: "Почему только OLX? А что с Avito или Kolesa?",
    a: "Мы сознательно начинаем с одного источника и доводим его до ума: один хороший канал важнее пяти сырых. Конвейер собран из адаптеров — источник, дедупликация, нормализация, поиски, оценка, алерт — поэтому Avito подключается как ещё один адаптер, не ломая оценку и поиски. Демо-режим показывает весь конвейер на синтетических данных и явно помечен в интерфейсе."
  },
  {
    q: "Вы обходите капчу и рассылаете сообщения продавцам?",
    a: "Нет, и это принципиально. Пульт не взламывает защиту OLX: опрос идёт раз в 25 секунд, при ответе 403 или 429 адаптер делает паузу, пишет событие в журнал и возвращается позже. Авто-спама тоже нет: радар показывает лот и подсказывает, что делать, а звонок или сообщение продавцу вы отправляете сами."
  },
  {
    q: "Это очередная история «друг автора продаёт»?",
    a: "Проверьте сами: исходный код открыт на GitHub под лицензией MIT, а пульт запускается без регистрации — на бесплатном тарифе доступны лента, оценка, риск-флаги, поиски и сигналы в пульте (активен один поиск, остальные на паузе). Платная подписка SWEEP (24) добавляет безлимит активных поисков, синхронизацию ПК ↔ сервер, Telegram-уведомления, дайджест и fast-режим. Настольное приложение работает с реальной лентой OLX.kz и показывает источник у каждого лота, а демо-режим явно помечен как синтетический. Сначала пощупайте ленту, оценку и поиски — решение принимайте по ощущениям, а не по обещаниям."
  }
];

const FAQ = [
  {
    q: "Что именно мониторит пульт?",
    a: "Публичную ленту OLX.kz по всему Казахстану: категорию «Мобильные телефоны» и текстовые запросы OLX для ваших поисков без модели телефона — ноутбуков, приставок и любых других товаров. Лента общая, поэтому в неё попадают объявления из любых городов, включая малые, — город сохраняется как в OLX. В таблице покрытия — 20 крупнейших городов, в онтологии — 40 актуальных моделей 10 брендов с рыночными приорами по памяти и состоянию; список моделей расширяется в одном файле ontology.ts. Нетелефонные лоты оцениваются как «Без оценки», без рыночной цены и скидки."
  },
  {
    q: "Насколько точна оценка рыночной цены?",
    a: "Рынок считается по средней цене похожих объявлений OLX (с нормализацией на город, состояние и память): рынок — это 80% от средней OLX, а рыночный диапазон — от 60% до 100% от неё. Скидка к рынку начисляется только ниже нижней границы диапазона: внутри полосы она равна 0%, а выше верхней становится отрицательной (наценка). Если OLX-компаров ещё нет, берётся приор модели, памяти и состояния. Диапазон и уверенность показаны в карточке; чем больше объявлений в базе, тем выше точность. Если модель не распознана, рыночная оценка не строится."
  },
  {
    q: "Как приходят уведомления?",
    a: "В Telegram уведомления приходят через бота @sweep24_kz_bot на платной подписке SWEEP (24) — 600 Telegram Stars за 30 дней. Оплата проходит через Telegram Stars: счёт приходит в чат бота, подписка активируется сразу после подтверждения, продление ручное. На ПК откройте «Настройки» → «Telegram и очередь», отсканируйте QR-код или нажмите «Открыть бота в Telegram». В главном меню бота выберите «💻 Подключенные устройства» → «➕ Подключить устройство» и получите одноразовый код (действует 10 минут), затем укажите в настройках ПК адрес сервера синхронизации, код и имя устройства и нажмите «Подключить». Поиски, избранное, статусы и правила уведомлений синхронизируются в обе стороны автоматически каждые 30 секунд; для резервной копии или переноса на другой пульт есть файл JSON. Mini App на телефоне открывается кнопкой «App» в чате бота и работает с базой SQLite сервера — поиски, избранное, статусы и правила уведомлений совпадают с ПК. Пульт работает в трее, но при выключенном ПК мониторинг останавливается. На бесплатном тарифе пульт работает локально: сигналы видны в ленте, без синхронизации и Telegram-уведомлений."
  },
  {
    q: "Что будет, если OLX заблокирует запросы?",
    a: "Адаптер не пытается обойти капчу: он фиксирует блокировку в журнале обхода, делает паузу (Retry-After или экспоненциальный бэкофф) и продолжает по расписанию. В настольном приложении запросы идут через сетевой стек Chromium — тот же, что у браузера. В демо-режиме обращений к OLX.kz нет вообще — объявления генерируются локально."
  },
  {
    q: "Есть ли приложение для компьютера, а не только браузер?",
    a: "Да, для Windows есть настольное приложение: запустите SWEEP-24.exe — откроется отдельное окно с пультом, браузер не нужен. Ядро, SQLite-база и опрос OLX.kz работают локально, данные хранятся в %APPDATA%\\SWEEP 24, а светлая и тёмная темы переключаются в один клик и запоминаются. Фоновый режим в системном трее включён по умолчанию: «×» и «—» прячут окно в трей (при первом скрытии показывается разовая подсказка), пульт продолжает следить за лентой и присылать уведомления; пункт «Выход» в трее полностью завершает приложение. Автозапуск при входе в систему включается в «Настройках», там же фон можно выключить. Приложение ловит объявления, пока компьютер включён; для круглосуточного мониторинга при выключенном ПК разверните веб-версию на сервере или VPS."
  },
  {
    q: "Сколько занимает запуск?",
    a: "Настольное приложение для Windows стартует двойным кликом за пару секунд. Веб-версия из исходников — три команды: npm ci, npm run build (соберёт интерфейс) и npm start; при первом запуске в демо-режиме база из 180 объявлений создаётся автоматически (пересобрать её вручную можно командой npm run seed). Пульт откроется на http://127.0.0.1:8790/console. Для боевого режима веб-версии задайте INGEST_MODE=olx в .env. Для разработки — npm run dev с горячей перезагрузкой, для сборки приложения — npm run desktop:package."
  },
  {
    q: "Подходит ли пульт для других товаров, кроме смартфонов?",
    a: "Да. Если в поиске нет распознанной модели телефона — например, «ноутбук ASUS Vivobook 16 до 250к» или «playstation 5», — пульт выполняет текстовый запрос к OLX без ограничения категории, локально отбирает подходящие объявления (включая старые) и показывает их с вердиктом «Без оценки». Телефонная оценка по рынку, риски, поиски и алерты работают как раньше; для нетелефонных товаров рыночная цена, диапазон и скидка не рассчитываются."
  }
];

export function LandingPage() {
  const now = useNow(1000);
  const stats = usePolling(api.stats, 5000, []);
  const s = stats.data;
  const best = s?.bestDeal ?? null;
  const mode = s?.ingestMode;
  const isOlx = mode === "olx";
  const [openFaq, setOpenFaq] = useState<number | null>(0);

  const discountDigits = best ? `−${Math.abs(best.discountPct).toFixed(1)}%` : "—";
  const listings24h = s ? formatNumber(s.listings24h) : "—";
  const deals24h = s ? formatNumber(s.deals24h) : "—";
  // Средний перехват после обновления OLX; если пригодных замеров нет — прочерк, а не 0
  const avgLatencySec = s?.avgLatencySec ?? null;
  const latencyShort =
    avgLatencySec == null
      ? "—"
      : avgLatencySec >= 120
        ? String(Math.round(avgLatencySec / 60))
        : avgLatencySec.toFixed(1);
  const latencyUnit = avgLatencySec == null ? "" : avgLatencySec >= 120 ? "мин" : "с";
  const alerts24h = s ? formatNumber(s.alerts24h) : "—";

  return (
    <div className="land">
      {/* ─────────── ВЕРХНЯЯ ПАНЕЛЬ ─────────── */}
      <header className="land-nav">
        <div className="land-nav__inner">
          <Brand to="/" />
          <VersionBadge className="land-nav__version" />
          <nav className="land-nav__links" aria-label="Разделы страницы">
            <a href="#modules">Возможности</a>
            <a href="#how">Как работает</a>
            <a href="#inside">Пульт</a>
            <a href="#support">Поддержать</a>
            <a href="#why">Вопросы</a>
            <Link to="/console/manual">Паспорт</Link>
          </nav>
          <ThemeToggle className="land-nav__theme" />
          <Link to="/console" className="btn btn--primary btn--sm land-nav__cta">
            Открыть пульт <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      </header>

      <main>
        {/* ─────────── ГЕРОЙ ─────────── */}
        <section className="hero">
          <div className="hero__grid">
            <div className="hero__copy">
              <div className="hero__kicker mono-label">
                <span>SWEEP-24</span>
                <span className="hero__kicker-rule" aria-hidden="true" />
                <span>ПУЛЬТ ПЕРЕХВАТА ОБЪЯВЛЕНИЙ OLX.KZ</span>
                <VersionBadge size="sm" />
              </div>
              <h1 className="hero__title">
                Пока другие листают — <span className="hero__title-red">вы уже звоните.</span>
              </h1>
              <p className="hero__lead">
                SWEEP (24) следит за лентой OLX.kz по всему Казахстану: опрашивает её каждые 25 секунд, считает цену
                лота относительно рынка, подсвечивает приманки и присылает сигнал в Telegram. Поиски без модели телефона
                работают как текстовые запросы по любым товарам. Один обход — все лоты.
              </p>
              <div className="hero__cta">
                <Link to="/console" className="btn btn--primary btn--lg">
                  Открыть пульт <ArrowRight size={16} aria-hidden="true" />
                </Link>
                <a href="#how" className="btn btn--outline btn--lg">
                  Как это работает
                </a>
              </div>
              <div className="hero__note mono-label">
                <Led tone="red" pulse />{" "}
                {isOlx
                  ? "Боевой режим: реальная лента OLX.kz · один обход — все лоты"
                  : mode === "demo"
                    ? "Демо-стенд: синтетические объявления · один обход — все лоты"
                    : "Пульт работает прямо сейчас · один обход — все лоты"}
              </div>
            </div>

            {/* Прибор: тёмное точечно-матричное табло */}
            <div className="device" aria-label="Сводка пульта в реальном времени">
              <div className="device__bar">
                <span className="mono-label">ИЗДЕЛИЕ SWEEP-24 · ПУЛЬТ</span>
                <span className="device__bar-right">
                  <Led tone="red" pulse />
                  <span className="mono-label">ЭФИР</span>
                </span>
              </div>
              <div className="device__screen">
                <div className="device__screen-top">
                  <span className="screen__caption">ЛУЧШАЯ СКИДКА ЗА 24 Ч</span>
                  <span className="screen__live">
                    <span className="screen__live-dot" aria-hidden="true" /> LIVE
                  </span>
                </div>
                <div className="device__big" aria-live="off">
                  {discountDigits}
                </div>
                <div className="device__best">
                  {best ? (
                    <>
                      <span className="device__best-title">{best.title}</span>
                      <span className="device__best-meta">
                        {best.city} · {formatTenge(best.price)} · рынок {formatTenge(Math.round(best.price / (1 - best.discountPct / 100)))}
                      </span>
                    </>
                  ) : (
                    <span className="device__best-meta">Подключение к пульту…</span>
                  )}
                </div>
                <div className="device__cells">
                  <div className="device__cell">
                    <span className="screen__caption">ЛОТОВ 24 Ч</span>
                    <span className="device__cell-val">{listings24h}</span>
                  </div>
                  <div className="device__cell">
                    <span className="screen__caption">ВЫГОДНЫХ</span>
                    <span className="device__cell-val device__cell-val--red">{deals24h}</span>
                  </div>
                  <div className="device__cell">
                    <span className="screen__caption" title="Среднее время от обновления объявления на OLX до обнаружения пультом">
                      ПЕРЕХВАТ ПОСЛЕ ОБНОВЛ.
                    </span>
                    <span className="device__cell-val">
                      {latencyShort}
                      <small>{latencyUnit}</small>
                    </span>
                  </div>
                  <div className="device__cell">
                    <span className="screen__caption">АЛЕРТОВ</span>
                    <span className="device__cell-val">{alerts24h}</span>
                  </div>
                </div>
                <div className="device__ticker">
                  <span className="device__ticker-label">ПОСЛЕДНИЙ СИГНАЛ</span>
                  <span className="device__ticker-text">
                    {s?.bestDeal ? `${s.bestDeal.title} · ${s.bestDeal.city}` : "ожидание потока данных…"}
                  </span>
                </div>
              </div>
              <div className="device__foot">
                <Barcode />
                <span className="mono-label">
                  {isOlx
                    ? "ИСТОЧНИК: РЕАЛЬНАЯ ЛЕНТА OLX.KZ"
                    : mode === "demo"
                      ? "ИСТОЧНИК: СИНТЕТИЧЕСКИЙ ДЕМО-ПОТОК · НЕ OLX.KZ"
                      : "ИСТОЧНИК: ПОДКЛЮЧЕНИЕ…"}
                </span>
                {s && <span className="mono-label">ОБН. {timeAgo(s.now, now)}</span>}
              </div>
            </div>
          </div>

          {/* Спецификация */}
          <div className="specstrip" aria-label="Ключевые показатели">
            <div className="specstrip__cell">
              <span className="screen__digits specstrip__val">25</span>
              <span className="specstrip__unit mono-label">СЕКУНД МЕЖДУ ОПРОСАМИ</span>
              <span className="specstrip__note">новые лоты забираются на очередном опросе ленты</span>
            </div>
            <div className="specstrip__cell">
              <span className="screen__digits specstrip__val">20</span>
              <span className="specstrip__unit mono-label">ГОРОДОВ В ТАБЛИЦЕ ПОКРЫТИЯ</span>
              <span className="specstrip__note">лента OLX.kz — по всему Казахстану, от Алматы до Шымкента</span>
            </div>
            <div className="specstrip__cell">
              <span className="screen__digits specstrip__val">40</span>
              <span className="specstrip__unit mono-label">МОДЕЛЕЙ · 10 БРЕНДОВ</span>
              <span className="specstrip__note">iPhone, Samsung, Pixel, Xiaomi, Realme, OnePlus…</span>
            </div>
            <div className="specstrip__cell">
              <span className="screen__digits specstrip__val">24/7</span>
              <span className="specstrip__unit mono-label">МОНИТОРИНГ НА СЕРВЕРЕ</span>
              <span className="specstrip__note">настольное приложение — пока включён компьютер</span>
            </div>
          </div>
        </section>

        {/* ─────────── 01 МОДУЛИ ─────────── */}
        <section id="modules" className="land-section">
          <SectionHeading index="01 / МОДУЛИ" title="Четыре узла, которые работают за вас" note="СОСТАВ ИЗДЕЛИЯ" />
          <div className="modules">
            {MODULES.map((m) => (
              <article key={m.n} className="module">
                <div className="module__top">
                  <span className="module__n mono">{m.n}</span>
                  <m.icon size={22} strokeWidth={1.6} aria-hidden="true" />
                </div>
                <h3 className="module__title">{m.title}</h3>
                <p className="module__text">{m.text}</p>
                <span className="module__spec mono-label">{m.spec}</span>
              </article>
            ))}
          </div>
        </section>

        {/* ─────────── 02 КОНВЕЙЕР (тёмная секция) ─────────── */}
        <section id="how" className="land-dark">
          <div className="land-section land-section--dark">
            <SectionHeading
              index="02 / КОНВЕЙЕР"
              title="От публикации до сигнала — семь шагов"
              note="ТАКТ ОПРОСА 25 С"
              dark
            />
            <p className="land-dark__lead">
              Каждый шаг изолирован. Источник можно заменить или добавить новый, не переписывая оценку, поиски и
              алерты — так подключается Avito или другая площадка.
            </p>

            <ol className="pipe">
              {PIPELINE.map((p, i) => (
                <li key={p.n} className={cx("pipe__step", i === PIPELINE.length - 1 && "pipe__step--last")}>
                  <span className="pipe__n">{p.n}</span>
                  <span className="pipe__name">{p.name}</span>
                  <span className="pipe__sub mono-label">{p.sub}</span>
                  {i < PIPELINE.length - 1 && (
                    <span className="pipe__arrow" aria-hidden="true">
                      →
                    </span>
                  )}
                </li>
              ))}
            </ol>

            <div className="howto">
              <div className="howto__col">
                <div className="howto__head">
                  <span className="mono-label">ПРИМЕР СИГНАЛА</span>
                  <span className="mono-label">ДЕМО-ДАННЫЕ</span>
                </div>
                <div className="sample">
                  <div className="sample__left">
                    <div className="sample__title">Айфон 13 про 128 ГБ графит, срочно</div>
                    <div className="sample__meta mono-label">
                      <MapPin size={11} aria-hidden="true" /> АЛМАТЫ · БОСТАНДЫКСКИЙ · ПЕРЕХВАТ 7.3 С
                    </div>
                    <div className="sample__tags">
                      <span className="chip chip--dark">iPhone 13 Pro · 128 ГБ</span>
                      <span className="chip chip--dark">АКБ 94%</span>
                      <span className="chip chip--dark">полный комплект</span>
                    </div>
                  </div>
                  <div className="sample__right">
                    <div className="sample__price">
                      <span className="ferro-label mono-label">ЦЕНА ПРОДАВЦА</span>
                      <span className="sample__price-val">185 000 ₸</span>
                      <span className="sample__price-market">рынок ~272 000 ₸</span>
                    </div>
                    <VerdictBadge verdict="deal" discountPct={32} />
                  </div>
                </div>
                <ul className="sample__why">
                  <li>
                    <Check size={13} aria-hidden="true" /> Средняя OLX ~340 000 ₸: рынок — 80% (~272 000 ₸), полоса
                    204 000–340 000 ₸
                  </li>
                  <li>
                    <Check size={13} aria-hidden="true" /> Цена 185 000 ₸ ниже нижней границы 204 000 ₸ → скидка 32.0%;
                    АКБ 94% и полный комплект добавили +3% к оценке
                  </li>
                  <li>
                    <Check size={13} aria-hidden="true" /> Риск-флаги не сработали: продавец с рейтингом 4.9, фото есть
                  </li>
                </ul>
              </div>

              <div className="howto__col">
                <div className="howto__head">
                  <span className="mono-label">ЧТО ПРОИСХОДИТ С ПРИМАНКОЙ</span>
                  <span className="mono-label">ДЕМО-ДАННЫЕ</span>
                </div>
                <div className="sample sample--warn">
                  <div className="sample__left">
                    <div className="sample__title">iPhone 16 Pro Max 256 ГБ, «срочно, предоплата»</div>
                    <div className="sample__meta mono-label">
                      <MapPin size={11} aria-hidden="true" /> АСТАНА · ПЕРЕХВАТ 9.4 С
                    </div>
                    <div className="sample__tags">
                      <span className="chip chip--dark">iPhone 16 Pro Max · 256 ГБ</span>
                      <span className="chip chip--dark">новый продавец</span>
                    </div>
                  </div>
                  <div className="sample__right">
                    <div className="sample__price">
                      <span className="ferro-label mono-label">ЦЕНА ПРОДАВЦА</span>
                      <span className="sample__price-val">249 000 ₸</span>
                      <span className="sample__price-market">рынок ~462 000 ₸</span>
                    </div>
                    <VerdictBadge verdict="suspicious" />
                  </div>
                </div>
                <ul className="sample__why sample__why--warn">
                  <li>
                    <TriangleAlert size={13} aria-hidden="true" /> Скидка 46% — слишком щедро для честного рынка
                  </li>
                  <li>
                    <TriangleAlert size={13} aria-hidden="true" /> В тексте просят предоплату или перевод
                  </li>
                  <li>
                    <TriangleAlert size={13} aria-hidden="true" /> Вердикт «ПРОВЕРЬ», скор опущен рисками
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </section>

        {/* ─────────── 03 ВНУТРИ ПУЛЬТА ─────────── */}
        <section id="inside" className="land-section">
          <SectionHeading index="03 / ВНУТРИ ПУЛЬТА" title="Рабочее место перекупа, а не дашборд ради галочки" note="СКРИНШОТ ПУЛЬТА" />
          <div className="inside">
            <div className="inside__copy">
              <ul className="checks">
                <li>
                  <span className="checks__n mono">01</span>
                  <div>
                    <b>Лента перехвата</b> — вердикт, скидка к рынку, город, время перехвата, скор и чип категории для
                    нетелефонных лотов. Фильтры по вердикту (включая «Без оценки»), городу, избранному, совпадениям с
                    поисками и одному конкретному поиску; двойной клик, Ctrl+Enter или кнопка «Открыть на OLX» открывают
                    объявление в браузере.
                  </div>
                </li>
                <li>
                  <span className="checks__n mono">02</span>
                  <div>
                    <b>Карточка сигнала</b> — шкала «цена продавца против рыночного диапазона», объяснение оценки
                    построчно, риск-флаги и телеметрия на точечно-матричном экране.
                  </div>
                </li>
                <li>
                  <span className="checks__n mono">03</span>
                  <div>
                    <b>Поиски на естественном языке</b> — пишете «айфон 13 про до 270к не битый» или «ноутбук ASUS
                    Vivobook 16 до 250к»: пульт показывает разбор фразы до сохранения, сразу проверяет OLX и сообщает,
                    сколько совпадений найдено.
                  </div>
                </li>
                <li>
                  <span className="checks__n mono">04</span>
                  <div>
                    <b>Покрытие и журнал</b> — 20 городов, активность по часам, статус Telegram и каждый обход
                    краулера: время, длительность, сколько лотов нашёл и не заблокировали ли его.
                  </div>
                </li>
                <li>
                  <span className="checks__n mono">05</span>
                  <div>
                    <b>CRM без таблиц</b> — избранное и статусы «новый / в работе / куплено / отказ» прямо в ленте и
                    карточке.
                  </div>
                </li>
                <li>
                  <span className="checks__n mono">06</span>
                  <div>
                    <b>Настройки и фон</b> — Telegram-очередь с приоритетами, тихими часами, дайджестом и тестовой
                    отправкой; в настольном приложении фоновый режим в трее включён по умолчанию («×» и «—» прячут окно
                    с разовой подсказкой), автозапуск при входе в систему — по желанию.
                  </div>
                </li>
              </ul>
              <div className="inside__cta">
                <Link to="/console" className="btn btn--primary">
                  Открыть пульт <ArrowUpRight size={15} aria-hidden="true" />
                </Link>
                <Link to="/console/manual" className="btn btn--outline">
                  <BookOpen size={15} aria-hidden="true" /> Паспорт изделия
                </Link>
              </div>
            </div>

            <figure className="shot">
              <div className="shot__frame">
                <div className="shot__bar">
                  <span className="mono-label">SWEEP (24) · SWEEP-24 · /CONSOLE</span>
                  <span className="shot__dots" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                </div>
                <img
                  src="/console-shot.png"
                  alt="Интерфейс пульта SWEEP (24): лента перехвата и карточка сигнала на демо-данных"
                  loading="lazy"
                  width={1440}
                  height={900}
                />
              </div>
              <figcaption className="mono-label shot__cap">
                ЭКРАН ПУЛЬТА · ДЕМО-ДАННЫЕ (СИНТЕТИЧЕСКИЙ ПОТОК)
              </figcaption>
            </figure>
          </div>
        </section>

        {/* ─────────── 04 ПОДДЕРЖАТЬ ПРОЕКТ ─────────── */}
        <section id="support" className="land-section land-section--tint">
          <SectionHeading
            index="04 / ПОДДЕРЖАТЬ ПРОЕКТ"
            title="Открытый проект живёт на добровольной поддержке"
            note="РЕЛИЗ 1.0 · MIT · ПОДПИСКА SWEEP (24)"
          />
          <div className="support">
            <div className="support__copy">
              <p className="support__lead">
                SWEEP (24) — проект с открытым исходным кодом. Базовый пульт бесплатен: лента перехвата, оценка рынка,
                риск-флаги, поиски и сигналы в пульте доступны сразу, без регистрации, но на бесплатном тарифе активен
                только один поиск (остальные — на паузе). Платная подписка SWEEP (24) — 600 Telegram Stars за 30 дней —
                открывает безлимит активных поисков, синхронизацию ПК ↔ сервер, Telegram-уведомления, дайджест и
                fast-режим. Счёт приходит в бот, подписка активируется сразу после подтверждения в Telegram.
              </p>
              <ul className="support__list">
                <li>
                  <Check size={14} strokeWidth={2.4} aria-hidden="true" /> Исходный код открыт на GitHub под лицензией
                  MIT — его можно изучить, собрать и доработать.
                </li>
                <li>
                  <Check size={14} strokeWidth={2.4} aria-hidden="true" /> Нашли ошибку или придумали улучшение —
                  присылайте issue или pull request.
                </li>
                <li>
                  <Check size={14} strokeWidth={2.4} aria-hidden="true" /> Поддержка помогает покрывать расходы на
                  тестовые серверы и развитие проекта.
                </li>
              </ul>
            </div>
            <aside className="support__plaque" aria-label="Поддержать проект">
              <span className="support__plaque-label mono-label">ДОБРОВОЛЬНЫЙ ВЗНОС</span>
              <span className="support__plaque-title">Поддержать проект</span>
              <p className="support__plaque-text">
                Если пульт экономит вам время и помогает находить выгодные лоты, вы можете поддержать развитие
                проекта. Это добровольно и не открывает дополнительных функций — подписка оформляется отдельно в
                «Настройках» → «Подписка».
              </p>
              <a
                href={DONATE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn--primary btn--lg btn--block"
              >
                Поддержать проект <ArrowUpRight size={16} aria-hidden="true" />
              </a>
              <a href={REPO_URL} target="_blank" rel="noopener noreferrer" className="support__repo mono-label">
                GitHub · REALLY-beep/sweep-24 <ArrowUpRight size={11} aria-hidden="true" />
              </a>
            </aside>
          </div>
        </section>

        {/* ─────────── 05 ВОПРОСЫ, КОТОРЫЕ ЗАДАЮТ ЧЕСТНО ─────────── */}
        <section id="why" className="land-section">
          <SectionHeading
            index="05 / ЧЕСТНЫЕ ВОПРОСЫ"
            title="Спрашивайте то, что действительно мешает решиться"
            note="БЕЗ МАРКЕТИНГОВОГО ТУМАНА"
          />
          <div className="objections">
            {OBJECTIONS.map((o, i) => (
              <article key={o.q} className="objection">
                <span className="objection__n mono">{String(i + 1).padStart(2, "0")}</span>
                <h3 className="objection__q">{o.q}</h3>
                <p className="objection__a">{o.a}</p>
              </article>
            ))}
          </div>

          <div className="faq" id="faq">
            <div className="faq__title mono-label">ЧАСТЫЕ ВОПРОСЫ ПО УСТРОЙСТВУ</div>
            <div className="faq__list">
              {FAQ.map((f, i) => {
                const open = openFaq === i;
                return (
                  <div key={f.q} className={cx("faq__item", open && "is-open")}>
                    <button
                      type="button"
                      className="faq__q"
                      aria-expanded={open}
                      onClick={() => setOpenFaq(open ? null : i)}
                    >
                      <span>{f.q}</span>
                      <ChevronDown size={16} aria-hidden="true" className="faq__chev" />
                    </button>
                    {open && <p className="faq__a">{f.a}</p>}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* ─────────── ФИНАЛЬНЫЙ ПРИЗЫВ ─────────── */}
        <section className="land-cta">
          <div className="land-cta__box">
            <div className="land-cta__left">
              <span className="mono-label">SWEEP-24 · ПУЛЬТ ГОТОВ К РАБОТЕ</span>
              <h2 className="land-cta__title">
                Пульт уже включён.
                <br />
                Посмотрите, как выглядит перехват.
              </h2>
              <p className="land-cta__text">
                {isOlx
                  ? "Пульт открыт без регистрации: реальная лента OLX.kz, оценка, риск-флаги, поиски и покрытие. В ленте — настоящие объявления OLX.kz."
                  : mode === "demo"
                    ? "Открыт демо-стенд: лента, оценка, риск-флаги, поиски и покрытие. Данные синтетические — чтобы оценить механику без обращений к OLX.kz."
                    : "Лента, оценка, риск-флаги, поиски и покрытие — открыты каждому."}
              </p>
            </div>
            <div className="land-cta__right">
              <Link to="/console" className="btn btn--primary btn--lg">
                Открыть пульт <ArrowRight size={16} aria-hidden="true" />
              </Link>
              <span className="mono-label land-cta__hint">
                <Clock size={12} aria-hidden="true" /> ЗАЙМЁТ МИНУТУ · БЕЗ РЕГИСТРАЦИИ
              </span>
            </div>
            <div className="land-cta__screen" aria-hidden="true">
              <span>ОЖИДАНИЕ СИГНАЛА</span>
              <span className="land-cta__cursor" />
            </div>
          </div>
        </section>
      </main>

      <footer className="land-foot">
        <div className="land-foot__inner">
          <div className="land-foot__brand">
            <div className="land-foot__logo">
              <BrandMark size={34} />
              <span className="land-foot__name">SWEEP (24)</span>
            </div>
            <p className="land-foot__about">
              Открытый пульт перехвата выгодных объявлений с исходным кодом под лицензией MIT. Не является официальным
              продуктом OLX.kz. В настольном приложении — реальная лента OLX.kz; демо-режим явно помечен и использует
              синтетические данные.
            </p>
            <Barcode />
          </div>
          <div className="land-foot__col">
            <span className="mono-label">ПРОДУКТ</span>
            <Link to="/console">Пульт перехвата</Link>
            <Link to="/console/watchlists">Мои поиски</Link>
            <Link to="/console/coverage">Покрытие городов</Link>
            <Link to="/console/settings">Настройки и уведомления</Link>
            <Link to="/console/manual">Паспорт изделия</Link>
            <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
              GitHub репозитория
            </a>
          </div>
          <div className="land-foot__col">
            <span className="mono-label">РАЗДЕЛЫ</span>
            <a href="#modules">Возможности</a>
            <a href="#how">Как работает</a>
            <a href="#support">Поддержать проект</a>
            <a href="#why">Честные вопросы</a>
          </div>
          <div className="land-foot__col">
            <span className="mono-label">СОСТОЯНИЕ СТЕНДА</span>
            <span className="land-foot__stat">
              <Led tone="red" pulse />{" "}
              {isOlx ? "Приём ленты OLX.kz" : mode === "demo" ? "Демо-поток активен" : "Подключение к пульту…"}
            </span>
            <span className="land-foot__stat">
              <Led tone={s?.telegram ? "ink" : "dim"} /> Telegram{" "}
              {s?.telegram ? "подключён" : s?.telegramConfigured ? "выключен в настройках" : "не настроен"}
            </span>
            <span className="land-foot__stat mono">
              v{APP_VERSION} · SWEEP-24 <VersionBadge size="sm" />
            </span>
          </div>
        </div>
        <div className="land-foot__bottom mono-label">
          <span>© 2026 SWEEP (24) · ЛИЦЕНЗИЯ MIT · ВЕРСИЯ {APP_VERSION} · РЕЛИЗ</span>
          <span>СДЕЛАНО НА REACT · FASTIFY · SQLITE · ELECTRON</span>
          <span>НЕ ЯВЛЯЕТСЯ ОФИЦИАЛЬНЫМ ПРОДУКТОМ OLX.KZ</span>
        </div>
      </footer>
    </div>
  );
}
