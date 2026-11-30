import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { renderCertificateImage } from "@/lib/certificate-image";
import { CertificateCard } from "@/components/CertificateCard";
import { Motif } from "@/components/Motif";
import { Divider } from "@/components/Divider";
import { ServiceCatalogBrowser } from "@/components/ServiceCatalogBrowser";
import { BRANCHES, spaMenuPdfFor, type Branch } from "@/data/branches";
import type { CatalogGroup } from "@/data/serviceGroups";
import { useLanguage } from "@/i18n/LanguageContext";
import { translations } from "@/i18n/translations";
import { MIN_AMOUNT, designs, fixedAmounts, formatPrice } from "@/data/catalog";
import { FAQ_NUMBERS } from "@/data/faq";
import {
  parseServiceIds,
  selectedServices,
  selectionTotal,
  serializeServiceIds,
  toggleServiceId,
} from "@/data/selection";

type CertificateSearch = {
  /**
   * Услуги, отмеченные на /catalog или на главной, — id через запятую.
   * Сертификат может содержать несколько программ, стоимость складывается.
   */
  services?: string;
  /** «Сумма» или «услуга» — какой из двух вариантов открыть на шаге 1. */
  kind?: "amount" | "service";
  /** Номинал, выбранный в коммерческом блоке главной. */
  amount?: number;
  /** Город, выбранный на главной, — подставляем в форму заказа. */
  branch?: Branch;
};

export const Route = createFileRoute("/certificate")({
  validateSearch: (search: Record<string, unknown>): CertificateSearch => {
    const out: CertificateSearch = {};
    // `service` в единственном числе — прежний формат ссылок на одну услугу.
    // Продолжаем его понимать, чтобы старые ссылки и закладки не сломались.
    const rawServices =
      typeof search["services"] === "string"
        ? search["services"]
        : typeof search["service"] === "string"
          ? search["service"]
          : "";
    const ids = parseServiceIds(rawServices);
    if (ids.length > 0) out.services = serializeServiceIds(ids);
    if (search["kind"] === "amount" || search["kind"] === "service") out.kind = search["kind"];
    const amount = Number(search["amount"]);
    if (Number.isFinite(amount) && amount > 0) out.amount = amount;
    if (search["branch"] === "petropavlovsk" || search["branch"] === "kokshetau")
      out.branch = search["branch"];
    return out;
  },
  head: () => ({
    meta: [
      { title: "Оформить подарочный сертификат — Rai Thai Spa" },
      {
        name: "description",
        content:
          "Выберите сертификат Rai Thai Spa на услугу или на сумму, оформление и дизайн, данные получателя и оплатите онлайн. Сертификат выдаётся автоматически.",
      },
      { property: "og:title", content: "Оформить подарочный сертификат — Rai Thai Spa" },
      {
        property: "og:description",
        content:
          "Сертификат на тайский массаж или SPA-программу. Оформление за 2 минуты, мгновенная выдача.",
      },
    ],
  }),
  component: CertificateFlow,
});

/** Категория ошибки ApiPay (см. categorizeApipayErrorCode, src/lib/apipay.ts)
 *  -> ключ перевода. Сырой provider_error_code клиенту никогда не приходит —
 *  только эти безопасные категории (Блок 2.2: "если код ошибки понятен
 *  пользователю, например «Проверьте номер телефона»"). */
const ERROR_CATEGORY_KEY: Record<string, string> = {
  phone_not_registered: "cert.errPhoneNotRegistered",
  not_configured: "cert.errApipayNotConfigured",
  rate_limited: "cert.errRateLimited",
  validation: "cert.errPaymentValidation",
};
const payErrorMessage = (t: (path: string) => string, errorCategory?: string | null) =>
  t(errorCategory && ERROR_CATEGORY_KEY[errorCategory] ? ERROR_CATEGORY_KEY[errorCategory]! : "cert.errInvoiceCreateFailed");

type Kind = "service" | "amount";
/** 1 — выбор, 2 — оформление со сводкой, 3 — дизайн, 4 — оплата, 5 — готово.
 *  Порядок 2/3 поменян местами 2026-08-22 — сверка с layan.kz вживую
 *  подтвердила, что там данные получателя заполняются раньше выбора
 *  дизайна (см. отчёт задачи), у нас было наоборот. */
type Step = 1 | 2 | 3 | 4 | 5;
/** Арка на бланке маленькая — длинный текст туда физически не влезает. */
const MESSAGE_MAX_LENGTH = 140;
type InvoicePhase = "choose" | "creating" | "awaiting" | "paid" | "error" | "timeout";

// ── Персистентность черновика заказа (СТРОГАЯ ЗАДАЧА 2026-09-03) ─────────
// Случайное обновление страницы посреди оформления раньше сбрасывало всё —
// сохраняем состояние мастера в localStorage на каждое изменение и
// восстанавливаем при заходе. Только данные самого заказа (услуги/сумма,
// получатель, текст, дизайн, id уже созданного счёта для дальнейшей
// проверки статуса) — никаких платёжных токенов/секретов тут никогда не
// было и не появится, только то, что и так вводит сам пользователь в форме.
const DRAFT_STORAGE_KEY = "raithai-certificate-draft-v1";
/** Разумный срок жизни черновика — несколько часов, дальше не восстанавливаем. */
const DRAFT_MAX_AGE_MS = 4 * 60 * 60 * 1000;

type CertificateDraft = {
  savedAt: number;
  step: Step;
  kind: Kind;
  groupId: CatalogGroup;
  serviceIds: string[];
  extraServiceIds: string[];
  amount: number;
  customAmount: string;
  amountPicked: boolean;
  lastChoice: "city" | "amount" | null;
  branch: Branch | null;
  designId: string;
  buyerFirstName: string;
  buyerLastName: string;
  buyerPhone: string;
  buyerEmail: string;
  forSelf: boolean;
  recipientFirstName: string;
  recipientLastName: string;
  message: string;
  consentAccepted: boolean;
  payPhone: string;
  reservedCertificateNumber: string | null;
  previewIssuedAt: string | null;
  certificateNumber: string | null;
  certificateIssuedAt: string | null;
  invoicePhase: InvoicePhase;
  invoiceId: string | null;
};

/** Черновик уже неактуален — либо истёк срок, либо заказ был доведён до
 *  конца (шаг 5 очищает хранилище сам, это просто защита на случай, если
 *  очистка почему-то не сработала). */
function loadCertificateDraft(): CertificateDraft | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CertificateDraft>;
    if (!parsed.savedAt || Date.now() - parsed.savedAt > DRAFT_MAX_AGE_MS || parsed.step === 5) {
      window.localStorage.removeItem(DRAFT_STORAGE_KEY);
      return null;
    }
    return parsed as CertificateDraft;
  } catch {
    return null;
  }
}

function clearCertificateDraft() {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    // localStorage недоступен (приватный режим и т.п.) — не критично.
  }
}

