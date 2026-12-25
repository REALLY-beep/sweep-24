import qrcode from "qrcode-generator";

export interface QrSvgPath {
  /** Сторона квадратной матрицы с учётом тихой зоны (в модулях). */
  size: number;
  /** SVG path всех тёмных модулей; начало координат в (0, 0), 1 модуль = 1 единица. */
  path: string;
}

const QUIET_ZONE = 4;

/**
 * Строит локально (без внешних сервисов и запросов) SVG path QR-кода.
 * Тихая зона 4 модуля добавляется к размеру, чтобы код уверенно сканировался.
 */
export function qrSvgPath(text: string, errorCorrection: "L" | "M" | "Q" | "H" = "M"): QrSvgPath {
  const qr = qrcode(0, errorCorrection);
  qr.addData(text, "Byte");
  qr.make();
  const count = qr.getModuleCount();
  const chunks: string[] = [];
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) {
        chunks.push(`M${col + QUIET_ZONE} ${row + QUIET_ZONE}h1v1h-1z`);
      }
    }
  }
  return { size: count + QUIET_ZONE * 2, path: chunks.join("") };
}
