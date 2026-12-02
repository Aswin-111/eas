// One-off: draws ASCII 0x20–0x7E in a 12×24 dot cell (the size of a thermal
// printer's font A) with Chrome and stores the 1-bit glyphs in font-12x24.json,
// so rendering receipts needs no browser. Re-run only to change the font:
//   node e2e/printer/make-font.js
import { writeFileSync } from "fs";
import { fileURLToPath } from "url";
import puppeteer from "puppeteer";

const W = 12;
const H = 24;
const out = fileURLToPath(new URL("./font-12x24.json", import.meta.url));

const browser = await puppeteer.launch({ headless: "shell", args: ["--no-sandbox", "--font-render-hinting=none"] });
try {
  const page = await browser.newPage();
  const glyphs = await page.evaluate(
    ({ W, H }) => {
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const draw = (weight) => {
        const rows = {};
        for (let c = 0x20; c < 0x7f; c++) {
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, W, H);
          ctx.fillStyle = "#000";
          ctx.font = `${weight} 19px Consolas, "DejaVu Sans Mono", "Courier New", monospace`;
          ctx.textBaseline = "alphabetic";
          ctx.textAlign = "center";
          ctx.fillText(String.fromCharCode(c), W / 2, 18);
          const px = ctx.getImageData(0, 0, W, H).data;
          const bits = [];
          for (let i = 0; i < W * H; i++) bits.push(px[i * 4] < 128 ? 1 : 0);
          // Pack 8 dots per byte, row-major.
          const bytes = [];
          for (let i = 0; i < bits.length; i += 8) {
            let b = 0;
            for (let k = 0; k < 8; k++) b |= (bits[i + k] || 0) << (7 - k);
            bytes.push(b);
          }
          rows[c] = btoa(String.fromCharCode(...bytes));
        }
        return rows;
      };
      return { normal: draw("normal"), bold: draw("bold") };
    },
    { W, H }
  );
  writeFileSync(out, JSON.stringify({ width: W, height: H, ...glyphs }) + "\n");
  console.log(`Wrote ${out}`);
} finally {
  await browser.close();
}