function CertificateFlow() {
  const { t, lang } = useLanguage();
  // Прогреваем кэш браузера картинками всех трёх дизайнов (по 400 КБ) заранее —
  // с первых шагов оформления: к выбору дизайна и к сборке итогового файла они
  // уже загружены, даже если связь на телефоне слабая.
  useEffect(() => {
    for (const d of designs) new Image().src = d.photo;
  }, []);
  const {
    services: presetServices,
    kind: presetKind,
    amount: presetAmount,
    branch: presetBranch,
  } = Route.useSearch();
  // Пришли с /catalog или из коммерческого блока главной — открываем шаг 1
  // сразу на нужном варианте и с отмеченными услугами либо номиналом.
  const presetIds = parseServiceIds(presetServices);
  const presetFirst = selectedServices(presetIds)[0] ?? null;
  const steps = translations[lang].cert.steps;
  // Пришли с готовым выбором («Подарить» под сводкой) — пропускаем только
  // экран выбора услуги/суммы (шаг 1), а не весь путь целиком. Шаг 2
  // (данные покупателя/получателя, после правки 2026-08-22) пользователь
  // должен увидеть всегда — раньше здесь стояло `? 3 : 1`, и так как почти
  // все ссылки на сайте уже несут предвыбор (из hero, каталога, карточек
  // услуг), следующий за выбором шаг фактически никогда не показывался.
  const hasPreset = Boolean(presetIds.length > 0 || presetAmount);
  const [step, setStep] = useState<Step>(hasPreset ? 2 : 1);
  // Пользователь зашёл в каталог (шаг 1) не с нуля, а через «Выбрать
  // доп.услуги» с шага 2 — показываем плавающую кнопку возврата и не даём
  // обычным кнопкам шага 1 затереть kind/serviceIds уже начатого заказа.
  // Объявлено здесь (выше остальных состояний шага 1), т.к. нужно уже в
  // эффекте скролла ниже.
  const [addingExtraServices, setAddingExtraServices] = useState(false);

  /**
   * Переключение шага (next/back) — это setStep, а не переход по роуту, URL
   * не меняется. Встроенный scrollRestoration роутера тут ни при чём: он
   * реагирует только на навигацию между страницами (там всё уже работает
   * штатно), а между шагами скролл раньше оставался как есть. Из-за этого
   * при переходе с длинного шага 1 (полный список услуг) на короткий шаг 2/3
   * браузер зажимал scrollY у нижней границы новой, более короткой страницы —
   * пользователя визуально бросало к футеру/FAQ, а не к началу формы.
   */
  useEffect(() => {
    // Заход в каталог через «Выбрать доп.услуги» (шаг 2 -> шаг 1) — не в
    // самый верх страницы (там блок город/сумма, уже выбранный и тут не
    // нужный), а сразу к разделу «КАТЕГОРИИ» — та же точка, куда ведёт
    // «Далее» на обычном шаге 1 при выборе города (см. handleStep1Next).
    if (step === 1 && addingExtraServices) {
      document.getElementById("categories-block")?.scrollIntoView();
      return;
    }
    window.scrollTo(0, 0);
  }, [step, addingExtraServices]);
  // Пришли с конкретной услугой (?services=) — сразу «service», иначе
  // амаунт по умолчанию; клик по каталогу/сумме на шаге 1 ниже переключает
  // явно (см. кнопки «Подарить»/«Далее»), а не наоборот.
  const [kind, setKind] = useState<Kind>(presetKind ?? (presetIds.length > 0 ? "service" : "amount"));
  const [groupId, setGroupId] = useState<CatalogGroup>(presetFirst?.group ?? "massage");
  const [serviceIds, setServiceIds] = useState<string[]>(presetIds);
  // Доп.услуги, добавленные к уже оформляемому сертификату «на сумму»
  // (кнопка «Выбрать доп.услуги» на шаге 2) — отдельный список, а не тот же
  // serviceIds: тот привязан к режиму «на услугу» и его логику трогать не
  // нужно. Для режима «на услугу» доп.услуги добавляются прямо в serviceIds
  // (см. onToggle каталога ниже) — там расчёт суммы и так уже поддерживает
  // несколько позиций, отдельного списка не требуется.
  const [extraServiceIds, setExtraServiceIds] = useState<string[]>([]);
  const [amount, setAmount] = useState<number>(presetAmount ?? fixedAmounts[0]!);
  const [customAmount, setCustomAmount] = useState("");
  // Активирует собственную кнопку «Далее» под панелью суммы (см. JSX шага 1)
  // только после явного выбора — открытие панели/дефолтный fixedAmounts[0]
  // сами по себе выбором не считаются (тот же принцип и баг, что уже
  // исправляли в OffersSection, см. src/components/OffersSection.tsx).
  const [amountPicked, setAmountPicked] = useState(false);
  // Аккордеон «Указать сумму» (правка 2026-08-22, возврат на отдельную
  // страницу покупки: город/сумма + каталог снова один непрерывный экран,
  // как уже было реализовано в OffersSection.tsx, — карточка суммы того же
  // компактного размера, что «Петропавловск»/«Кокшетау», пока не раскрыта).
  const [amountOpen, setAmountOpen] = useState(false);
  // Единственная кнопка «Далее» под рядом город/город/сумма ведёт по одному
  // из двух сценариев — город (докрутка к каталогу) или сумма (в
  // оформление) — по тому, что выбрано последним (правка 2026-08-22:
  // эталонная версия этого блока, коммит 755712e, до разделения на 2
  // страницы — восстановлена как есть, 1-в-1, вместо пересборки).
  const [lastChoice, setLastChoice] = useState<"city" | "amount" | null>(null);
  const [designId, setDesignId] = useState(designs[0]!.id);
  const [buyerFirstName, setBuyerFirstName] = useState("");
  const [buyerLastName, setBuyerLastName] = useState("");
  const [buyerPhone, setBuyerPhone] = useState("");
  const [buyerEmail, setBuyerEmail] = useState("");
  const [forSelf, setForSelf] = useState(false);
  const [recipientFirstName, setRecipientFirstName] = useState("");
  const [recipientLastName, setRecipientLastName] = useState("");
  const [message, setMessage] = useState("");
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  // ── Оплата (ApiPay.kz, Kaspi Pay) — шаг 4 ─────────────────────────────
  // Способ оплаты по QR убран (СТРОГАЯ ЗАДАЧА 2026-09-03) — остался только
  // push-запрос по номеру телефона, поэтому канал больше не выбирается
  // пользователем и не хранится в состоянии. (InvoicePhase — теперь на
  // уровне модуля, см. выше, нужен и хранилищу черновика.)
  const PAY_PHONE_RE = /^8\d{10}$/;
  // Предзаполняем из buyerPhone (шаг 2), только если он уже похож на нужный
  // формат — иначе пусто, поле обязательно проверяется отдельно (Блок 2.2).
  const [payPhone, setPayPhone] = useState("");
  // Предзаполняем из buyerPhone (шаг 2) при входе на шаг 4, только если поле
  // ещё пустое — buyerPhone на момент монтирования компонента (шаг 1) всегда
  // пуст, так что делать это в инициализаторе useState бессмысленно.
  useEffect(() => {
    if (step !== 4 || payPhone) return;
    const digits = buyerPhone.replace(/\D/g, "");
    // "+7 700 545 8008" -> 11 цифр "77005458008" (код страны "7") -> Kaspi
    // хочет "8" вместо "7"; "700 545 8008" без кода страны -> 10 цифр,
    // просто добавляем "8" спереди.
    const normalized =
      digits.length === 11 && digits.startsWith("7")
        ? `8${digits.slice(1)}`
        : digits.length === 10
          ? `8${digits}`
          : digits;
    if (PAY_PHONE_RE.test(normalized)) setPayPhone(normalized);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);
  const [invoicePhase, setInvoicePhase] = useState<InvoicePhase>("choose");
  const [invoiceData, setInvoiceData] = useState<{
    id: string;
    qrCode: string | null;
    payUrl: string | null;
  } | null>(null);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);

  const design = designs.find((d) => d.id === designId)!;
  const chosen = selectedServices(serviceIds);
  // Доп.услуги поверх сертификата «на сумму» — сумма и услуги хранятся
  // раздельно (номинал остаётся номиналом), но складываются в общий итог.
  const extraChosen = selectedServices(extraServiceIds);
  const extraTotal = selectionTotal(extraServiceIds);
  const effectiveAmount = customAmount ? Number(customAmount) : amount;
  // БАГФИКС (Блок 3 задачи «доп.услуги не добавляются»): раньше при
  // kind === "service" доп.услуги (extraServiceIds/extraTotal) вообще не
  // учитывались ни в сумме, ни в списке — учитывались только в ветке
  // kind === "amount". Теперь extraTotal прибавляется всегда, независимо
  // от того, с чего начался сертификат — с суммы или с конкретной услуги.
  const total =
    (kind === "service" ? selectionTotal(serviceIds) : effectiveAmount) + extraTotal;
  // На бланке сертификата состав печатается списком названий. Для «на
  // услугу» — сначала первоначально выбранные, затем добавленные через
  // доп.услуги (тот же баг: extraChosen раньше не подмешивался в этой
  // ветке). Для «на сумму» без доп.услуг — одной строкой с номиналом; если
  // добавили доп.услуги — номинал первой строкой списка (Блок 2, «хранить
  // раздельно»), дальше добавленные услуги.
  const cardItems =
    kind === "service"
      ? chosen.length > 0 || extraChosen.length > 0
        ? [
            ...chosen.map((s) => t(`services.${s.id}.name`)),
            ...extraChosen.map((s) => t(`services.${s.id}.name`)),
          ]
        : undefined
      : extraChosen.length > 0
        ? [
            t("cert.nominalLineLabel", { amount: formatPrice(effectiveAmount) }),
            ...extraChosen.map((s) => t(`services.${s.id}.name`)),
          ]
        : undefined;
  const valueLabel = formatPrice(total || 0);
  // Полные данные заказа (получатель, сумма/услуги, поздравление, номер,
  // дата) на самой картинке сертификата — только на шаге 5, после
  // подтверждённой оплаты и клика "Я оплатил" (СТРОГАЯ ЗАДАЧА 2026-09-03:
  // до этого момента превью — только картинка дизайна, её не должно быть
  // возможно скриншотнуть с реальными персональными данными). До шага 5
  // (aside на шагах 3-4, карточки выбора дизайна на шаге 3) показываем
  // design-картинку без текстового наложения вообще.
  const revealCertificateData = step === 5;
  const buyerFullName = `${buyerFirstName} ${buyerLastName}`.trim();
  // «Покупаю для себя» — получатель и отправитель берутся из данных покупателя.
  const recipientFullName = (
    forSelf ? buyerFullName : `${recipientFirstName} ${recipientLastName}`.trim()
  ).trim();
  // Город — реальный выбор на шаге 1 (см. JSX ниже), а не только пресет из
  // ссылки. Раньше это был декоративный выбор на главной (OffersSection),
  // никогда не долетавший до /certificate (тамошняя кнопка «Далее» не
  // передавала branch) — теперь выбирается прямо тут, на этой странице, и
  // реально попадает в итоговые данные (строка «Филиал», карточка
  // сертификата, запись в БД). Если пользователь попал сюда прямой ссылкой
  // с ?branch=, подставляем его; иначе — не выбран, пока не кликнут.
  const [branch, setBranch] = useState<Branch | null>(presetBranch ?? null);
  const branchInfo = branch ? BRANCHES.find((b) => b.id === branch) : undefined;
  const branchLabel = branchInfo ? t(branchInfo.labelKey) : t("cert.branchNotChosen");

  // Эталонная логика единой кнопки «Далее» на шаге 1 (коммит 755712e) —
  // город выбран → докрутка к каталогу; сумма выбрана и была последней →
  // переход в оформление; и то, и другое — побеждает то, что выбрано
  // последним (lastChoice), а не «город всегда/сумма всегда».
  // Город обязателен для любого сертификата, в том числе «на сумму»: без него
  // «Далее» не включается (правка владельца 2026-11-13). Выбранная сумма
  // больше не сбрасывает город и наоборот — сумма просто выбирает, куда
  // ведёт «Далее» (оформление или каталог услуг).
  const canGoCity1 = branch !== null;
  const canGoAmount1 = amountPicked && canGoCity1;
  const canProceedStep1 = canGoCity1;
  const targetIsAmountStep1 = canGoAmount1;
  const handleStep1Next = () => {
    if (!canProceedStep1) return;
    if (targetIsAmountStep1) {
      setErrors([]);
      // В режиме «Выбрать доп.услуги» (addingExtraServices) сюда попадают,
      // только если случайно тронули блок город/сумма — kind уже начатого
      // заказа трогать не нужно, просто вернуться на шаг 2.
      if (!addingExtraServices) setKind("amount");
      setStep(2);
      return;
    }
    document.getElementById("categories-block")?.scrollIntoView({ behavior: "smooth" });
  };

  // Issued only once payment is confirmed (see the polling effect below), not on page load.
  const [certificateNumber, setCertificateNumber] = useState<string | null>(null);
  // Номер сертификата RT0001+ (СТРОГАЯ ЗАДАЧА 2026-08-26): резервируется
  // реальным серверным счётчиком (Postgres sequence в Supabase, см.
  // POST /api/certificates/reserve-number и миграцию 20260826000000) при
  // входе на шаг «Дизайн» (см. useEffect ниже, у formatIssuedDate) — не
  // раньше, чтобы не тратить номер на сессии, которые до выбора дизайна не
  // дошли. Это уже НАСТОЯЩИЙ, финальный номер (не временный клиентский код,
  // как было раньше до этой правки) — при оплате (startPayment ниже) он
  // передаётся на сервер и используется как есть, без повторной генерации.
  // certificateNumber (после реального подтверждения оплаты) остаётся в
  // приоритете в JSX ниже (certificateNumber ?? reservedCertificateNumber)
  // чисто для единой логики отображения — по факту это всегда одно и то же
  // значение.
  const [reservedCertificateNumber, setReservedCertificateNumber] = useState<string | null>(null);
  const reserveCertificateNumber = async () => {
    try {
      const response = await fetch("/api/certificates/reserve-number", { method: "POST" });
      const data = (await response.json()) as { certificateNumber?: string };
      if (response.ok && data.certificateNumber) setReservedCertificateNumber(data.certificateNumber);
    } catch {
      // Не критично — если резерв не удался (сеть и т.п.), номер на превью
      // просто не покажется; при оплате сервер зарезервирует его сам как
      // резервный вариант (см. certificateNumber?: в create.ts).
    }
  };

  // Дата выдачи (СТРОГАЯ ЗАДАЧА про дату выдачи, 2026-08-25): реальная —
  // из created_at записи в Supabase, которую сервер отдаёт вместе с
  // certificateNumber при оплате (см. data.createdAt выше). До оплаты, на
  // превью — дата "сегодня" на клиенте (в отличие от номера выше, реальной
  // записи в БД для сертификата ещё не существует на шаге дизайна — только
  // зарезервированный номер, без строки в certificates, — поэтому у даты
  // настоящего значения взять неоткуда до самой оплаты).
  const [certificateIssuedAt, setCertificateIssuedAt] = useState<string | null>(null);
  const [previewIssuedAt, setPreviewIssuedAt] = useState<string | null>(null);
  const formatIssuedDate = (input: string | Date) => {
    const d = typeof input === "string" ? new Date(input) : input;
    const day = String(d.getDate()).padStart(2, "0");
    const month = String(d.getMonth() + 1).padStart(2, "0");
    return `${day}.${month}.${d.getFullYear()}`;
  };

  // Восстановление черновика заказа из localStorage (СТРОГАЯ ЗАДАЧА
  // 2026-09-03, "обновил страницу посреди оформления — всё пропало") —
  // выполняется один раз при заходе, ДО остальных эффектов ниже (порядок
  // объявления — React выполняет эффекты одного рендера по порядку). Через
  // setState, а не через ленивые инициализаторы useState выше — та же
  // причина, что и у admin-панели/других SSR-страниц проекта: серверный
  // рендер не видит localStorage вообще, и если завязать на него сам
  // начальный state, клиентская гидратация разойдётся с серверной разметкой.
  //
  // Оплата — отдельная забота: сохранённый invoicePhase НЕ считается
  // истиной сам по себе (мало ли — вкладку закрыли ровно в момент, когда
  // оплата уже подтвердилась, а localStorage ещё не в курсе, или наоборот).
  // Если в черновике есть id уже созданного счёта — перепроверяем реальный
  // payment_status у бэкенда прямо тут, и уже по СВЕЖЕМУ ответу решаем,
  // "paid"/"error" сразу показать или отдать штатному поллингу ниже
  // (invoicePhase: "awaiting" + та же invoiceData — он подхватит сам).
  const draftRestoredRef = useRef(false);
  useEffect(() => {
    if (draftRestoredRef.current) return;
    draftRestoredRef.current = true;
    const draft = loadCertificateDraft();
    if (!draft) return;

    // Черновик, сохранённый до того, как город стал обязательным, мог дойти
    // до дизайна/оплаты без филиала — возвращаем на шаг «Оформление», где
    // город выбирается. Уже созданный счёт (invoiceId) не трогаем.
    setStep(
      draft.branch === null && !draft.invoiceId && (draft.step === 3 || draft.step === 4)
        ? 2
        : draft.step,
    );
    setKind(draft.kind);
    setGroupId(draft.groupId);
    setServiceIds(draft.serviceIds);
    setExtraServiceIds(draft.extraServiceIds);
    setAmount(draft.amount);
    setCustomAmount(draft.customAmount);
    setAmountPicked(draft.amountPicked);
    setLastChoice(draft.lastChoice);
    setBranch(draft.branch);
    setDesignId(draft.designId);
    setBuyerFirstName(draft.buyerFirstName);
    setBuyerLastName(draft.buyerLastName);
    setBuyerPhone(draft.buyerPhone);
    setBuyerEmail(draft.buyerEmail);
    setForSelf(draft.forSelf);
    setRecipientFirstName(draft.recipientFirstName);
    setRecipientLastName(draft.recipientLastName);
    setMessage(draft.message);
    setConsentAccepted(draft.consentAccepted);
    setPayPhone(draft.payPhone);
    setReservedCertificateNumber(draft.reservedCertificateNumber);
    setPreviewIssuedAt(draft.previewIssuedAt);
    setCertificateNumber(draft.certificateNumber);
    setCertificateIssuedAt(draft.certificateIssuedAt);

    if (draft.invoiceId) {
      setInvoiceData({ id: draft.invoiceId, qrCode: null, payUrl: null });
      void (async () => {
        try {
          const res = await fetch(`/api/certificates/status/${draft.invoiceId}`);
          if (res.ok) {
            const data = (await res.json()) as { paymentStatus: string; errorCategory?: string };
            if (data.paymentStatus === "paid") {
              setInvoicePhase("paid");
              setStep(5);
              return;
            }
            if (data.paymentStatus === "failed") {
              setInvoiceError(payErrorMessage(t, data.errorCategory));
              setInvoicePhase("error");
              return;
            }
          }
          // pending/processing или сбой самого запроса статуса — не беда,
          // штатный поллинг ниже подхватит с той же invoiceData на первом
          // же тике (он сразу проверяет один раз при входе в "awaiting",
          // см. эффект поллинга).
          setInvoicePhase("awaiting");
        } catch {
          setInvoicePhase("awaiting");
        }
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Сохранение черновика — на каждое изменение любого из полей заказа.
  // Шаг 5 (сертификат получен) — черновик больше не нужен, чистим сразу,
  // а не оставляем висеть до истечения срока.
  useEffect(() => {
    if (step === 5) {
      clearCertificateDraft();
      return;
    }
    if (typeof window === "undefined") return;
    const draft: CertificateDraft = {
      savedAt: Date.now(),
      step,
      kind,
      groupId,
      serviceIds,
      extraServiceIds,
      amount,
      customAmount,
      amountPicked,
      lastChoice,
      branch,
      designId,
      buyerFirstName,
      buyerLastName,
      buyerPhone,
      buyerEmail,
      forSelf,
      recipientFirstName,
      recipientLastName,
      message,
      consentAccepted,
      payPhone,
      reservedCertificateNumber,
      previewIssuedAt,
      certificateNumber,
      certificateIssuedAt,
      invoicePhase,
      invoiceId: invoiceData?.id ?? null,
    };
    try {
      window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
    } catch {
      // Приватный режим браузера и т.п. — не критично, просто не сохранится.
    }
  }, [
    step,
    kind,
    groupId,
    serviceIds,
    extraServiceIds,
    amount,
    customAmount,
    amountPicked,
    lastChoice,
    branch,
    designId,
    buyerFirstName,
    buyerLastName,
    buyerPhone,
    buyerEmail,
    forSelf,
    recipientFirstName,
    recipientLastName,
    message,
    consentAccepted,
    payPhone,
    reservedCertificateNumber,
    previewIssuedAt,
    certificateNumber,
    certificateIssuedAt,
    invoicePhase,
    invoiceData,
  ]);

  // Багфикс (2026-08-26, жалоба владельца — "дата выдачи и номер не
  // рендерятся при оплате"): резервирование раньше висело на явном клике по
  // карточке дизайна на шаге 3 — но designId уже проинициализирован
  // дефолтным дизайном (designs[0], см. useState выше), карточка на экране
  // и так выглядит выбранной, и живая проверка подтвердила: реальный
  // маршрут "заполнить шаг 2 → Далее → сразу ОПЛАТИТЬ, ни разу не кликнув
  // по уже подсвеченной карточке" — не край. случай, а самый естественный
  // путь пользователя. Итог — reservedCertificateNumber/previewIssuedAt
  // оставались null до самого шага 4 (экран "Оплата"), превью сертификата
  // (aside и в шаге 3) показывало пустые дату и номер до подтверждения
  // оплаты. Резервируем при входе на шаг 3 (сам факт, что пользователь сюда
  // дошёл — уже сильный сигнал продолжения, ничего не выбирая явно) — эффект
  // выполняется один раз за сессию (гвард reservedCertificateNumber).
  useEffect(() => {
    if (step !== 3 || reservedCertificateNumber) return;
    void reserveCertificateNumber();
    setPreviewIssuedAt(formatIssuedDate(new Date()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  // Карточка сертификата на шаге 5 — узел, с которого рендерим PNG для
  // скачивания на телефон и для «Отправить в WhatsApp» (тот же файл, чтобы
  // не собирать картинку дважды по-разному).
  const certificateCardRef = useRef<HTMLDivElement>(null);
  const [preparingImage, setPreparingImage] = useState<"download" | "whatsapp" | null>(null);

  const certificateFileName = `raithai-sertifikat-${certificateNumber ?? "spa"}.png`;

  /**
   * pixelRatio: 2 — карточка компактная (461×818 у.е.), без масштабирования
   * картинка получалась бы слишком мелкой для печати/шаринга. cacheBust
   * нужен, т.к. фон дизайна — imported-ассет с хэшем в имени, без него
   * html-to-image иногда кэширует старый кадр между разными дизайнами.
   *
   * Результат кэшируется в промисе (БАГ "на iPhone просто открывается
   * картинка, не сохраняется", жалоба клиентов 2026-11-14): html-to-image
   * пытается встроить шрифты и на кросс-доменный Google Fonts реально ходит
   * в сеть за CSS и каждым файлом шрифта — это может занять заметное время.
   * navigator.share() с файлами на iOS Safari работает только внутри «живого»
   * пользовательского жеста: если между тапом по кнопке и самим share()
   * проходит слишком много асинхронной работы, активация жеста протухает, и
   * код проваливается в запасной `<a download>`, который на iOS Safari для
   * data:-URL не скачивает файл, а просто открывает картинку. Рендерим PNG
   * один раз и переиспользуем — первый вызов уходит из attemptAutoDownload
   * сразу по входу на шаг 5 (см. ниже), ещё до клика, так что к моменту
   * реального тапа по кнопке картинка почти наверняка уже готова.
   */
  const renderedPngRef = useRef<Promise<string> | null>(null);
  const renderCertificatePng = () => {
    if (renderedPngRef.current) return renderedPngRef.current;
    if (!certificateCardRef.current) return Promise.resolve(null);
    // renderCertificateImage (src/lib/certificate-image.ts): ждёт загрузку
    // дизайна, не качает его заново мимо кэша, при сбое пробует ещё раз.
    const p = renderCertificateImage(certificateCardRef.current).catch((err) => {
      renderedPngRef.current = null;
      throw err;
    });
    renderedPngRef.current = p;
    return p;
  };

  /**
   * Автоматическая попытка скачивания сразу по факту подтверждённой оплаты
   * (СТРОГАЯ ЗАДАЧА про автоскачивание) — без пользовательского жеста, поэтому
   * не через navigator.share() (Web Share по спеке требует живой клик, без
   * него браузер тихо отклоняет вызов, см. saveCertificateToGallery) — только
   * прямая ссылка на blob. target="_blank" — подстраховка: если браузер
   * (в первую очередь iOS Safari, см. историю бага у saveCertificateToGallery)
   * всё равно не воспримет download и решит просто открыть картинку, это
   * откроется в новой вкладке, а не заменит текущую страницу сертификата.
   * Best-effort и без сообщений об ошибке пользователю — если не сработает,
   * кнопка «Скачать сертификат» ниже остаётся рабочим способом получить файл.
   */
  const attemptAutoDownload = async () => {
    try {
      const dataUrl = await renderCertificatePng();
      if (!dataUrl) return;
      const blob = await (await fetch(dataUrl)).blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = certificateFileName;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
    } catch (err) {
      console.error("Auto-download attempt failed (non-fatal, manual button still works):", err);
    }
  };

  // Тост "Сохранено в галерее" — kind хранит текст, visible двигает
  // opacity/translate отдельно, чтобы был плавный exit-transition, а не
  // мгновенное исчезновение вместе с размонтированием (см. JSX на шаге 5).
  const [galleryToastKind, setGalleryToastKind] = useState<"saved" | "manual" | null>(null);
  const [galleryToastVisible, setGalleryToastVisible] = useState(false);
  useEffect(() => {
    if (!galleryToastVisible) return;
    const id = setTimeout(() => setGalleryToastVisible(false), 2500);
    return () => clearTimeout(id);
  }, [galleryToastVisible]);
  useEffect(() => {
    if (galleryToastVisible || !galleryToastKind) return;
    const id = setTimeout(() => setGalleryToastKind(null), 300);
    return () => clearTimeout(id);
  }, [galleryToastVisible, galleryToastKind]);

  /**
   * Сохранение в галерею (СТРОГАЯ ЗАДАЧА про "выброс из приложения после
   * оплаты", 2026-08-30): раньше это был чистый `<a download>` на
   * data:-URL — на iOS Safari download-атрибут для data: ненадёжен, чаще
   * всего Safari просто открывает картинку вместо сохранения (без единой
   * JS-ошибки — клик формально "срабатывает"), на Android файл уходит в
   * Загрузки, а не в Галерею. Основной путь теперь — Web Share API с
   * файлом: и iOS, и Android показывают системный лист "Поделиться", в
   * котором у изображений есть "Сохранить в Фото/Галерею" — это
   * единственный способ реально положить файл в галерею с веб-страницы.
   * `<a download>` остаётся только как запасной путь для десктопа, где
   * файлового Web Share нет вообще.
   *
   * Запускается после реального клика по кнопке «Получить сертификат» (см.
   * invoicePhase: "paid" — она появляется только когда бэкенд подтвердил
   * оплату, см. useEffect поллинга выше) — этот клик и есть тот самый живой
   * пользовательский жест, без которого navigator.share() по спеке
   * браузеров может отклонить вызов без открытия системного листа вообще.
   * Раньше сохранение запускалось само по себе сразу при показе шага 5 (шаг
   * 5 открывался из setInterval-поллинга — без единого клика), из-за чего
   * жеста не было и Web Share мог тихо не сработать; теперь он гарантирован
   * архитектурой шага «Получить сертификат», отдельный auto-режим без
   * жеста больше не нужен.
   *
   * Реальный сбой самого navigator.share() (не AbortError — пользователь
   * ничего не отменял, шаринг просто не получился) не должен оставлять
   * пользователя ни с чем: пробуем `<a download>` тем же файлом как резерв,
   * прежде чем показать какое-либо сообщение. Тост "manual" в этом случае
   * означает не "нажмите кнопку ещё раз", а "файл скачан, сохраните его в
   * галерею вручную".
   */
  const saveCertificateToGallery = async () => {
    setPreparingImage("download");
    try {
      const dataUrl = await renderCertificatePng();
      if (!dataUrl) return;
      const blob = await (await fetch(dataUrl)).blob();
      const file = new File([blob], certificateFileName, { type: "image/png" });

      if (navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share({ files: [file] });
          setGalleryToastKind("saved");
          setGalleryToastVisible(true);
          return;
        } catch (shareErr) {
          // AbortError — пользователь сам закрыл системный лист, ничего не скачиваем взамен.
          if (shareErr instanceof Error && shareErr.name === "AbortError") return;
          // Настоящий сбой шаринга — не сдаёмся, пробуем download ниже.
        }
      }

      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = certificateFileName;
      a.click();
      setGalleryToastKind("manual");
      setGalleryToastVisible(true);
    } catch (err) {
      console.error("Failed to save certificate image:", err);
      setErrors([t("cert.errImageFailed")]);
    } finally {
      setPreparingImage(null);
    }
  };

  // Один раз при переходе на шаг 5 — гвард через ref, чтобы не сработать
  // повторно на случайный ре-рендер, пока step остаётся равным 5. Шаг 5
  // открывается автоматически сразу по факту подтверждённой оплаты (см.
  // поллинг и восстановление черновика ниже), без клика — поэтому здесь
  // best-effort attemptAutoDownload() (без Web Share, ему нужен жест), а не
  // saveCertificateToGallery(); та же saveCertificateToGallery используется
  // кнопкой «Скачать сертификат» ниже — она вызывается по-настоящему живым
  // кликом и остаётся основным надёжным способом получить файл.
  const autoSaveAttempted = useRef(false);
  useEffect(() => {
    if (step !== 5 || autoSaveAttempted.current) return;
    autoSaveAttempted.current = true;
    void attemptAutoDownload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  /**
   * Веб-версии WhatsApp (в отличие от мобильного приложения) нельзя передать
   * готовый файл через wa.me-ссылку — там принимается только текст. Поэтому
   * поведение по устройствам разное:
   *  - Есть Web Share API с поддержкой файлов (большинство мобильных
   *    браузеров, включая мобильный Safari/Chrome) — открывается системный
   *    шаринг, где WhatsApp обычно есть в списке получателей, картинка
   *    уходит как вложение.
   *  - Нет поддержки файлового Web Share (десктоп) — картинка скачивается
   *    на диск, а следом открывается wa.me с текстом-подсказкой, чтобы
   *    пользователь сам прикрепил уже скачанный файл в чате.
   */
  const shareCertificateToWhatsApp = async () => {
    setPreparingImage("whatsapp");
    try {
      const dataUrl = await renderCertificatePng();
      if (!dataUrl) return;
      const blob = await (await fetch(dataUrl)).blob();
      const file = new File([blob], certificateFileName, { type: "image/png" });

      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], text: t("cert.whatsappShareText") });
        return;
      }

      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = certificateFileName;
      a.click();
      window.open(
        `https://wa.me/?text=${encodeURIComponent(t("cert.whatsappShareText"))}`,
        "_blank",
        "noopener,noreferrer",
      );
    } catch (err) {
      // AbortError — пользователь сам закрыл системное окно шаринга, это не ошибка.
      if (err instanceof Error && err.name === "AbortError") return;
      console.error("Failed to share certificate:", err);
      setErrors([t("cert.errImageFailed")]);
    } finally {
      setPreparingImage(null);
    }
  };

  const validateStep1 = () => {
    if (kind === "service" && chosen.length === 0) return [t("cert.errServiceRequired")];
    // Доп. защита (Блок 2.2 отчёта о баге "0 ₸"): даже если по каким-то
    // причинам chosen.length > 0, а total всё равно не посчитался (не
    // должно происходить после фикса корня бага, но это последний рубеж
    // перед оплатой) — не пускаем дальше ни при kind "service", ни "amount".
    if (!total || total <= 0) return [t("cert.errMinAmount", { amount: formatPrice(MIN_AMOUNT) })];
    if (kind === "amount" && total < MIN_AMOUNT)
      return [t("cert.errMinAmount", { amount: formatPrice(MIN_AMOUNT) })];
    // ApiPay принимает только целые тенге (amount_must_be_whole_tenge) — тот
    // же рубеж, что и в handleStep1Next для поля «Своя сумма» (см. его
    // комментарий), продублирован здесь на случай другого пути к шагу 1.
    if (!Number.isInteger(total)) return [t("cert.errAmountNotWhole")];
    return [];
  };

  const validateStep3 = () => {
    const e: string[] = [];
    if (!buyerFirstName.trim()) e.push(t("cert.errBuyerNameRequired"));
    if (!buyerLastName.trim()) e.push(t("cert.errBuyerLastNameRequired"));
    if (!/^[+()\d\s-]{10,}$/.test(buyerPhone)) e.push(t("cert.errBuyerPhoneRequired"));
    // E-mail необязателен (правка владельца 2026-08-23, подтверждена
    // повторно 2026-08-25) — проверяем формат, только если поле вообще
    // заполнено; пустое поле проходит без ошибки.
    if (buyerEmail.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(buyerEmail))
      e.push(t("cert.errBuyerEmailRequired"));
    if (!branch) e.push(t("cert.errBranchRequired"));
    if (!forSelf) {
      if (!recipientFirstName.trim()) e.push(t("cert.errRecipientRequired"));
      // Фамилия получателя снова обязательна (правка владельца 2026-08-25,
      // отменяет решение от 2026-08-21).
      if (!recipientLastName.trim()) e.push(t("cert.errRecipientLastNameRequired"));
    }
    return e;
  };

  const validateStep4 = () => {
    const e: string[] = [];
    // Последний рубеж перед реальным созданием платежа (Блок 2.2 отчёта о
    // баге "0 ₸") — если сумма всё же оказалась 0/отрицательной, оплату не
    // создаём ни при каких обстоятельствах.
    if (!total || total <= 0) e.push(t("cert.errMinAmount", { amount: formatPrice(MIN_AMOUNT) }));
    // ApiPay отклоняет дробные тенге (amount_must_be_whole_tenge) — последний
    // рубеж перед реальным созданием счёта, та же причина, что и у проверки
    // выше на 0 ₸.
    if (!Number.isInteger(total)) e.push(t("cert.errAmountNotWhole"));
    if (!branch) e.push(t("cert.errBranchRequired"));
    if (!consentAccepted) e.push(t("cert.errConsentRequired"));
    if (!PAY_PHONE_RE.test(payPhone)) e.push(t("cert.errPayPhoneInvalid"));
    return e;
  };

  const next = async () => {
    // Данные покупателя/получателя теперь заполняются на шаге 2 (правка
    // 2026-08-22: порядок «Оформление» → «Дизайн» подтверждён сверкой с
    // layan.kz — validateStep3 по названию функции, но привязана к шагу 2.
    const e = step === 1 ? validateStep1() : step === 2 ? validateStep3() : [];
    setErrors(e);
    if (e.length > 0) return;
    setStep((s) => Math.min(5, s + 1) as Step);
  };

  /**
   * Шаг 4 больше не идёт через общий `next()`/нижнюю кнопку — выбор способа
   * оплаты и создание счёта живут внутри самого шага (см. JSX ниже).
   * Создаёт certificate-строку (payment_status: "pending", номер уже
   * зарезервирован) + счёт в ApiPay в одном запросе; шаг 5 открывается
   * только когда поллинг (см. useEffect ниже) увидит payment_status: "paid".
   */
  const startPayment = async () => {
    const e = validateStep4();
    setErrors(e);
    if (e.length > 0) return;

    setInvoicePhase("creating");
    setInvoiceError(null);
    try {
      const response = await fetch("/api/certificates/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: total,
          certificateType: kind,
          buyerName: buyerFullName,
          buyerContact: [buyerPhone, buyerEmail].filter(Boolean).join(" · ") || null,
          buyerPhone: buyerPhone || null,
          buyerEmail: buyerEmail || null,
          recipientName: recipientFullName || null,
          recipientContact: null,
          branch: branchInfo ? branchLabel : null,
          paymentMethod: "kaspi",
          paymentChannel: "phone",
          payPhone,
          designId,
          message: message.trim() || null,
          // Номер уже зарезервирован на шаге «Дизайн» (см.
          // reservedCertificateNumber выше) — сервер использует его как
          // есть, не генерирует новый. Если по какой-то причине резерва
          // нет (например резервирование не удалось из-за сети), поле
          // просто не уходит — сервер зарезервирует номер сам.
          certificateNumber: reservedCertificateNumber,
          // Состав сертификата на момент покупки — раньше нигде не
          // сохранялся, хотя форма его собирает (chosen). Для сертификата
          // «на сумму» с добавленными доп.услугами номинал уходит первой
          // строкой состава (та же «раздельно, но в одном списке» логика,
          // что и в cardItems/сводке выше) — amount ниже уже несёт
          // объединённый итог (total), это не меняет расчёт на бэкенде.
          services:
            kind === "service" && chosen.length > 0
              ? chosen.map((s) => ({
                  id: s.id,
                  name: t(`services.${s.id}.name`),
                  price: s.price,
                }))
              : kind === "amount" && extraChosen.length > 0
                ? [
                    {
                      id: "nominal",
                      name: t("cert.nominalLineLabel", { amount: formatPrice(effectiveAmount) }),
                      price: effectiveAmount,
                    },
                    ...extraChosen.map((s) => ({
                      id: s.id,
                      name: t(`services.${s.id}.name`),
                      price: s.price,
                    })),
                  ]
                : null,
        }),
      });
      const data = (await response.json()) as {
        id?: string;
        certificateNumber?: string;
        createdAt?: string;
        invoice?: { qrCode: string | null; payUrl: string | null } | null;
        error?: string;
        errorCategory?: string;
      };
      if (!response.ok || !data.id || !data.certificateNumber) {
        setInvoiceError(
          data.error === "apipay_not_configured"
            ? t("cert.errApipayNotConfigured")
            : payErrorMessage(t, data.errorCategory),
        );
        setInvoicePhase("error");
        return;
      }
      setCertificateNumber(data.certificateNumber);
      if (data.createdAt) setCertificateIssuedAt(formatIssuedDate(data.createdAt));
      setInvoiceData({
        id: data.id,
        qrCode: data.invoice?.qrCode ?? null,
        payUrl: data.invoice?.payUrl ?? null,
      });
      setInvoicePhase("awaiting");
    } catch {
      // Сетевой сбой (fetch сам бросил, до ответа сервера не дошло).
      setInvoiceError(t("cert.errInvoiceCreateFailed"));
      setInvoicePhase("error");
    }
  };

  // Поллинг статуса, пока ждём вебхук от ApiPay — каждые 3с, максимум ~100
  // попыток (~5 мин), затем предлагаем проверить вручную вместо бесконечных
  // запросов. Останавливается при уходе с "awaiting" или размонтировании.
  //
  // paymentStatus: "paid" здесь — это уже реальное подтверждение от бэкенда
  // (вебхук ApiPay проверил подпись и записал payment_status в Supabase, см.
  // src/routes/api/webhooks/apipay.ts) — сразу переходим на шаг 5 (СТРОГАЯ
  // ЗАДАЧА про автоскачивание, отменяет решение от 2026-09-02: раньше здесь
  // стояла промежуточная кнопка «Получить сертификат» именно из-за того, что
  // navigator.share() без живого клика браузер отклоняет — теперь при входе
  // на шаг 5 без клика используется attemptAutoDownload(), не завязанный на
  // жест (см. его комментарий и autoSaveAttempted-эффект выше), а сама
  // кнопка «Скачать сертификат» на шаге 5 по-прежнему вызывается настоящим
  // кликом и использует Web Share как раньше.
  useEffect(() => {
    if (invoicePhase !== "awaiting" || !invoiceData) return;
    let attempts = 0;
    let cancelled = false;
    const id = invoiceData.id;

    // Один и тот же чек и для немедленного первого запроса (не ждать целых
    // 3с первого тика — раньше именно это выглядело как "не подхватывает
    // сразу"), и для каждого следующего тика интервала. Единичный сетевой
    // сбой ЛЮБОГО отдельного запроса — не останавливает проверку вообще,
    // ни explicit-ошибка (!res.ok), ни брошенный fetch (catch) не считаются
    // поводом сдаться — попытки продолжаются до явного paid/failed или до
    // исчерпания лимита попыток (см. timeout ниже).
    const checkOnce = async () => {
      try {
        const res = await fetch(`/api/certificates/status/${id}`);
        if (cancelled) return;
        if (res.ok) {
          const data = (await res.json()) as { paymentStatus: string; errorCategory?: string };
          if (cancelled) return;
          if (data.paymentStatus === "paid") {
            cancelled = true;
            clearInterval(interval);
            setInvoicePhase("paid");
            setStep(5);
            return;
          }
          if (data.paymentStatus === "failed") {
            cancelled = true;
            clearInterval(interval);
            setInvoiceError(payErrorMessage(t, data.errorCategory));
            setInvoicePhase("error");
            return;
          }
        }
      } catch {
        // Сетевой сбой одного опроса — не страшно, попробуем на следующем тике.
      }
      attempts += 1;
      // 200 попыток по 3с — 10 минут (БАГ 2026-11-20: клиентка реально
      // оплатила, но на подтверждение в приложении Kaspi ушло больше
      // прежних 5 минут — сайт успел сдаться и перестал проверять раньше,
      // чем пришёл реальный вебхук). Параллельно с этим — автоматический
      // повтор при возврате на вкладку (см. эффект ниже): он же подхватывает
      // и случай, когда телефон во время ожидания в приложении Kaspi
      // полностью выгрузил вкладку браузера из памяти.
      if (attempts >= 200 && !cancelled) {
        cancelled = true;
        clearInterval(interval);
        setInvoicePhase("timeout");
      }
    };

    void checkOnce();
    const interval = setInterval(checkOnce, 3000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [invoicePhase, invoiceData, t]);

  // Автоподхват при возврате на вкладку (тот же баг, что выше): пока
  // человек переключился в приложение Kaspi подтверждать платёж, вкладка
  // браузера может быть фоновой достаточно долго, чтобы поллинг выше успел
  // исчерпать лимит попыток и показать "не дождались" — хотя по факту оплата
  // тем временем прошла. При возврате на вкладку, если экран всё ещё висит
  // в "не дождались", просто перезапускаем проверку заново — то же самое,
  // что ручная кнопка "Проверить статус", но без необходимости её нажимать.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible" && invoicePhase === "timeout") {
        setInvoicePhase("awaiting");
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [invoicePhase]);

  const back = () => {
    setErrors([]);
    if (step === 4) {
      setInvoicePhase("choose");
      setInvoiceData(null);
    }
    setStep((s) => Math.max(1, s - 1) as Step);
  };

  return (
    <main className="mx-auto max-w-6xl px-6 py-10">
      {/* Прогресс-бар: ряд прямых сегментов вместо кружков со стрелками —
          по образцу layan.kz (там ряд полосок + подпись "N / всего"), но в
          нашей палитре: пройденные и активный сегмент — золотые, активный
          дополнительно светится (box-shadow), непройденные — тусклые. */}
      <div className="border-border -mx-6 border-y px-6 py-4 sm:mx-0 sm:px-0 sm:py-5">
        <p className="flex items-baseline gap-2">
          <span className="font-display text-gold text-base">{steps[step - 1]}</span>
          <span className="text-cream/40 text-xs tracking-[0.15em]">
            {step} / {steps.length}
          </span>
        </p>
        <div className="mt-3 flex gap-1.5 sm:gap-2">
          {steps.map((s, i) => {
            const n = i + 1;
            const filled = n <= step;
            const active = n === step;
            return (
              <span
                key={s}
                aria-hidden="true"
                className={`h-1.5 flex-1 rounded-full transition-colors duration-300 ${
                  filled ? "bg-gold" : "bg-cream/15"
                } ${active ? "shadow-[0_0_10px_2px_rgba(180,151,117,0.65)]" : ""}`}
              />
            );
          })}
        </div>
      </div>

      {/* Превью-карточка сертификата (aside ниже) не нужна на шаге 1 (выбор
          услуги/суммы, правка 2026-08-22 — ещё не заказ) и на шаге 2
          «Оформление» (правка 2026-08-23 — дизайн ещё не выбран, показывать
          сертификат рано; поздравительный текст туда же перенесён на шаг 3).
          Остаётся с шага 3 «Дизайн» и далее — там уже есть что показывать:
          выбранный дизайн и введённый текст сразу видны в превью.
          lg:grid-cols-[1fr_380px] тоже только когда aside реально есть —
          иначе на этих шагах остаётся пустая зарезервированная колонка. */}
      <div className={`mt-12 grid gap-12 lg:items-start ${step <= 2 ? "" : "lg:grid-cols-[1fr_380px]"}`}>
        {/* key={step} размонтирует и заново монтирует блок при смене шага —
            это и запускает step-fade-in заново на каждом переходе, раньше
            переключение шагов было мгновенным. */}
        <section className="min-w-0 step-fade-in" key={step}>
          {step === 1 && (
            <div>
              {/* Блок выбора города/суммы — эталонная версия (коммит
                  755712e, до разделения на 2 страницы) восстановлена как
                  есть: Divider, eyebrow «ВЫБОР СЕРТИФИКАТА», плашка
                  «БЕССРОЧНЫЙ СЕРТИФИКАТ», размеры карточек (px-6 py-4,
                  text-lg/sm:text-xl) — единственная адаптация — переход
                  теперь setStep(2) вместо navigate() (тут это уже /certificate,
                  не отдельная страница, а branch/kind реально передаются
                  через компонентный state, не через URL). */}
              <Divider motif="waveCrown" className="pt-4 sm:pt-6" />
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <Motif name="petalDiamond" className="text-gold h-7 w-7" />
                  <p className="eyebrow">{t("home.buyEyebrow")}</p>
                </div>
                <span className="border-gold/45 text-gold rounded-full border px-3 py-1 text-[0.62rem] tracking-[0.2em] uppercase">
                  {t("home.buyEndless")}
                </span>
              </div>
              <h1 className="font-display mt-4 text-2xl sm:mt-5 sm:text-3xl lg:text-4xl">
                {t("cert.step1Title")}
              </h1>

              <div id="city-block" className="mt-8 grid gap-2 sm:grid-cols-3">
                {BRANCHES.map((b) => {
                  const selected = branch === b.id;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => {
                        setBranch(b.id);
                        setLastChoice("city");
                        setErrors([]);
                      }}
                      aria-pressed={selected}
                      className={`surface px-6 py-4 text-left transition-colors ${
                        selected ? "border-gold!" : "hover:border-gold/60"
                      }`}
                    >
                      <span
                        className={`font-display block text-lg sm:text-xl text-cream ${selected ? "text-glow-gold" : ""}`}
                      >
                        {t("home.buyCityPrefix")} {t(b.labelKey)}
                      </span>
                      <span
                        className={`mt-1 block text-sm text-cream/65 ${selected ? "text-glow-gold" : ""}`}
                      >
                        {b.address}
                      </span>
                    </button>
                  );
                })}

                {/* «Указать сумму» — аккордеон, свёрнута до размера карточек
                    городов выше, разворачивается по клику плавно
                    (grid-template-rows 0fr→1fr). */}
                <div
                  className={`surface overflow-hidden text-left transition-colors ${
                    amountOpen ? "border-gold!" : "hover:border-gold/60"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      // Город остаётся выбранным — он обязателен и для
                      // сертификата на сумму (см. canProceedStep1).
                      const opening = !amountOpen;
                      setAmountOpen(opening);
                      if (opening) setLastChoice("amount");
                    }}
                    aria-expanded={amountOpen}
                    className="w-full px-6 py-4 text-left"
                  >
                    <span
                      className={`font-display block text-lg sm:text-xl text-cream ${amountOpen ? "text-glow-gold" : ""}`}
                    >
                      {t("cert.choiceAmountTitle")}
                    </span>
                    <span
                      className={`text-cream/65 mt-1 block text-sm ${amountOpen ? "text-glow-gold" : ""}`}
                    >
                      {t("cert.choiceAmountFrom", { amount: formatPrice(MIN_AMOUNT) })}
                    </span>
                  </button>

                  <div
                    className="grid transition-[grid-template-rows] duration-[350ms] ease-in-out"
                    style={{ gridTemplateRows: amountOpen ? "1fr" : "0fr" }}
                  >
                    <div className="overflow-hidden">
                      <div
                        className={`px-6 pb-6 transition-opacity duration-300 ${
                          amountOpen ? "opacity-100 delay-100" : "opacity-0"
                        }`}
                      >
                        <div className="flex flex-wrap gap-2">
                          {fixedAmounts.map((a) => (
                            <button
                              key={a}
                              type="button"
                              onClick={() => {
                                setAmount(a);
                                setCustomAmount("");
                                setAmountPicked(true);
                                setLastChoice("amount");
                              }}
                              aria-pressed={amountPicked && !customAmount && amount === a}
                              className={`rounded-md border px-4 py-2.5 text-sm transition-colors ${
                                amountPicked && !customAmount && amount === a
                                  ? "border-gold bg-gold text-primary-foreground"
                                  : "border-border bg-card text-cream hover:border-gold/60"
                              }`}
                            >
                              {formatPrice(a)}
                            </button>
                          ))}
                        </div>

                        <label
                          className={`bg-card mt-3 block rounded-md border p-3 transition-colors ${
                            customAmount ? "border-gold" : "border-border"
                          }`}
                        >
                          <span
                            className={`text-xs transition-colors ${customAmount ? "text-gold" : "text-cream/60"}`}
                          >
                            {t("cert.customAmountLabel")}
                          </span>
                          <input
                            type="number"
                            min={MIN_AMOUNT}
                            step={1000}
                            value={customAmount}
                            onChange={(e) => {
                              const next = e.target.value;
                              setCustomAmount(next);
                              // Пустое поле — вернулись к ранее нажатому
                              // пресету (amountPicked трогать не нужно);
                              // невалидное значение явно снимает выбор.
                              // Number.isInteger — ApiPay принимает только
                              // целые тенге (amount_must_be_whole_tenge), без
                              // этой проверки дробная сумма (например
                              // введённая через нативный <input type="number">,
                              // который не блокирует ввод дробей несмотря на
                              // step={1000}) доходила бы до самого экрана
                              // оплаты и только там получала бы отказ.
                              if (next) {
                                const v = Number(next);
                                const valid = Number.isInteger(v) && v >= MIN_AMOUNT;
                                setAmountPicked(valid);
                                if (valid) setLastChoice("amount");
                              }
                            }}
                            placeholder={String(MIN_AMOUNT)}
                            className={`border-input focus:border-gold bg-background mt-2 w-full border px-3 py-2.5 text-sm outline-none ${customAmount ? "border-gold text-gold" : ""}`}
                          />
                        </label>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Единственная кнопка «Далее» под рядом город/город/сумма —
                  ведёт к каталогу услуг (город) либо в оформление на сумму
                  (сумма), см. handleStep1Next выше. */}
              <div className="mt-6 flex justify-center">
                <button
                  type="button"
                  onClick={handleStep1Next}
                  disabled={!canProceedStep1}
                  className={`btn-gold inline-flex ${canProceedStep1 ? "" : "cursor-not-allowed opacity-40"}`}
                >
                  {t("cert.nextButton")}
                </button>
              </div>
              {!canProceedStep1 && (
                <p className="text-gold/80 mt-3 text-center text-sm">{t("cert.errBranchRequired")}</p>
              )}

              {/* Каталог услуг — сразу под рядом город/город/сумма, без
                  перехода между ними (правка 2026-08-22, возврат на
                  отдельную страницу покупки: тот же непрерывный экран, что
                  уже был реализован в OffersSection.tsx). «Подарить» под
                  сводкой выбранных услуг переключает kind на "service" и
                  переходит на шаг 2 локально — переход по роуту здесь не
                  нужен, это уже тот самый /certificate. */}
              <div id="services-catalog" className="mt-12 scroll-mt-24">
                <div className="flex items-center gap-3">
                  <Motif name="waterLines" className="text-gold h-6 w-8 sm:h-7 sm:w-9" />
                  <p className="eyebrow">{t("catalog.title")}</p>
                </div>
                <h2 className="font-display mt-4 text-2xl sm:mt-5 sm:text-3xl lg:text-4xl">
                  {t("catalog.title")}
                </h2>
                <p className="text-cream/65 mt-3 max-w-lg text-sm leading-relaxed">
                  {t("catalog.subtitle")}
                </p>

                <a href={spaMenuPdfFor()} download className="btn-ghost mt-5 text-[0.62rem]">
                  {t("catalog.menuButton")}
                </a>

                <div className="mt-10">
                  <ServiceCatalogBrowser
                    groupId={groupId}
                    onGroupChange={setGroupId}
                    // Пока добавляем доп.услуги к уже оформляемому
                    // сертификату «на сумму» (addingExtraServices) —
                    // отмечаем/считаем их в extraServiceIds, а не в
                    // serviceIds. ВАЖНО: признак режима — именно
                    // addingExtraServices, а не kind === "amount" — kind по
                    // умолчанию и так равен "amount" при любом первом заходе
                    // без preset (до явного выбора услуги/суммы), поэтому
                    // проверка по kind ошибочно уводила id обычного первого
                    // выбора услуг в extraServiceIds ещё ДО клика
                    // «Подарить» — после клика kind становился "service", но
                    // serviceIds оставался пустым, а сумма считалась от него
                    // (0 ₸) и в сводке вместо услуг показывался номинал.
                    // Баг: "Итого"/"К оплате" считались как 0 ₸ при выборе
                    // нескольких услуг + не убиралась строка "Сертификат на
                    // сумму" (см. отчёт задачи).
                    selectedIds={addingExtraServices ? extraServiceIds : serviceIds}
                    onToggle={(id) => {
                      if (addingExtraServices) {
                        setExtraServiceIds((ids) => toggleServiceId(ids, id));
                      } else {
                        setServiceIds((ids) => toggleServiceId(ids, id));
                      }
                      setErrors([]);
                    }}
                    onClear={() =>
                      addingExtraServices ? setExtraServiceIds([]) : setServiceIds([])
                    }
                    t={t}
                    action={
                      // В режиме доп.услуг возврат уже обеспечивает внешняя
                      // плавающая кнопка «Вернуться к оформлению» (видна
                      // всегда, а не только когда что-то выбрано, как этот
                      // action внутри «Выбрано/Итого») — тут дублировать её
                      // не нужно, блок «Выбрано/Итого» остаётся как есть,
                      // просто без второй такой же кнопки.
                      addingExtraServices ? null : (
                        <button
                          type="button"
                          onClick={() => {
                            // Раньше эта кнопка переходила на шаг 2 без
                            // проверки — при пустом serviceIds (например,
                            // из-за бага "0 ₸", см. отчёт) ничего не мешало
                            // дойти до оплаты без реально выбранных услуг.
                            // Проверяем chosen/selectionTotal напрямую, а не
                            // через validateStep1() — на момент клика kind
                            // ещё не переключён на "service" (setKind ниже
                            // применится только на следующий рендер), так
                            // что kind-ветка validateStep1 тут смотрела бы
                            // не на serviceIds, а на текущий (amount) total.
                            if (chosen.length === 0 || selectionTotal(serviceIds) <= 0) {
                              setErrors([t("cert.errServiceRequired")]);
                              return;
                            }
                            // Город обязателен и здесь: без него возвращаем к
                            // выбору города вверху страницы.
                            if (!branch) {
                              setErrors([t("cert.errBranchRequired")]);
                              document
                                .getElementById("city-block")
                                ?.scrollIntoView({ behavior: "smooth", block: "center" });
                              return;
                            }
                            setErrors([]);
                            setKind("service");
                            setStep(2);
                          }}
                          className="btn-gold"
                        >
                          {t("cert.nextButton")}
                        </button>
                      )
                    }
                  />
                </div>
              </div>
            </div>
          )}

          {step === 3 && (
            <div>
              <h1 className="font-display text-3xl">{t("cert.step2Title")}</h1>
              <p className="mt-3 max-w-lg text-sm leading-relaxed text-cream/65">
                {t("cert.step2Text")}
              </p>
              {/* Горизонтальный ряд из 3 — на телефоне тоже, не только с sm:.
                  Раньше карточки шли в 1 колонку на мобильном (sm:grid-cols-2
                  начинал работать только от планшета) и растягивались на всю
                  высоту экрана. */}
              <div className="mt-8 grid grid-cols-3 gap-2 sm:gap-4">
                {designs.map((d) => (
                  // Рамка идёт впритык к фото — раньше между border и картинкой
                  // был зазор p-1.5, из-за него казалось, что фото обрезано
                  // не по рамке. overflow-hidden + один и тот же радиус на
                  // кнопке и на карточке — скругление рамки и фото совпадают.
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => {
                      setDesignId(d.id);
                      // Резервирование номера/даты превью — теперь при
                      // входе на сам шаг (см. useEffect выше), не по клику
                      // здесь: клик просто переключает дизайн.
                    }}
                    className={`w-full overflow-hidden rounded-2xl border text-left transition-colors ${designId === d.id ? "border-gold bg-gold" : "border-border/40 hover:border-gold/60"}`}
                  >
                    {/* Только картинка дизайна — без суммы/услуг (СТРОГАЯ
                        ЗАДАЧА 2026-09-03: на шаге выбора дизайна это чисто
                        "какая картинка нравится", не превью реального
                        заказа с данными — их показываем только после
                        оплаты, см. revealCertificateData ниже). */}
                    <CertificateCard design={d} valueLabel="" showValue={false} compact />
                    {/* Новые фото дизайна (2026-08-21) — без золотой плашки
                        с названием внизу, поэтому название снова выводится
                        текстом на сайте, а не как часть картинки. Полная
                        заливка кнопки золотым при выборе (правка 2026-08-22)
                        видна именно тут, под фото — сам текст переключается
                        на тёмный, иначе на золотом фоне нечитаем. */}
                    <p
                      className={`py-2.5 text-center text-[0.62rem] tracking-[0.14em] uppercase ${
                        designId === d.id ? "text-primary-foreground" : "text-cream/70"
                      }`}
                    >
                      {t(`designs.${d.id}.title`)}
                    </p>
                  </button>
                ))}
              </div>

              {/* Поздравительный текст перенесён сюда с шага «Оформление»
                  (правка владельца 2026-08-23) — логичнее вводить его после
                  выбора дизайна, рядом с превью, которое сразу показывает
                  результат, а не до выбора дизайна, когда превью ещё не
                  видно. Не зависит от forSelf (тот флаг — про данные
                  покупателя/получателя на другом шаге, к тексту поздравления
                  отношения не имеет) — доступно всегда. */}
              <div className="mt-8 max-w-md">
                <Field label={t("cert.messageLabel")}>
                  {/* Арка на бланке маленькая — 400 символов туда физически
                      не помещались бы даже мелким кеглем. 140 укладывается
                      в 3–4 строки и остаётся читаемым. */}
                  <textarea
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    maxLength={MESSAGE_MAX_LENGTH}
                    rows={3}
                    className="input resize-none"
                  />
                  <span className="text-cream/40 mt-1 block text-right text-[0.65rem]">
                    {message.length}/{MESSAGE_MAX_LENGTH}
                  </span>
                </Field>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="max-w-xl">
              <h1 className="font-display text-3xl">{t("cert.step3Title")}</h1>
              <p className="text-cream/65 mt-3 text-sm leading-relaxed">{t("cert.step3Text")}</p>

              {/* Данные покупателя */}
              <p className="eyebrow mt-8">{t("cert.buyerSection")}</p>
              <div className="mt-4 grid gap-5">
                <div className="grid gap-5 sm:grid-cols-2">
                  <Field label={t("cert.buyerNameLabel")}>
                    <input
                      value={buyerFirstName}
                      onChange={(e) => setBuyerFirstName(e.target.value)}
                      maxLength={80}
                      autoComplete="given-name"
                      className="input"
                    />
                  </Field>
                  <Field label={t("cert.buyerLastNameLabel")}>
                    <input
                      value={buyerLastName}
                      onChange={(e) => setBuyerLastName(e.target.value)}
                      maxLength={80}
                      autoComplete="family-name"
                      className="input"
                    />
                  </Field>
                </div>
                <div className="grid gap-5 sm:grid-cols-2">
                  <Field label={t("cert.buyerPhoneLabel")}>
                    <input
                      value={buyerPhone}
                      onChange={(e) => setBuyerPhone(e.target.value)}
                      maxLength={30}
                      inputMode="tel"
                      autoComplete="tel"
                      placeholder="+7 700 000 00 00"
                      className="input"
                    />
                  </Field>
                </div>
              </div>

              {/* Данные получателя */}
              <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
                <p className="eyebrow">{t("cert.recipientSection")}</p>
                <label className="text-cream/70 hover:text-cream flex cursor-pointer items-center gap-2 text-sm transition-colors">
                  <input
                    type="checkbox"
                    checked={forSelf}
                    onChange={(e) => setForSelf(e.target.checked)}
                    className="accent-gold h-4 w-4"
                  />
                  {t("cert.forSelfLabel")}
                </label>
              </div>

              {/* E-mail перенесён сюда из блока «Данные покупателя» — именно
                  на него уходит электронный сертификат. Рендерится в обеих
                  ветках (в том числе при «Покупаю для себя», где остальные
                  поля получателя скрыты за forSelfNote) — это ключевое поле
                  для доставки, скрывать его вместе с остальными нельзя. */}
              {forSelf ? (
                <div className="mt-4 grid gap-5">
                  <p className="surface rounded-md p-4 text-sm text-cream/70">
                    {t("cert.forSelfNote")}
                  </p>
                  <Field label={t("cert.buyerEmailLabel")}>
                    <input
                      value={buyerEmail}
                      onChange={(e) => setBuyerEmail(e.target.value)}
                      maxLength={80}
                      inputMode="email"
                      autoComplete="email"
                      placeholder="name@mail.com"
                      className="input"
                    />
                  </Field>
                </div>
              ) : (
                <div className="mt-4 grid gap-5">
                  <div className="grid gap-5 sm:grid-cols-2">
                    <Field label={t("cert.recipientFirstNameLabel")}>
                      <input
                        value={recipientFirstName}
                        onChange={(e) => setRecipientFirstName(e.target.value)}
                        maxLength={60}
                        className="input"
                      />
                    </Field>
                    <Field label={t("cert.recipientLastNameLabel")}>
                      <input
                        value={recipientLastName}
                        onChange={(e) => setRecipientLastName(e.target.value)}
                        maxLength={60}
                        className="input"
                      />
                    </Field>
                  </div>
                  <Field label={t("cert.buyerEmailLabel")}>
                    <input
                      value={buyerEmail}
                      onChange={(e) => setBuyerEmail(e.target.value)}
                      maxLength={80}
                      inputMode="email"
                      autoComplete="email"
                      placeholder="name@mail.com"
                      className="input"
                    />
                  </Field>
                </div>
              )}

              {/* Город обязателен для любого сертификата (на услугу и на
                  сумму): без выбранного филиала validateStep3 не пускает
                  дальше, а сервер отклоняет заказ без branch. На шаге 1
                  «Указать сумму» сбрасывает город, поэтому выбор дублируется
                  здесь — это единственное место, через которое проходят все
                  сценарии (в том числе прямые ссылки без ?branch=). */}
              <p className="eyebrow mt-8">{t("cert.rowBranch")} *</p>
              <div className="mt-4 grid gap-2 sm:grid-cols-2">
                {BRANCHES.map((b) => {
                  const selected = branch === b.id;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => {
                        setBranch(b.id);
                        setErrors([]);
                      }}
                      aria-pressed={selected}
                      className={`surface px-6 py-4 text-left transition-colors ${
                        selected ? "border-gold!" : "hover:border-gold/60"
                      }`}
                    >
                      <span
                        className={`font-display block text-lg text-cream ${selected ? "text-glow-gold" : ""}`}
                      >
                        {t(b.labelKey)}
                      </span>
                      <span
                        className={`mt-1 block text-sm text-cream/65 ${selected ? "text-glow-gold" : ""}`}
                      >
                        {b.address}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Сводка перед оплатой */}
              <p className="eyebrow mt-8">{t("cert.summarySection")}</p>
              <dl className="divide-border border-border mt-4 divide-y border-y text-sm">
                <Row
                  k={t("cert.rowCertificate")}
                  v={kind === "service" ? t("cert.choiceServiceTitle") : t("cert.rowByAmount")}
                />
                {kind === "service" ? (
                  // Каждая программа — отдельной строкой со своей ценой,
                  // чтобы покупатель видел, из чего сложился итог. Доп.услуги
                  // (extraChosen) добавлены тем же списком следом — раньше
                  // здесь показывались только первоначальные chosen, и
                  // добавленные через «Выбрать доп.услуги» не отображались
                  // вовсе (тот же баг, что и в total/cardItems выше).
                  <>
                    {chosen.map((s) => (
                      <Row
                        key={`main-${s.id}`}
                        k={t(`services.${s.id}.name`)}
                        v={formatPrice(s.price)}
                      />
                    ))}
                    {extraChosen.map((s) => (
                      <Row
                        key={`extra-${s.id}`}
                        k={t(`services.${s.id}.name`)}
                        v={formatPrice(s.price)}
                      />
                    ))}
                  </>
                ) : (
                  <>
                    <Row k={t("cert.rowNominal")} v={formatPrice(effectiveAmount || 0)} />
                    {/* Доп.услуги, добавленные через «Выбрать доп.услуги» —
                        отдельными строками рядом с номиналом (хранятся и
                        показываются раздельно, суммируются только в «Итого»). */}
                    {extraChosen.map((s) => (
                      <Row key={s.id} k={t(`services.${s.id}.name`)} v={formatPrice(s.price)} />
                    ))}
                  </>
                )}
                <Row k={t("cert.rowBranch")} v={branchLabel} />
                <Row k={t("cert.rowTotal")} v={formatPrice(total || 0)} />
              </dl>
            </div>
          )}

          {step === 4 && (
            <div className="max-w-md">
              <h1 className="font-display text-3xl">{t("cert.step5Title")}</h1>
              <p className="mt-4 text-sm leading-relaxed text-cream/70">{t("cert.payIntro")}</p>
              <p className="font-display text-gold mt-2 text-2xl">{formatPrice(total)}</p>

              {(invoicePhase === "choose" ||
                invoicePhase === "creating" ||
                invoicePhase === "error") && (
                <>
                  {(() => {
                    // Подсказка прямо у поля (Блок 2.1) — красная, как
                    // только видно, что формат не сойдётся (не просто
                    // "недописано"), не только в общем списке ошибок внизу.
                    const phoneInvalid = payPhone.length === 11 && !PAY_PHONE_RE.test(payPhone);
                    return (
                      <label className="mt-8 block">
                        <span className="text-cream/70 text-xs">{t("cert.payPhoneLabel")}</span>
                        <input
                          type="tel"
                          inputMode="numeric"
                          value={payPhone}
                          onChange={(e) => setPayPhone(e.target.value.replace(/\D/g, "").slice(0, 11))}
                          placeholder={t("cert.payPhonePlaceholder")}
                          aria-invalid={phoneInvalid}
                          className={`input mt-1.5 ${phoneInvalid ? "border-destructive" : ""}`}
                        />
                        <span
                          className={`mt-1 block text-xs ${phoneInvalid ? "text-destructive" : "text-cream/45"}`}
                        >
                          {phoneInvalid ? t("cert.errPayPhoneInvalid") : t("cert.payPhoneHint")}
                        </span>
                      </label>
                    );
                  })()}

                  <label className="text-cream/70 hover:text-cream mt-6 flex cursor-pointer items-start gap-2.5 text-sm transition-colors">
                    <input
                      type="checkbox"
                      checked={consentAccepted}
                      onChange={(e) => setConsentAccepted(e.target.checked)}
                      className="accent-gold mt-0.5 h-4 w-4 shrink-0"
                    />
                    {t("cert.consentLabel")}
                  </label>
                  <p className="text-cream/45 mt-2 pl-[1.625rem] text-xs">
                    <Link to="/offer" target="_blank" className="hover:text-gold underline">
                      {t("footer.legalOffer")}
                    </Link>
                    {" · "}
                    <Link to="/certificate-rules" target="_blank" className="hover:text-gold underline">
                      {t("footer.legalCertRules")}
                    </Link>
                  </p>

                  <button
                    type="button"
                    onClick={startPayment}
                    disabled={invoicePhase === "creating"}
                    className="btn-gold mt-6 inline-flex items-center gap-2 disabled:opacity-60"
                  >
                    {invoicePhase === "creating" && (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
                    )}
                    {invoicePhase === "creating"
                      ? t("cert.savingButton")
                      : t("cert.sendPhoneRequestButton")}
                  </button>

                  {invoicePhase === "error" && invoiceError && (
                    <p className="text-destructive mt-4 text-sm">{invoiceError}</p>
                  )}
                </>
              )}

              {(invoicePhase === "awaiting" || invoicePhase === "timeout") && invoiceData && (
                <div className="surface mt-8 flex flex-col items-center gap-4 p-8 text-center">
                  <p className="text-cream/70 text-sm leading-relaxed">
                    {(() => {
                      const [before, after] = t("cert.payAwaitingPhone").split("{phone}");
                      return (
                        <>
                          {before}
                          <span className="text-gold">{payPhone}</span>
                          {after}
                        </>
                      );
                    })()}
                  </p>

                  {invoicePhase === "awaiting" ? (
                    <p className="text-cream/45 flex items-center gap-2 text-xs">
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                      {t("cert.payAwaitingNote")}
                    </p>
                  ) : (
                    <>
                      <p className="text-cream/70 text-sm">{t("cert.payTimeoutMessage")}</p>
                      <button
                        type="button"
                        onClick={() => setInvoicePhase("awaiting")}
                        className="btn-beige"
                      >
                        {t("cert.checkStatusButton")}
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setInvoicePhase("choose");
                      setInvoiceData(null);
                    }}
                    className="text-cream/45 hover:text-gold text-xs underline"
                  >
                    {t("cert.changeMethodButton")}
                  </button>
                </div>
              )}
            </div>
          )}

          {step === 5 && (
            <div>
              <Motif name="flowerBurst" className="text-gold h-16 w-16 print:hidden" />
              <p className="eyebrow mt-4 print:hidden">{t("cert.step6Eyebrow")}</p>
              <h1 className="font-display mt-4 text-3xl print:hidden">{t("cert.step6Title")}</h1>
              <p className="text-cream/70 mt-3 text-sm print:hidden">
                {t("cert.step6Text", {
                  number: certificateNumber ?? "",
                  status: t("cert.step6SentNow"),
                })}
              </p>

              {/* Готовый сертификат — он же уходит на печать и на нём же
                  строится PNG для скачивания/WhatsApp (certificateCardRef). */}
              <div className="print-sheet mt-8" ref={certificateCardRef}>
                <CertificateCard
                  design={design}
                  valueLabel={valueLabel}
                  items={cardItems}
                  showValue={kind !== "service"}
                  recipient={recipientFullName || undefined}
                  message={message || undefined}
                  number={certificateNumber ?? reservedCertificateNumber ?? undefined}
                  issuedAt={certificateIssuedAt ?? previewIssuedAt ?? undefined}
                  branch={branchInfo ? branchLabel : undefined}
                  bookingNote={t("cert.bookingNote")}
                />
              </div>

              <div className="mt-8 flex flex-wrap gap-3 print:hidden">
                <button
                  type="button"
                  onClick={() => void saveCertificateToGallery()}
                  disabled={preparingImage !== null}
                  className="btn-gold inline-flex items-center gap-2 disabled:opacity-60"
                >
                  {preparingImage === "download" && (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
                  )}
                  {preparingImage === "download" ? t("cert.preparingButton") : t("cert.downloadButton")}
                </button>
                <button
                  type="button"
                  onClick={shareCertificateToWhatsApp}
                  disabled={preparingImage !== null}
                  className="btn-beige inline-flex items-center gap-2 disabled:opacity-60"
                >
                  {preparingImage === "whatsapp" && (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
                  )}
                  {preparingImage === "whatsapp"
                    ? t("cert.preparingButton")
                    : t("cert.whatsappShareButton")}
                </button>
                <Link to="/" className="btn-ghost">
                  {t("cert.backHomeLink")}
                </Link>
              </div>

              {/* Тост "Сохранено в галерее" — фикс. позиция внизу экрана,
                  плавный fade+slide через translate/opacity (не mount/unmount
                  напрямую — иначе исчезновение было бы мгновенным), сам
                  уходит через ~2.5с (см. useEffect у galleryToastVisible). */}
              {galleryToastKind && (
                <div
                  role="status"
                  aria-live="polite"
                  className={`border-gold/40 bg-forest-deep text-cream fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full border px-5 py-3 text-sm shadow-lg transition-all duration-300 print:hidden ${
                    galleryToastVisible
                      ? "translate-y-0 opacity-100"
                      : "translate-y-2 opacity-0"
                  }`}
                >
                  {galleryToastKind === "saved"
                    ? t("cert.savedToGalleryToast")
                    : t("cert.saveManuallyToast")}
                </div>
              )}
            </div>
          )}

          {errors.length > 0 && (
            <ul className="mt-6 space-y-1 text-sm text-destructive">
              {errors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          )}

        </section>

        {step > 2 && (
          <aside className="lg:sticky lg:top-10">
            <CertificateCard
              design={design}
              valueLabel={revealCertificateData ? valueLabel : ""}
              items={revealCertificateData ? cardItems : undefined}
              showValue={revealCertificateData && kind !== "service"}
              recipient={revealCertificateData ? recipientFullName || undefined : undefined}
              message={revealCertificateData ? message || undefined : undefined}
              number={
                revealCertificateData
                  ? (certificateNumber ?? reservedCertificateNumber ?? undefined)
                  : undefined
              }
              issuedAt={
                revealCertificateData
                  ? (certificateIssuedAt ?? previewIssuedAt ?? undefined)
                  : undefined
              }
              // Раньше превью не имело ограничения ширины и на мобильном
              // занимало весь экран по высоте (380px-колонка десктопа
              // растягивалась на всю ширину экрана), поэтому было ограничено
              // 200px/240px. Увеличено на ~30% (260px/312px, задача про
              // увеличение карточки) — внутренняя текстовая зона стала
              // заметно просторнее, при этом на мобильном (375px) с полями
              // main px-6 (2×24px) карточка 260px всё ещё оставляет запас
              // по бокам, не упирается в края экрана. lg:max-w-none — на
              // десктопе снова во всю 380px-колонку.
              className="mx-auto max-w-[260px] sm:max-w-[312px] lg:max-w-none"
            />
            <div className="mt-5 flex items-baseline justify-between border-t border-border pt-4 text-sm">
              <span className="text-cream/60">{t("cert.payTotal")}</span>
              <span className="font-display text-2xl text-gold">
                {formatPrice(total || 0)}
              </span>
            </div>
          </aside>
        )}
      </div>

      {/* Кнопки навигации — раньше жили в конце <section> (левая колонка),
          из-за чего на некоторых экранах читались ниже превью сертификата
          и даже ниже FAQ (та же сетка, но с длинным шагом слева и коротким
          FAQ ниже неё). Вынесены сюда, сразу после сетки превью+"К оплате",
          но перед FAQ — так кнопка "Далее" видна сразу после суммы на любой
          ширине экрана, а не после блока частых вопросов. */}
      {/* Шаг 4 не проходит через эту панель — у него своя кнопка оплаты и
          своя логика внутри блока выше (startPayment, invoicePhase). Кнопка
          "Назад" на шаге 4 доступна, только пока счёт ещё не создан — уйти
          со страницы посреди ожидания оплаты не должно быть так же легко,
          как между обычными шагами.
          Шаг 1 тоже не проходит через эту панель — у него своя единая
          кнопка «Далее» под рядом город/город/сумма (handleStep1Next, см.
          JSX шага 1 выше) с собственной логикой город/сумма, и отдельная
          «Подарить» под каталогом услуг. */}
      {step > 1 && step < 5 && step !== 4 && (
        // justify-between — «Назад» у левого края контейнера, «Далее» у
        // правого: равное расстояние от каждой кнопки до края, вместо
        // прежнего gap-3 (обе кнопки жались к левому краю, «Далее» не была
        // выровнена по правому краю контейнера — Блок 1 задачи на правку кнопок).
        <div className="mt-10 flex items-center justify-between">
          <button
            type="button"
            onClick={back}
            disabled={saving}
            className="btn-ghost disabled:opacity-50"
          >
            {t("cert.backButton")}
          </button>
          <button
            type="button"
            onClick={next}
            disabled={saving}
            className="btn-gold inline-flex items-center gap-2 disabled:opacity-60"
          >
            {saving && <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />}
            {saving ? t("cert.savingButton") : step === 3 ? t("cert.payButton") : t("cert.nextButton")}
          </button>
        </div>
      )}

      {/* «Выбрать доп.услуги» — только на экране просмотра заказа (шаг 2,
          «Оформление»), одинаково доступна и для сертификата «на услугу»,
          и «на сумму» (Блок 2.5). Ведёт в тот же каталог, что и на шаге 1. */}
      {step === 2 && (
        <div className="mt-4 flex justify-center">
          <button
            type="button"
            onClick={() => {
              setAddingExtraServices(true);
              setStep(1);
            }}
            className="btn-beige"
          >
            {t("cert.addExtraServicesButton")}
          </button>
        </div>
      )}
      {step === 4 && invoicePhase === "choose" && (
        <div className="mt-6">
          <button type="button" onClick={back} className="btn-ghost">
            {t("cert.backButton")}
          </button>
        </div>
      )}

      {/* Плавающая кнопка возврата — видна только когда в каталог (шаг 1)
          зашли именно через «Выбрать доп.услуги» с шага 2 (Блок 2.3),
          а не с нуля. Зафиксирована внизу экрана, поверх любого скролла. */}
      {step === 1 && addingExtraServices && (
        <div className="fixed inset-x-0 bottom-6 z-40 flex justify-center px-6 print:hidden">
          <button
            type="button"
            onClick={() => {
              setAddingExtraServices(false);
              setStep(2);
            }}
            className="btn-gold shadow-[0_12px_30px_-10px_rgba(0,0,0,0.6)]"
          >
            {t("cert.returnToOrderButton")}
          </button>
        </div>
      )}

      {/* FAQ перенесён сюда с главной — по структуре layan.kz вопросы о
          сертификате живут рядом со страницей покупки, а не на главной. */}
      <section className="relative overflow-hidden print:hidden">
        <Divider motif="dottedWave" className="pt-16 sm:pt-20" />
        <div className="relative mx-auto max-w-3xl px-0 pt-10 pb-16 sm:pt-12 sm:pb-20">
          <div className="flex items-center gap-3">
            <Motif name="waveCrown" className="text-gold h-7 w-9" />
            <p className="eyebrow">{t("home.faqEyebrow")}</p>
          </div>
          <h2 className="font-display mt-4 text-2xl sm:mt-5 sm:text-3xl">{t("home.faqTitle")}</h2>
          <div className="border-border mt-8 border-t">
            {/* Полный список из официального ТЗ (блок 18) — 9 вопросов,
                дословно. Первый открыт по умолчанию, как и раньше при одном
                вопросе; остальные — обычный аккордеон <details>.
                faq-accordion — плавное появление ответа при раскрытии (см.
                styles.css); раньше ответ показывался без анимации. */}
            {FAQ_NUMBERS.map((n) => (
              <details
                key={n}
                className="border-border faq-accordion group border-b"
                open={n === 1}
              >
                <summary className="font-display marker:content-none flex cursor-pointer items-center justify-between gap-4 py-5 text-lg">
                  {t(`home.faq${n}Q`)}
                  <span className="text-gold text-sm transition-transform group-open:rotate-45">
                    +
                  </span>
                </summary>
                <p className="text-cream/70 pb-5 text-sm leading-relaxed">{t(`home.faq${n}A`)}</p>
              </details>
            ))}
          </div>
        </div>
      </section>
    </main>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-xs text-cream/60">{label}</span>
      <div className="mt-2">{children}</div>
    </label>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-6 py-3">
      <dt className="text-cream/55">{k}</dt>
      <dd className="text-right">{v}</dd>
    </div>
  );
}
