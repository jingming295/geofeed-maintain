// Draws the picture a shared link shows, one for each language of the landing
// page: public/preview/<language>.png, 1200 × 630 (DESIGN.md "公开页 · Share
// preview"). The files are committed, because the servers that show them have no
// fonts to draw with. Run it again after changing the page's heading, the logo,
// the site's colours or the address strip: all of them are read from where the
// site keeps them, and none is repeated here.
//
//   PLAYWRIGHT_MODULE=<playwright> CHROMIUM_EXECUTABLE=<chromium> \
//     npx tsx scripts/draw-previews.mjs <folder with the fonts>
//
// The fonts are open ones (SIL Open Font License) and stay out of the repository.
// The folder holds two files from https://github.com/google/fonts:
//   Inter.ttf       ofl/inter/Inter[opsz,wght].ttf
//   NotoSansSC.ttf  ofl/notosanssc/NotoSansSC[wght].ttf
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripRuns } from "../src/content/demo.ts";
import {
  languages,
  pageVersion,
  pageVersions,
} from "../src/content/public-pages.ts";

const width = 1200;
const height = 630;
const fonts = ["Inter.ttf", "NotoSansSC.ttf"];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const folder = process.argv[2];
assert.ok(folder, "say which folder the fonts are in");

// The page's own light colours, straight from the stylesheet.
const colours = readFileSync(
  path.join(root, "src/app/globals.css"),
  "utf8",
).match(/^:root \{[\s\S]*?^\}/m)?.[0];
assert.ok(colours, "globals.css has no :root block");

// The logo, from the site's own icon.
const mark = readFileSync(path.join(root, "src/app/icon.svg"), "utf8");

const strip = stripRuns
  .map(
    ({ blocks, tone }) =>
      `<span style="flex:${blocks}">${`<i style="background:var(--geo-${tone})"></i>`.repeat(blocks)}</span>`,
  )
  .join("");

const picture = (language) => {
  const { heading } = pageVersion("home", language);
  // Chinese breaks after its comma, English where the lines come out even.
  const lines = heading
    .split(/(?<=，)/)
    .map((line) => `<b>${line}</b>`)
    .join("");
  return `<!doctype html>
<html lang="${languages[language].tag}">
<meta charset="utf-8">
<style>
  @font-face { font-family: Latin; src: url(/Inter.ttf); font-weight: 100 900 }
  @font-face { font-family: Han; src: url(/NotoSansSC.ttf); font-weight: 100 900 }
  ${colours}
  * { box-sizing: border-box; margin: 0; font-weight: inherit }
  body {
    display: flex; flex-direction: column; justify-content: space-between;
    width: ${width}px; height: ${height}px; padding: 60px 0 68px; overflow: hidden;
    background: var(--background); color: var(--foreground); font-family: Latin, Han;
  }
  header { display: flex; align-items: center; gap: 18px; padding: 0 76px; font-size: 33px; font-weight: 600; letter-spacing: -.015em }
  header span { font-weight: 400; color: var(--ink-tertiary) }
  svg { width: 44px; height: 44px }
  h1 { padding: 0 72px; font-size: 90px; font-weight: 500; line-height: 1.12; letter-spacing: -.045em; text-wrap: balance }
  :lang(zh) h1 { font-size: 104px; line-height: 1.24; letter-spacing: -.02em }
  b { display: block }
  div { display: flex; gap: 5px; height: 92px; margin: 0 -21px }
  div span { display: flex; gap: 3px }
  i { flex: 1; border: 1.5px solid var(--block-edge); border-radius: 3px }
</style>
<header>${mark}<p>geofeed<span>/maintain</span></p></header>
<h1>${lines}</h1>
<div>${strip}</div>`;
};

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_MODULE ?? "playwright",
);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE,
});
try {
  const page = await browser.newPage({ viewport: { width, height } });
  // A site of its own that answers from memory and the font folder: nothing is
  // fetched from anywhere.
  let html = "";
  await page.route("**/*", (route) => {
    const name = path.basename(new URL(route.request().url()).pathname);
    return fonts.includes(name)
      ? route.fulfill({ path: path.join(folder, name) })
      : route.fulfill({ contentType: "text/html", body: html });
  });
  mkdirSync(path.join(root, "public/preview"), { recursive: true });
  for (const { language } of pageVersions("home")) {
    html = picture(language);
    await page.goto("http://preview.invalid/");
    // Without its fonts the picture would still come out, only wrong.
    const drawn = await page.evaluate(async () => {
      await document.fonts.ready;
      const loaded = [...document.fonts].filter(
        ({ status }) => status === "loaded",
      );
      const heading = document.querySelector("h1");
      return {
        loaded: loaded.map(({ family }) => family),
        lines:
          heading.getBoundingClientRect().height /
          parseFloat(getComputedStyle(heading).lineHeight),
        cut: heading.scrollWidth > heading.clientWidth,
      };
    });
    const needed = language === "zh" ? ["Latin", "Han"] : ["Latin"];
    assert.deepEqual(drawn.loaded, needed, `${language}: a font is missing`);
    assert.ok(
      Math.round(drawn.lines) === 2 && !drawn.cut,
      `${language}: the heading must fit on two lines`,
    );
    const file = languages[language].preview.path;
    await page.screenshot({ path: path.join(root, "public", file) });
    console.log(`public${file}`);
  }
} finally {
  await browser.close();
}
