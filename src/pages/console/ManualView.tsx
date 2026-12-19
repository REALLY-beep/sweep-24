import { type ReactNode } from "react";
import { Link, useOutletContext } from "react-router-dom";
import { ArrowUpRight, Check, CircleHelp, Info, TriangleAlert } from "lucide-react";
import { BetaBadge } from "../../components/BetaBadge";
import { Led, Screw } from "../../components/ui";
import { APP_VERSION } from "../../lib/build";

function DocSection({
  id,
  index,
  title,
  children
}: {
  id: string;
  index: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="doc__section" aria-labelledby={`doc-${id}`}>
      <div className="doc__section-head">
        <span className="mono-label">{index}</span>
        <h2 id={`doc-${id}`}>{title}</h2>
      </div>
      <div className="doc__section-body">{children}</div>
    </section>
  );
}

const PIPELINE = [
  { n: "01", name: "Получение", tech: "JSON API / query / demo", text: "Адаптер забирает объявления из источника: публичная JSON-лента OLX.kz (категория «Мобильные телефоны», весь Казахстан) и текстовые query-запросы OLX без категории для поисков без распознанной модели, либо локальный демо-генератор в демо-режиме." },
  { n: "02", name: "Дедупликация", tech: "external_id + хэш", text: "Повторные показы и репосты не создают новых записей. Репост помечается флагом, а не дублируется в ленте." },
  { n: "03", name: "Нормализация", tech: "model · storage · city · condition", text: "Для телефонных лотов из заголовка и описания извлекаются модель, память, город, состояние, АКБ, комплект и признаки дефектов; нетелефонные query-лоты сохраняют категорию OLX без телефонных атрибутов." },
  { n: "04", name: "Разбор поисков", tech: "natural language", text: "Фраза «айфон 13 про до 270к не битый» превращается в структуру: модель, потолок цены, условие исключения. Запрос без модели телефона («ноутбук», «playstation 5») становится произвольным query-поиском." },
  { n: "05", name: "Сопоставление", tech: "matcher", text: "Телефонный лот сверяется с моделью, модификатором, ценой, городом и условиями; произвольный query-лот — локально по цене, городу, состоянию, ключевым словам и числам памяти в тексте." },
  { n: "06", name: "Оценка", tech: "valuation", text: "Для телефонов рыночная цена считается по приору модели и медиане похожих лотов, затем сравнивается с ценой продавца и считаются риски. Произвольные нетелефонные лоты получают честную оценку «Без оценки» без рынка и скидки." },
  { n: "07", name: "Сигнал", tech: "alerts → очередь → Telegram", text: "Совпадение с поиском всегда создаёт сигнал в ленте. Внешние уведомления (Telegram) проходят через очередь с приоритетами, тихими часами, дайджестом и повторами; правила задаются в «Настройках» и в карточке каждого поиска. Добор при старте, проверка при создании и совпадения существующих лотов остаются только в пульте." }
];

const RISK_FLAGS = [
  { code: "too_cheap", sev: "низкий / средний / высокий", text: "Скидка 36%+ — низкий риск; 38%+ у непроверенного продавца — средний (вердикт «ПРОВЕРЬ»); 46%+ — высокий." },
  { code: "prepay", sev: "высокий", text: "В тексте просят предоплату, залог или перевод на карту. Такой лот автоматически получает вердикт «ПРОВЕРЬ»." },
  { code: "no_photo", sev: "средний", text: "Объявление без фотографий." },
  { code: "new_seller", sev: "низкий / средний", text: "У продавца нет истории и рейтинга. Severity повышается, если скидка на лот 30% и больше." },
  { code: "damage_text", sev: "средний", text: "В описании есть слова о дефектах, хотя состояние заявлено как рабочее. Отрицания вроде «без сколов и трещин» и «не битый» не считаются дефектом." },
  { code: "no_model", sev: "низкий", text: "Модель не распознана — оценка рынка не строится, вердикт «БЕЗ ОЦЕНКИ»." }
];

