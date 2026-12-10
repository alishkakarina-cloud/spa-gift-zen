import { toPng } from "html-to-image";
import cormorantNormalCyrillic from "@fontsource/cormorant-garamond/files/cormorant-garamond-cyrillic-300-normal.woff2?url";
import cormorantNormalCyrillicExt from "@fontsource/cormorant-garamond/files/cormorant-garamond-cyrillic-ext-300-normal.woff2?url";
import cormorantNormalLatin from "@fontsource/cormorant-garamond/files/cormorant-garamond-latin-300-normal.woff2?url";
import cormorantNormalLatinExt from "@fontsource/cormorant-garamond/files/cormorant-garamond-latin-ext-300-normal.woff2?url";
import cormorantItalicCyrillic from "@fontsource/cormorant-garamond/files/cormorant-garamond-cyrillic-400-italic.woff2?url";
import cormorantItalicCyrillicExt from "@fontsource/cormorant-garamond/files/cormorant-garamond-cyrillic-ext-400-italic.woff2?url";
import cormorantItalicLatin from "@fontsource/cormorant-garamond/files/cormorant-garamond-latin-400-italic.woff2?url";
import cormorantItalicLatinExt from "@fontsource/cormorant-garamond/files/cormorant-garamond-latin-ext-400-italic.woff2?url";
import ralewayCyrillic from "@fontsource/raleway/files/raleway-cyrillic-300-normal.woff2?url";
import ralewayCyrillicExt from "@fontsource/raleway/files/raleway-cyrillic-ext-300-normal.woff2?url";
import ralewayLatin from "@fontsource/raleway/files/raleway-latin-300-normal.woff2?url";
import ralewayLatinExt from "@fontsource/raleway/files/raleway-latin-ext-300-normal.woff2?url";

const IMAGE_WAIT_MS = 10000;
const DECODE_WAIT_MS = 3000;
const FONT_WAIT_MS = 8000;
const RENDER_WAIT_MS = 20000;

const RANGES = {
  cyrillic: "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116",
  "cyrillic-ext": "U+0460-052F,U+1C80-1C8A,U+20B4,U+2DE0-2DFF,U+A640-A69F,U+FE2E-FE2F",
  latin:
    "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  "latin-ext":
    "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF",
} as const;

/**
 * Только те начертания, которые реально печатаются на карточке сертификата:
 * Cormorant Garamond лёгкий (подпись) и курсив (суммы, услуги, пожелание) и
 * Raleway лёгкий (мелкий текст) — тенге ₸ лежит в наборе latin-ext.
 */
const FACES: Array<{
  family: string;
  style: "normal" | "italic";
  weight: number;
  files: Record<keyof typeof RANGES, string>;
}> = [
  {
    family: "Cormorant Garamond",
    style: "normal",
    weight: 300,
    files: {
      cyrillic: cormorantNormalCyrillic,
      "cyrillic-ext": cormorantNormalCyrillicExt,
      latin: cormorantNormalLatin,
      "latin-ext": cormorantNormalLatinExt,
    },
  },
  {
    family: "Cormorant Garamond",
    style: "italic",
    weight: 400,
    files: {
      cyrillic: cormorantItalicCyrillic,
      "cyrillic-ext": cormorantItalicCyrillicExt,
      latin: cormorantItalicLatin,
      "latin-ext": cormorantItalicLatinExt,
    },
  },
  {
    family: "Raleway",
    style: "normal",
    weight: 300,
    files: {
      cyrillic: ralewayCyrillic,
      "cyrillic-ext": ralewayCyrillicExt,
      latin: ralewayLatin,
      "latin-ext": ralewayLatinExt,
    },
  },
];

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what}: timeout ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function fileToBase64(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`font ${url}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

let fontCssPromise: Promise<string> | null = null;

/**
 * CSS со шрифтами сертификата, вшитыми в сам текст (data:-ссылки) — берутся с
 * нашего же сайта (~200 КБ, кэшируются), а не с Google Fonts. Раньше
 * html-to-image при сборке файла шёл в Google за CSS и за каждым из ~48
 * файлов шрифтов (около 1 МБ) и ждал их без ограничения по времени: на
 * слабом мобильном интернете хватало одного зависшего запроса, и кнопка
 * «Скачать» оставалась на «Готовим файл…» навсегда.
 */
function getCertificateFontCss(): Promise<string> {
  if (!fontCssPromise) {
    fontCssPromise = (async () => {
      const blocks = await Promise.all(
        FACES.flatMap((face) =>
          (Object.keys(RANGES) as Array<keyof typeof RANGES>).map(async (subset) => {
            const base64 = await fileToBase64(face.files[subset]);
            return `@font-face{font-family:"${face.family}";font-style:${face.style};font-weight:${face.weight};font-display:block;src:url(data:font/woff2;base64,${base64}) format("woff2");unicode-range:${RANGES[subset]}}`;
          }),
        ),
      );
      return blocks.join("\n");
    })().catch((err) => {
      fontCssPromise = null;
      throw err;
    });
  }
  return fontCssPromise;
}

/** Заранее готовим шрифты в фоне (не ждём, пока клиент дойдёт до «Скачать»). */
export function warmUpCertificateFonts(): void {
  void getCertificateFontCss().catch(() => undefined);
}

/** Ждём, пока все картинки внутри карточки реально загрузятся и раскодируются. */
async function waitForImages(node: HTMLElement): Promise<void> {
  const imgs = Array.from(node.querySelectorAll("img"));
  await Promise.all(
    imgs.map(async (img) => {
      if (!img.complete) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, IMAGE_WAIT_MS);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          img.addEventListener("load", done, { once: true });
          img.addEventListener("error", done, { once: true });
        });
      }
      // decode() в Safari иногда не завершается — не ждём его дольше 3 секунд.
      await withTimeout(img.decode(), DECODE_WAIT_MS, "img.decode").catch(() => undefined);
    }),
  );
  if (imgs.some((img) => !img.complete || img.naturalWidth === 0)) {
    throw new Error("certificate image is not loaded");
  }
}

/** Повторно запрашиваем битые картинки (обрыв на слабой мобильной сети). */
function reloadBrokenImages(node: HTMLElement): void {
  for (const img of node.querySelectorAll("img")) {
    if (img.complete && img.naturalWidth === 0) {
      const base = img.src.split("?")[0];
      img.src = `${base}?retry=${Date.now()}`;
    }
  }
}

/**
 * Готовая PNG-картинка сертификата из его карточки на экране.
 *
 * Не зависит от сторонних серверов: шрифты берутся с нашего сайта (см.
 * getCertificateFontCss). Если и они по какой-то причине не загрузились за
 * 8 секунд — файл всё равно делается, на запасных шрифтах (skipFonts), а не
 * зависает. Без cacheBust: он заставлял заново скачивать картинку дизайна
 * мимо кэша. На каждый шаг есть предел по времени и одна повторная попытка.
 */
export async function renderCertificateImage(node: HTMLElement): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (attempt > 0) reloadBrokenImages(node);
      await waitForImages(node);
      let fontOptions: { fontEmbedCSS: string } | { skipFonts: true };
      try {
        fontOptions = { fontEmbedCSS: await withTimeout(getCertificateFontCss(), FONT_WAIT_MS, "fonts") };
      } catch (err) {
        console.error("Certificate fonts unavailable, rendering with fallback fonts:", err);
        fontOptions = { skipFonts: true };
      }
      return await withTimeout(
        toPng(node, { pixelRatio: 2, backgroundColor: "#f4efe6", ...fontOptions }),
        RENDER_WAIT_MS,
        "toPng",
      );
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}
