// node test/svg2png.mjs in.svg out.png
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const [inp, out] = process.argv.slice(2);
const svg = fs.readFileSync(inp, 'utf8');
const w = +/width="(\d+)"/.exec(svg)[1], h = +/height="(\d+)"/.exec(svg)[1];
const b = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'], headless: 'new' });
const p = await b.newPage();
await p.setViewport({ width: w, height: h, deviceScaleFactor: 1.5 });
await p.setContent(`<html><body style="margin:0">${svg}</body></html>`);
await p.screenshot({ path: out });
await b.close();