export function ManualView() {
  const { openOnboarding, openStatus } = useOutletContext<{ openOnboarding: () => void; openStatus?: () => void }>();
  return (
    <div className="doc">
      <section className="panel panel--screws doc__hero">
        <Screw className="panel__screw panel__screw--tl" />
        <Screw className="panel__screw panel__screw--tr" />
        <Screw className="panel__screw panel__screw--bl" />
        <Screw className="panel__screw panel__screw--br" />
        <div className="doc__hero-main">
          <span className="mono-label">ТЕХНИЧЕСКИЙ ПАСПОРТ · ФОРМА SWEEP-24 · РЕДАКЦИЯ {APP_VERSION}</span>
          <h2 className="doc__hero-title">
            Пульт перехвата
            <br />
            объявлений OLX.kz
          </h2>
          <p className="doc__hero-lead">
            SWEEP (24) — один обход, все лоты. Пульт в публичной бете: следит за лентой объявлений OLX.kz, опрашивая её
            каждые 25 секунд, подхватывает новые лоты, считает цену телефонов относительно рынка и проверяет
            произвольные поиски по любым товарам. Все реализованные возможности открыты. Пульт работает как настольное
            приложение для Windows (пока компьютер включён и приложение запущено; фоновый режим включён по умолчанию —
            «×» и «—» прячут окно в трей с разовой подсказкой, и пульт продолжает опрос и уведомления) или как
            веб-версия на сервере для режима 24/7.
          </p>
        </div>
        <dl className="doc__hero-facts">
          <div>
            <dt>Изделие</dt>
            <dd>SWEEP (24) · SWEEP-24</dd>
          </div>
          <div>
            <dt>Класс</dt>
            <dd>Мониторинг + оценка + CRM</dd>
          </div>
          <div>
            <dt>Охват</dt>
            <dd>Казахстан · 20 городов</dd>
          </div>
          <div>
            <dt>Каталог</dt>
            <dd>40 моделей · 10 брендов</dd>
          </div>
          <div>
            <dt>Поставка</dt>
            <dd>Windows-приложение · веб-пульт</dd>
          </div>
          <div>
            <dt>Статус</dt>
            <dd>
              <Led tone="red" pulse /> <BetaBadge size="sm" /> Версия {APP_VERSION} · OLX.kz или демо-режим
            </dd>
          </div>
        </dl>
      </section>

      <div className="doc__cols">
        <div className="doc__main">
          <DocSection id="pipeline" index="01 / ПРИНЦИП РАБОТЫ" title="Как лот проходит путь до сигнала">
            <p className="doc__p">
              Конвейер разбит на семь независимых шагов. Каждый шаг можно заменить или расширить, не переписывая
              остальные — именно поэтому новый источник вроде Avito подключается как ещё один адаптер.
            </p>
            <ol className="pipeline">
              {PIPELINE.map((p) => (
                <li key={p.n} className="pipeline__step">
                  <span className="pipeline__n screen__digits">{p.n}</span>
                  <div className="pipeline__body">
                    <div className="pipeline__head">
                      <span className="pipeline__name">{p.name}</span>
                      <span className="pipeline__tech mono-label">{p.tech}</span>
                    </div>
                    <p className="pipeline__text">{p.text}</p>
                  </div>
                </li>
              ))}
            </ol>
          </DocSection>

          <DocSection id="valuation" index="02 / ОЦЕНКА" title="Как считается рыночная цена и выгода">
            <p className="doc__p">
              У каждой из 40 моделей есть базовый рыночный приор по памяти и состоянию. Города и состояние умножаются
              на коэффициенты: Алматы — 1,00, Шымкент — 0,95, «как новый» — 1,05, «с дефектами» — 0,68.
            </p>
            <div className="formula">
              <div className="formula__row">
                <span className="formula__k">Рынок</span>
                <span className="formula__v">
                  <b>50%</b> приор модели <span className="formula__op">+</span> <b>50%</b> медиана похожих лотов
                  <span className="formula__cond">(если лотов ≥ 3)</span>
                </span>
              </div>
              <div className="formula__row">
                <span className="formula__k">Поправки</span>
                <span className="formula__v">
                  АКБ ≥ 90% <b>+1,5%</b> · АКБ &lt; 80% <b>−4%</b> · полный комплект <b>+1,5%</b>
                </span>
              </div>
              <div className="formula__row">
                <span className="formula__k">Выгода</span>
                <span className="formula__v">
                  (рынок − цена продавца) ÷ рынок × 100 → скидка в % и в тенге
                </span>
              </div>
              <div className="formula__row">
                <span className="formula__k">Скор</span>
                <span className="formula__v">
                  0–100: скидка (до 66) + свежесть (возраст на момент обнаружения, до 12) + уверенность (до 6) + состояние (до 6) + срочность (до 2) − риски; у «ПРОВЕРЬ» скор не выше 32
                </span>
              </div>
            </div>

            <div className="tablewrap">
              <table className="dtable">
                <thead>
                  <tr>
                    <th scope="col">Вердикт</th>
                    <th scope="col">Когда присваивается</th>
                    <th scope="col">Что делать</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <span className="verdict verdict--deal verdict--sm">
                        <span className="verdict__dot" />
                        <span className="verdict__label">ВЫГОДНО</span>
                      </span>
                    </td>
                    <td>Цена ниже рынка на 14% и больше; нет высоких рисков и среднего too_cheap (средние no_photo, new_seller, damage_text допускаются)</td>
                    <td>Звонить первым, пока лот не ушёл</td>
                  </tr>
                  <tr>
                    <td>
                      <span className="verdict verdict--fair verdict--sm">
                        <span className="verdict__dot" />
                        <span className="verdict__label">ПО РЫНКУ</span>
                      </span>
                    </td>
                    <td>Отклонение от −8% до +14%</td>
                    <td>Торговаться, если модель в спросе</td>
                  </tr>
                  <tr>
                    <td>
                      <span className="verdict verdict--overpriced verdict--sm">
                        <span className="verdict__dot" />
                        <span className="verdict__label">ДОРОГО</span>
                      </span>
                    </td>
                    <td>Цена выше рынка более чем на 8%</td>
                    <td>Пропустить или сбить цену</td>
                  </tr>
                  <tr>
                    <td>
                      <span className="verdict verdict--suspicious verdict--sm">
                        <TriangleAlert size={11} aria-hidden="true" />
                        <span className="verdict__label">ПРОВЕРЬ</span>
                      </span>
                    </td>
                    <td>Сработал высокий риск (предоплата, too_cheap 46%+ или 38%+ у непроверенного продавца) или средний too_cheap</td>
                    <td>Проверять продавца, не переводить предоплату</td>
                  </tr>
                  <tr>
                    <td>
                      <span className="verdict verdict--unknown verdict--sm">
                        <span className="verdict__dot" />
                        <span className="verdict__label">БЕЗ ОЦЕНКИ</span>
                      </span>
                    </td>
                    <td>Модель не распознана (телефон) или нетелефонный товар из произвольного поиска</td>
                    <td>Смотреть вручную</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="doc__p doc__p--small">
              Если похожих объявлений меньше трёх, оценка строится только на приоре — в карточке это видно по пометке
              «ПРИОР». Чем больше лотов накопит база, тем чаще оценка переключается на компары и растёт уверенность.
              Если модель не распознана или лот найден произвольным текстовым запросом (ноутбук, приставка и т. п.),
              рыночная оценка не строится — вердикт «БЕЗ ОЦЕНКИ».
            </p>
          </DocSection>

          <DocSection id="risk" index="03 / РИСКИ" title="Риск-флаги: когда скидка — это приманка">
            <p className="doc__p">
              Риск-флаги считаются по тексту, продавцу и цене. Они не блокируют лот, но опускают скор и переводят вердикт
              в «ПРОВЕРЬ», если сработал высокий риск или средний too_cheap. Средние no_photo, new_seller и damage_text
              сами по себе вердикт не меняют.
            </p>
            <div className="tablewrap">
              <table className="dtable risktable">
                <thead>
                  <tr>
                    <th scope="col">Код</th>
                    <th scope="col">Severity</th>
                    <th scope="col">Правило</th>
                  </tr>
                </thead>
                <tbody>
                  {RISK_FLAGS.map((r) => (
                    <tr key={r.code}>
                      <td className="mono risktable__code">{r.code}</td>
                      <td className="mono risktable__sev">{r.sev}</td>
                      <td>{r.text}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </DocSection>

          <DocSection id="queries" index="04 / ПОИСКИ" title="Что понимает пульт в запросах">
            <p className="doc__p">
              Поиск задаётся обычной фразой. Парсер сам вытаскивает модель, память, бюджет, город и условия; опечатки и
              смешение раскладки/алфавита допускаются. Если модель телефона не распознана — например, «ноутбук ASUS
              Vivobook 16 до 250к» или «playstation 5», — поиск работает как текстовый запрос к OLX без ограничения
              категории: старые объявления тоже допускаются, совпадения проверяются локально по цене, городу,
              состоянию, ключевым словам и числам памяти. Такие лоты сохраняются с категорией OLX, без телефонных
              атрибутов и с вердиктом «БЕЗ ОЦЕНКИ». При создании поиска пульт сразу проверяет его и возвращает число
              совпадений, а фоновый цикл повторяет проверку каждые 5 минут (настройка <code>OLX_QUERY_MS</code>).
              Ниже — примеры конструкций.
            </p>
            <div className="qgrid">
              <div className="qcard">
                <span className="mono-label">МОДЕЛИ И ОПЕЧАТКИ</span>
                <p>
                  «айфон 13 про», «ифон 13 pro», «iphone 13 pro», «пм» = Pro Max, «редми нот 13 про» = Redmi Note 13 Pro,
                  «пиксель 8а» = Pixel 8a.
                </p>
              </div>
              <div className="qcard">
                <span className="mono-label">ПАМЯТЬ</span>
                <p>«128», «256 гб», «512gb», «1 тб» — если память не указана, подходят любые версии модели.</p>
              </div>
              <div className="qcard">
                <span className="mono-label">БЮДЖЕТ</span>
                <p>«до 250к», «до 150 000», «дешевле 200к», «250-300к» — потолок и вилка цены в тенге.</p>
              </div>
              <div className="qcard">
                <span className="mono-label">ГОРОД</span>
                <p>«Алматы», «Шымкент», «Усть-Каменогорск», сленг «Шым», «Уск»; без города — весь Казахстан.</p>
              </div>
              <div className="qcard">
                <span className="mono-label">ИСКЛЮЧЕНИЯ</span>
                <p>«не битый», «без сколов», «не после воды», «целый» — отсекают лоты с дефектами в тексте.</p>
              </div>
              <div className="qcard">
                <span className="mono-label">КЛЮЧЕВЫЕ СЛОВА</span>
                <p>«чек», «коробка», «полный комплект», «срочно» — лот должен содержать слово в описании.</p>
              </div>
              <div className="qcard">
                <span className="mono-label">ЛЮБЫЕ ТОВАРЫ</span>
                <p>
                  «ноутбук», «playstation 5», «монитор 27» — текстовый query-поиск OLX без категории, локальный матчинг
                  и честный вердикт «БЕЗ ОЦЕНКИ» вместо телефонной оценки.
                </p>
              </div>
            </div>
          </DocSection>

          <DocSection id="limits" index="05 / ОГРАНИЧЕНИЯ" title="Чего пульт не делает">
            <ul className="doc__rules">
              <li>
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  <b>Не обходит капчу и не взламывает защиты.</b> Опрос идёт раз в 25 секунд; при ответе 403 или 429
                  адаптер делает паузу — по заголовку Retry-After или с экспоненциальным бэкоффом до 15 минут, — фиксирует
                  блокировку в журнале и продолжает позже. В настольном приложении запросы идут через сетевой стек
                  Chromium, как у обычной страницы в браузере.
                </span>
              </li>
              <li>
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  <b>Не спамит продавцам.</b> Автоматических сообщений и авто-звонков нет: пульт только показывает лот и
                  подсказывает, что делать. Договариваетесь вы сами.
                </span>
              </li>
              <li>
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  <b>Не даёт гарантий цены.</b> Оценка — вероятностная: 50% приор + 50% медиана похожих лотов. Она
                  показывает, где искать выгоду, но финальное решение всегда за вами.
                </span>
              </li>
              <li>
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  <b>Демо-режим — синтетика.</b> Он включается строкой <code>INGEST_MODE=demo</code> в <code>.env</code>{" "}
                  и использует отдельную базу: лента и журнал обхода генерируются локально и помечены как «ДЕМО-ПОТОК».
                  В настольном приложении по умолчанию работает боевой режим с реальной лентой OLX.kz.
                </span>
              </li>
              <li>
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  <b>Оценка рынка — только для телефонов из онтологии.</b> Произвольные нетелефонные поиски находят
                  объявления по вашему запросу, но не получают рыночную цену, диапазон и скидку — их вердикт «БЕЗ
                  ОЦЕНКИ». Старые объявления в таких поисках допускаются, а телефонная лента по-прежнему отсекает
                  публикации старше 24 часов.
                </span>
              </li>
              <li>
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  <b>Настольное приложение ловит объявления, пока компьютер включён и пульт запущен.</b> Фоновый режим
                  включён по умолчанию: «×» и «—» прячут окно в системный трей (при первом скрытии — разовая
                  подсказка), пульт продолжает опрос и уведомления; при выключенном ПК или явном выходе из приложения
                  («Выход» в трее, установка обновления) мониторинг останавливается. Для режима 24/7 без работающего ПК
                  разверните веб-версию на сервере или VPS.
                </span>
              </li>
            </ul>
            <div className="doc__callout">
              <Check size={16} aria-hidden="true" />
              <div>
                <b>Как переключить режим.</b> Настольное приложение уже работает в боевом режиме и опрашивает публичную
                JSON-ленту OLX.kz. Чтобы включить демо-стенд, создайте файл <code>.env</code> в{" "}
                <code>%APPDATA%\SWEEP 24</code> со строкой <code>INGEST_MODE=demo</code> — демо-данные будут храниться в
                отдельной базе и не смешаются с реальными. Для веб-версии из исходников задайте{" "}
                <code>INGEST_MODE=olx</code> в <code>.env</code> проекта. Уведомления в Telegram включаются переменными{" "}
                <code>TELEGRAM_BOT_TOKEN</code> и <code>TELEGRAM_CHAT_ID</code> в <code>.env</code> (в настольном
                приложении — в <code>%APPDATA%\SWEEP 24\.env</code>), после чего пульт нужно перезапустить; правила
                доставки и тестовая отправка — в разделе «Настройки».
              </div>
            </div>
          </DocSection>

          <DocSection id="status" index="06 / СТАТУС И ОБНОВЛЕНИЯ" title="Самодиагностика и мягкое автообновление">
            <p className="doc__p">
              Кнопка «Статус работы» в правом верхнем углу пульта открывает окно с двумя секциями. Первая — локальная
              диагностика: ядро и API, целостность базы SQLite (<code>PRAGMA quick_check</code>), папка данных и свободное
              место, последний обход OLX.kz и блокировки, Telegram, режим работы, а также режим доступа, канал сборки и
              версия (проверка «Режим доступа и сборка»). Диагностика не делает дополнительных запросов к OLX.kz; готовый
              отчёт можно скопировать одной кнопкой и приложить к описанию проблемы.
            </p>
            <p className="doc__p">
              Вторая секция — обновления. Настольное приложение проверяет последний стабильный релиз на GitHub, скачивает
              portable-архив <code>SWEEP-24-&lt;версия&gt;-win32-x64.zip</code>, сверяет размер и контрольную сумму SHA-256
              (из API GitHub и файла <code>.sha256</code>), безопасно распаковывает его во временную папку рядом с
              программой и только после вашего подтверждения перезапускается. Данные пользователя (
              <code>%APPDATA%\SWEEP 24</code>: база, поиски, избранное, <code>.env</code>, логи) при этом не перемещаются.
              Перед заменой создаётся согласованная резервная копия базы, а если новая версия не запустится и не подтвердит
              работу, прежняя папка и база автоматически вернутся на место. Установщик и права администратора не нужны; если
              папка программы защищена от записи, пульт предложит скачать релиз вручную.
            </p>
            <div className="doc__callout">
              <Check size={16} aria-hidden="true" />
              <div>
                <b>Веб-версия обновляется вручную.</b> В веб-пульте секция обновлений показывает текущую и последнюю
                версию, список изменений и ссылку на релиз GitHub, но не заменяет файлы на сервере. Чтобы обновить
                веб-версию, скачайте новый релиз или выполните <code>git pull</code>, <code>npm ci</code> и{" "}
                <code>npm run build</code>; папка <code>data/</code> с базой и поисками сохраняется.
              </div>
            </div>
          </DocSection>

          <DocSection id="notifications" index="07 / УВЕДОМЛЕНИЯ И ФОН" title="Telegram, очередь, тихие часы и фоновый режим">
            <p className="doc__p">
              Совпадение с активным поиском всегда появляется в пульте: колокольчик в ленте и запись в журнале сигналов
              создаются независимо от внешних уведомлений. Telegram — необязательный канал: укажите{" "}
              <code>TELEGRAM_BOT_TOKEN</code> и <code>TELEGRAM_CHAT_ID</code> в <code>.env</code> (в настольном
              приложении — в <code>%APPDATA%\SWEEP 24\.env</code>) и перезапустите пульт. В демо-режиме отправка
              дополнительно выключена, пока не задано <code>TELEGRAM_ALLOW_DEMO=1</code>.
            </p>
            <p className="doc__p">
              Внешние уведомления проходят через очередь в базе SQLite, поэтому переживают перезапуск и сбои сети. Один
              лот — одна запись: если лот совпал с несколькими поисками, сообщение уходит одно, а список поисков
              объединяется. Приоритет 1 получают подозрительные лоты, скидка от 20% и скор от 80; приоритет 2 — скидка
              от 10%; остальные — приоритет 3. Высокоприоритетные сигналы отправляются и попадают в дайджест первыми.
            </p>
            <div className="qgrid">
              <div className="qcard">
                <span className="mono-label">РЕЖИМ ДОСТАВКИ</span>
                <p>
                  «Сразу» — отдельное сообщение на каждый сигнал (не больше трёх за тик диспетчера). «Дайджест» — одно
                  сообщение раз в 15–1440 минут, до 10 сигналов в каждом; остальные ждут следующего выпуска.
                </p>
              </div>
              <div className="qcard">
                <span className="mono-label">ТИХИЕ ЧАСЫ</span>
                <p>
                  Очередь не отправляется в заданном интервале местного времени; если конец раньше начала, интервал
                  переходит через полночь (например, 23:00 → 08:00). После окончания тихих часов сигналы уходят
                  автоматически.
                </p>
              </div>
              <div className="qcard">
                <span className="mono-label">ПОРОГ СКИДКИ</span>
                <p>
                  Общий порог из «Настроек» отсекает лоты со скидкой ниже порога. В карточке поиска можно выключить
                  для него внешние уведомления и задать дополнительный порог. Подозрительные лоты порог обходят.
                </p>
              </div>
              <div className="qcard">
                <span className="mono-label">ПОВТОРЫ И ХРАНЕНИЕ</span>
                <p>
                  До 5 попыток; паузы между ними — 1, 5, 15 и 60 минут, но не меньше <code>Retry-After</code> от
                  Telegram (до 15 минут). При 429, 5xx и сетевых ошибках — повтор, при прочих 4xx — постоянная ошибка.
                  Неотправленное старше 24 часов помечается «устарело», отправленное хранится 14 дней, ошибки — 30 дней.
                </p>
              </div>
            </div>
            <p className="doc__p">
              В разделе «Настройки» есть кнопка тестовой отправки (не чаще раза в 30 секунд) и состояние канала:
              очередь, отправленные за 24 часа, ошибки и последняя ошибка Telegram. Если Telegram не настроен или
              выключатель снят, новые внешние уведомления не ставятся в очередь, а сигналы в пульте продолжают
              появляться.
            </p>
            <p className="doc__p">
              В настольном приложении Windows в «Настройках» есть секция «Настольное приложение». Фоновый режим включён
              по умолчанию (в том числе если файл настроек отсутствует или повреждён; явно сохранённый выключенный фон
              уважается): закрытие окна «×» и сворачивание «—» прячут пульт в системный трей, а ядро, опрос OLX.kz,
              query-поиски и отправка уведомлений продолжают работать. При первом скрытии показывается разовая
              подсказка; значок в трее открывает окно обратно и содержит пункт «Выход», который полностью завершает
              приложение (как и установка обновления). Автозапуск регистрирует запуск при входе в систему; если фоновый
              режим включён, при автозапуске пульт стартует скрытно в трей, иначе — с открытым окном. Выбор хранится в{" "}
              <code>%APPDATA%\SWEEP 24\desktop-settings.json</code> (там же внутренний флаг разовой подсказки) и не
              затрагивает базу и поиски.
            </p>
          </DocSection>

          <DocSection id="access" index="08 / ДОСТУП И СБОРКА" title="Публичная бета и нейтральная модель возможностей">
            <p className="doc__p">
              SWEEP (24) {APP_VERSION} распространяется как публичная бета: метка <BetaBadge size="sm" /> видна в пульте,
              на лендинге, в обучении и в окне «Статус работы». В бете открыты все реализованные возможности, а
              регистрация, обязательные коды и оплата не требуются.
            </p>
            <p className="doc__p">
              Внутри заложена нейтральная модель доступа <code>beta</code> / <code>free</code> / <code>pro</code> и
              реестр возможностей (контракт <code>shared/capabilities.ts</code>, маршрут <code>GET /api/access</code>).
              Она только описывает состав сборки: реализованные возможности, включая фоновую работу и трей, входят в
              базовый набор, а будущие расширенные режимы (облачный мониторинг, синхронизация, официальный бот, Mini
              App) помечены как запланированные и пока выключены в любом режиме. Оплаты, авторизации и принудительных
              ограничений в v0.7 нет.
            </p>
            <div className="doc__callout">
              <Check size={16} aria-hidden="true" />
              <div>
                <b>Ядро и окно разделены внутри.</b> Конвейер сбора (<code>startIngest</code> / <code>stopIngest</code>)
                можно останавливать и запускать отдельно от HTTP-ядра и базы. На этом разделении держится фоновый режим
                настольного приложения: фоновый режим включён по умолчанию, и при нём «×» и «—» прячут окно в трей (с
                разовой подсказкой при первом скрытии), а ядро, опрос OLX.kz и очередь уведомлений продолжают работать;
                если фон явно выключен, закрытие окна завершает приложение, как раньше. Явный пункт «Выход» в трее и
                установка обновления останавливают ядро и завершают процесс.
              </div>
            </div>
          </DocSection>
        </div>

        <aside className="doc__toc" aria-label="Содержание паспорта">
          <div className="doc__toc-inner">
            <span className="mono-label">СОДЕРЖАНИЕ</span>
            <nav className="doc__toc-nav">
              <a href="#doc-pipeline">
                <span className="mono">01</span> Принцип работы
              </a>
              <a href="#doc-valuation">
                <span className="mono">02</span> Оценка и вердикты
              </a>
              <a href="#doc-risk">
                <span className="mono">03</span> Риск-флаги
              </a>
              <a href="#doc-queries">
                <span className="mono">04</span> Поисковые запросы
              </a>
              <a href="#doc-limits">
                <span className="mono">05</span> Ограничения
              </a>
              <a href="#doc-status">
                <span className="mono">06</span> Статус и обновления
              </a>
              <a href="#doc-notifications">
                <span className="mono">07</span> Уведомления и фон
              </a>
              <a href="#doc-access">
                <span className="mono">08</span> Доступ и сборка
              </a>
            </nav>
            <div className="doc__toc-specs">
              <span className="mono-label">В КОРОБКЕ</span>
              <ul>
                <li>Источник: публичная JSON-лента OLX.kz</li>
                <li>Приложение: Electron (Windows x64)</li>
                <li>Бэкенд: Node.js + Fastify</li>
                <li>Хранилище: SQLite (встроенный)</li>
                <li>Фронтенд: React + Vite</li>
                <li>Алерты: Telegram Bot API</li>
                <li>Уведомления: очередь, приоритеты, тихие часы, дайджест, повторы, правила поисков</li>
                <li>Статус: публичная бета · все реализованные возможности открыты</li>
                <li>Доступ: нейтральная модель beta / free / pro и <code>GET /api/access</code></li>
                <li>Фон: трей и автозапуск в настольном приложении; фон включён по умолчанию, «×» и «—» прячут окно в трей с разовой подсказкой</li>
                <li>Интерфейс: обучение при первом запуске, поиск, фильтры и карточка лота</li>
                <li>Тесты: 287 проверок (22 файла: домен, ingest, API, query-watch, уведомления, сервер, возможности, диагностика и обновления, обновлятор и PowerShell-помощник)</li>
              </ul>
            </div>
            <Link to="/console/watchlists" className="doc__toc-cta">
              Попробовать поиск <ArrowUpRight size={14} aria-hidden="true" />
            </Link>
            <button type="button" className="doc__toc-cta doc__toc-cta--ghost" onClick={openOnboarding}>
              Пройти обучение заново <CircleHelp size={14} aria-hidden="true" />
            </button>
            {openStatus && (
              <button type="button" className="doc__toc-cta doc__toc-cta--ghost" onClick={openStatus}>
                Статус работы и обновления <Info size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
