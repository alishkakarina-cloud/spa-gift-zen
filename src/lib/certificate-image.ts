import { toPng } from "html-to-image";

const IMAGE_WAIT_MS = 15000;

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
      await img.decode().catch(() => undefined);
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
 * Без cacheBust: он добавлял к адресу картинки дизайна метку времени, и
 * браузер скачивал 400 КБ заново мимо кэша прямо в момент сборки — на слабом
 * мобильном интернете это зависало или обрывалось, и дизайн в файле выходил
 * пустым. Картинка уже загружена на экране, берём её из кэша. Перед сборкой
 * ждём реальную загрузку дизайна; при сбое — одна повторная попытка.
 */
export async function renderCertificateImage(node: HTMLElement): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (attempt > 0) reloadBrokenImages(node);
      await waitForImages(node);
      return await toPng(node, { pixelRatio: 2, backgroundColor: "#f4efe6" });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}
