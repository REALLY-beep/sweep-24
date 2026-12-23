import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SecretCipher } from "./telegramConnection";

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const PREFIX = "v1:";

function parseKey(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (/^[a-f0-9]{64}$/i.test(trimmed)) return Buffer.from(trimmed, "hex");
  try {
    const buf = Buffer.from(trimmed, "base64");
    if (buf.length === KEY_BYTES && buf.toString("base64").replace(/=+$/, "") === trimmed.replace(/=+$/, "")) {
      return buf;
    }
  } catch {
    // not valid base64
  }
  return null;
}

export function loadOrCreateSecretKey(root: string): Buffer {
  const fromEnv = process.env.SWEEP_SECRET_KEY;
  if (fromEnv) {
    const parsed = parseKey(fromEnv);
    if (!parsed) {
      throw new Error("SWEEP_SECRET_KEY должен быть 32-байтным ключом в hex (64 символа) или base64");
    }
    return parsed;
  }
  const keyPath = process.env.SWEEP_SECRET_KEY_FILE || path.join(root, "data", ".secret.key");
  if (fs.existsSync(keyPath)) {
    const parsed = parseKey(fs.readFileSync(keyPath, "utf8"));
    if (!parsed) {
      throw new Error(`Повреждённый файл ключа: ${keyPath}`);
    }
    return parsed;
  }
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  const key = crypto.randomBytes(KEY_BYTES);
  fs.writeFileSync(keyPath, key.toString("hex"), { mode: 0o600, flag: "wx" });
  return key;
}

export function createFileSecretCipher(root: string): SecretCipher {
  let cachedKey: Buffer | null = null;
  const getKey = () => {
    if (!cachedKey) cachedKey = loadOrCreateSecretKey(root);
    return cachedKey;
  };
  return {
    encrypt(plain: string): string {
      const key = getKey();
      const iv = crypto.randomBytes(IV_BYTES);
      const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
      const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${PREFIX}${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
    },
    decrypt(value: string): string {
      if (!value.startsWith(PREFIX)) throw new Error("Неподдерживаемый формат секрета");
      const parts = value.slice(PREFIX.length).split(".");
      if (parts.length !== 3) throw new Error("Повреждённый формат секрета");
      const [ivB64, tagB64, dataB64] = parts;
      const key = getKey();
      const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, "base64url"));
      decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
      const decrypted = Buffer.concat([decipher.update(Buffer.from(dataB64, "base64url")), decipher.final()]);
      return decrypted.toString("utf8");
    }
  };
}
