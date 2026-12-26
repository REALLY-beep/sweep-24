import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LISTING_REPORT_REASON_LABELS } from "../../shared/reports";
import { ListingReportDialog } from "./ListingReportDialog";

describe("ListingReportDialog: разметка окна жалобы", () => {
  it("показывает причины, комментарий, доступное имя и кнопки", () => {
    const html = renderToStaticMarkup(
      createElement(ListingReportDialog, {
        listing: { id: "lot-1", title: "iPhone 13 <script>alert(1)</script>" },
        onClose: vi.fn(),
        onSubmitted: vi.fn()
      })
    );
    expect(html).toContain('class="report-modal"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="report-dialog-title"');
    expect(html).toContain('aria-describedby="report-dialog-desc"');
    expect(html).toContain('id="report-dialog-title"');
    expect(html).toContain("Пожаловаться на объявление");
    expect(html).toContain("ЖАЛОБА НА ОБЪЯВЛЕНИЕ · ID lot-1");
    expect(html).toContain("iPhone 13 &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain('aria-label="Закрыть окно жалобы"');

    for (const label of Object.values(LISTING_REPORT_REASON_LABELS)) {
      expect(html).toContain(label);
    }
    expect(html.match(/type="radio"/g)).toHaveLength(5);
    expect(html.match(/name="report-reason"/g)).toHaveLength(5);
    for (const reason of ["scam", "spam", "irrelevant", "duplicate", "other"]) {
      expect(html).toContain(`value="${reason}"`);
    }
    expect(html.toLowerCase()).toContain('maxlength="500"');
    expect(html).toContain("0/500");
    expect(html).toContain("Проверяем, есть ли уже ваша жалоба…");
    expect(html).toContain("ОТПРАВИТЬ ЖАЛОБУ");
    expect(html).toContain("ОТМЕНА");
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
    expect(html).toContain("Жалоба уйдёт владельцу в админ-панель");
    expect(html).not.toContain("role=\"status\" tabindex");
  });
});
