import { APP_VERSION } from "../lib/build";
import { cx } from "../lib/format";

/**
 * Видимая метка версии в пульте, на лендинге, в обучении и окне статуса.
 * Заменяет прежнюю метку публичной беты после релиза 1.0.
 */
export function VersionBadge({
  size = "md",
  className,
  title = `Версия ${APP_VERSION} · публичный релиз`
}: {
  size?: "sm" | "md";
  className?: string;
  title?: string;
}) {
  return (
    <span
      className={cx("version-badge", size === "sm" && "version-badge--sm", className)}
      title={title}
      aria-label={title}
    >
      v{APP_VERSION}
    </span>
  );
}
