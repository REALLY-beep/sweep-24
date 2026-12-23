import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRadar } from "./runtime";
import { createFileSecretCipher } from "./services/secretCipher";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

try {
  const instance = await startRadar({
    root: ROOT,
    distDir: path.join(ROOT, "dist"),
    secretCipher: createFileSecretCipher(ROOT)
  });
  console.log(`[sweep] API и веб-пульт: ${instance.url}${instance.hasDist ? "" : " (сборка веба не найдена — запустите npm run build или npm run dev)"}`);

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
} catch (err) {
  console.error("[sweep] не удалось запустить сервер:", (err as Error).message);
  process.exit(1);
}
