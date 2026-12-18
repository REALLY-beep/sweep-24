// Тема применяется до первой отрисовки, чтобы не было вспышки светлым экраном.
// Файл лежит в public/ и подключается внешним скриптом — это позволяет держать строгий CSP без 'unsafe-inline'.
(function () {
  try {
    var STORAGE_KEY = "sweep-24-theme";
    var t = localStorage.getItem(STORAGE_KEY);
    if (t !== "dark" && t !== "light") {
      t = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    document.documentElement.dataset.theme = t;
    document.documentElement.style.colorScheme = t;
  } catch (e) {}
})();
