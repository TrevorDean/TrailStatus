// Layout tests in a real browser (Chromium and WebKit — every iPhone browser
// is WebKit). The jsdom harnesses in verify/ never load the CSS, so they cannot
// see any of this. Each test here is named after the bug that made it exist.
//
//   npx playwright test            # both browsers
//   npx playwright test --project=webkit
import { test, expect } from "@playwright/test";
import { loadPage } from "./fixtures.mjs";

const MOBILE = 375;
const DESKTOP = 1280;

// Runs in the page. For each element, shows its popup, then checks two things:
//   - nothing covers it and nothing clips it: elementFromPoint at its centre
//     and four inset corners must land on the popup itself. A popup cut off by
//     a card's overflow, or drawn under another panel, fails here;
//   - it is inside the window sideways.
// The popup is made hit-testable only while it is the one under test (popups
// are pointer-events: none, and a hidden one would otherwise steal hits).
// `kind` is "after" for a ::after tooltip on the element, or "tip" for the
// row's .trail-stats-tip, shown by focusing the trail name.
async function popupProblems(page, selector, kind) {
  return page.evaluate(({ selector, kind }) => {
    const style = document.createElement("style");
    style.textContent = "[data-probe]::after { pointer-events: auto !important; } .trail-stats-tip[data-probe] { pointer-events: auto !important; }";
    document.head.appendChild(style);
    const problems = [];
    const els = document.querySelectorAll(selector);
    // A selector that matched nothing would otherwise pass without testing anything.
    if (!els.length) problems.push(`nothing matched ${selector}`);
    for (const el of els) {
      const row = el.closest(".trail-row");
      const key = row?.dataset.key || "?";
      const target = kind === "tip" ? row.querySelector(".trail-stats-tip") : el;
      if (!target) continue;
      target.setAttribute("data-probe", "");
      // Scroll the WINDOW only, and focus without scrolling. scrollIntoView()
      // also scrolls a card with overflow: hidden from the inside, until the
      // clipped tooltip fits — which hid the very bug these tests are for.
      const r0 = el.getBoundingClientRect();
      window.scrollBy(0, r0.top - window.innerHeight / 2);
      el.focus({ preventScroll: true });
      let rect;
      if (kind === "tip") {
        rect = target.getBoundingClientRect();
        if (getComputedStyle(target).opacity !== "1") problems.push(`${key}: stats tip did not show`);
      } else {
        const s = getComputedStyle(el, "::after");
        if (s.opacity !== "1") problems.push(`${key}: tooltip did not show`);
        const r = el.getBoundingClientRect();
        const px = (v) => parseFloat(v) || 0;
        const left = r.left + px(s.left), top = r.top + px(s.top);
        const width = px(s.width) + px(s.paddingLeft) + px(s.paddingRight);
        const height = px(s.height) + px(s.paddingTop) + px(s.paddingBottom);
        rect = { left, top, right: left + width, bottom: top + height, width, height };
      }
      if (rect.left < 0 || rect.right > window.innerWidth) {
        problems.push(`${key}: runs off the window sideways (${Math.round(rect.left)}..${Math.round(rect.right)} of ${window.innerWidth})`);
      }
      const inset = 4;
      const points = [
        [rect.left + rect.width / 2, rect.top + rect.height / 2],
        [rect.left + inset, rect.top + inset], [rect.right - inset, rect.top + inset],
        [rect.left + inset, rect.bottom - inset], [rect.right - inset, rect.bottom - inset]
      ];
      const covered = points.filter(([x, y]) => {
        if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return false;
        const hit = document.elementFromPoint(x, y);
        return !(hit === target || target.contains(hit));
      });
      if (covered.length) {
        const [x, y] = covered[0];
        const hit = document.elementFromPoint(x, y);
        problems.push(`${key}: ${covered.length} of 5 points hidden — e.g. under <${hit?.tagName.toLowerCase()} class="${hit?.className}">`);
      }
      target.removeAttribute("data-probe");
      el.blur();
    }
    style.remove();
    return problems;
  }, { selector, kind });
}

test.describe("the page never scrolls sideways", () => {
  // 760-1000 px once overflowed: the list rows were wider than their table.
  for (const width of [375, 600, 768, 900, 1100, 1400]) {
    test(`at ${width}px`, async ({ page }) => {
      await loadPage(page, { width });
      // Rechecked for up to 3 s: under load WebKit sometimes measured mid-layout.
      // An overflow that stays is the bug, and fails naming what sticks out.
      const overflow = () => page.evaluate(() => {
        const excess = document.documentElement.scrollWidth - window.innerWidth;
        if (excess <= 0) return null;
        const wide = [...document.querySelectorAll("body *")]
          .map((e) => ({ e, r: e.getBoundingClientRect() }))
          .filter(({ r }) => r.right > window.innerWidth + 1 && r.width > 0)
          .sort((a, b) => b.r.right - a.r.right)
          .slice(0, 4)
          .map(({ e, r }) => `<${e.tagName.toLowerCase()} class="${String(e.className).slice(0, 40)}"> right edge ${Math.round(r.right)}`);
        return { excess, wide };
      });
      await expect.poll(overflow, { message: `page wider than its ${width}px window`, timeout: 3000 }).toBeNull();
    });
  }
});

test.describe("popups are fully visible", () => {
  // 2026-12-20: the "No recent update" tooltip opened downward and the card's
  // bottom edge cut it off on a section's last row.
  // Twice: as a normal day looks, and the tight case — no estimate lines (so
  // little room under the date) and text at 125%, as with a phone's
  // larger-text setting.
  for (const width of [320, MOBILE, DESKTOP]) {
    for (const tight of [false, true]) {
      test(`"No recent update" tooltip on every row at ${width}px${tight ? ", tight" : ""}`, async ({ page }) => {
        await loadPage(page, tight ? { width, predictions: false, textScale: 1.25 } : { width });
        expect(await popupProblems(page, ".trail-row .stale-date", "after")).toEqual([]);
      });
    }
  }

  test(`all-weather note tooltip at ${DESKTOP}px and ${MOBILE}px`, async ({ page }) => {
    await loadPage(page, { width: DESKTOP });
    expect(await popupProblems(page, ".trail-row .updated-note", "after")).toEqual([]);
    await page.setViewportSize({ width: MOBILE, height: 900 });
    expect(await popupProblems(page, ".trail-row .updated-note", "after")).toEqual([]);
  });

  // 2026-12-19: the table's overflow: hidden cut off the hover stats tip of a
  // section's last rows.
  test(`desktop hover stats tip on every row at ${DESKTOP}px`, async ({ page }) => {
    await loadPage(page, { width: DESKTOP });
    expect(await popupProblems(page, ".trail-row .trail-name", "tip")).toEqual([]);
  });

  // 2026-12-20: with a row's ⓘ stats panel open on a phone, the panel was drawn
  // over the "No recent update" tooltip.
  test(`tooltip with the stats panel open at ${MOBILE}px`, async ({ page }) => {
    await loadPage(page, { width: MOBILE });
    const opened = await page.evaluate(() => {
      const btns = [...document.querySelectorAll(".trail-row .stats-btn")];
      btns.forEach((b) => b.click());
      return document.querySelectorAll(".trail-row.stats-open").length;
    });
    expect(opened).toBeGreaterThan(40);
    expect(await popupProblems(page, ".trail-row.stats-open .stale-date", "after")).toEqual([]);
  });
});
