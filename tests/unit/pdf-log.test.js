import { describe, it, expect, afterEach } from "vitest";
import { describePdfRenderer } from "../../controllers/cust.controller.js";

describe("[pdf] startup log line", () => {
  const saved = { p: process.env.PUPPETEER_EXECUTABLE_PATH, c: process.env.CHROME_PATH };
  afterEach(() => {
    if (saved.p === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH;
    else process.env.PUPPETEER_EXECUTABLE_PATH = saved.p;
    if (saved.c === undefined) delete process.env.CHROME_PATH;
    else process.env.CHROME_PATH = saved.c;
  });

  it("names Puppeteer's own Chrome by default and the PDFKit fallback", () => {
    delete process.env.PUPPETEER_EXECUTABLE_PATH;
    delete process.env.CHROME_PATH;
    const line = describePdfRenderer();
    expect(line).toMatch(/^\[pdf\] /);
    expect(line).toContain("chrome-headless-shell");
    expect(line).toContain("PDFKit fallback");
  });

  it("shows a configured executable path, ignoring snap Chromium", () => {
    process.env.PUPPETEER_EXECUTABLE_PATH = "/opt/chrome/chrome";
    expect(describePdfRenderer()).toContain("executablePath=/opt/chrome/chrome");
    process.env.PUPPETEER_EXECUTABLE_PATH = "/snap/bin/chromium";
    expect(describePdfRenderer()).toContain("chrome-headless-shell");
  });
});
