const { app, BrowserWindow, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tiro-selection-'));
app.setPath('userData', path.join(tmp, 'profile'));
if (process.env.TIRO_SMOKE_VECTOR === '1') {
  const cache = process.env.TIRO_EMBEDDING_CACHE || path.join(require('node:os').tmpdir(), 'tiro-public-embedding-model');
  fs.cpSync(cache, path.join(tmp, 'profile', 'embedding-models'), { recursive: true });
}
const pdfPath = path.join(tmp, 'index-test.pdf');
const stream = 'BT /F1 18 Tf 50 700 Td (Gradient descent minimizes an objective function.) Tj 0 -28 Td (Each step follows the negative gradient.) Tj ET';
const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
let pdf = '%PDF-1.4\n', offsets = [0];
objects.forEach((obj, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i+1} 0 obj\n${obj}\nendobj\n`; });
const xref = Buffer.byteLength(pdf);
pdf += `xref\n0 6\n0000000000 65535 f \n` + offsets.slice(1).map(n => `${String(n).padStart(10,'0')} 00000 n \n`).join('') + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
fs.writeFileSync(pdfPath, pdf);
dialog.showOpenDialog = async options => ({ canceled:false, filePaths:[options.properties.includes('openDirectory') ? path.resolve(__dirname, '..') : pdfPath] });
require(process.env.TIRO_SMOKE_MAIN || path.resolve(__dirname, '../out/main/index.js'));
const delay = ms => new Promise(r => setTimeout(r,ms));
const assert = require('node:assert/strict');
(async () => {
  await app.whenReady();
  let win;
  for (let i = 0; i < 100; i++) {
    win = BrowserWindow.getAllWindows()[0];
    if (win && !win.webContents.isLoading()) break;
    await delay(100);
  }
  const ui = code => win.webContents.executeJavaScript(code);
  const mouseClick = async selector => {
    const point = await ui(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top+r.height/2) }; })()`);
    win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
    win.webContents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 });
  };
  const waitFor = async code => {
    for (let i = 0; i < 150; i++) { if (await ui(code)) return; await delay(100); }
    throw Error('Timed out: ' + code);
  };
  await waitFor("!![...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Choose a file')");
  await ui("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Choose a file').click()");
  await waitFor("!!document.querySelector('.textLayer span') && !document.querySelector('.page-loading')");
  const line = await ui(`(() => {
    const span = document.querySelector('.textLayer span');
    const r = span.getBoundingClientRect();
    const last = [...document.querySelectorAll('.textLayer span')].filter(el => el.textContent.trim()).at(-1).getBoundingClientRect();
    const x = Math.round(r.left + 3), y = Math.round(r.top + r.height / 2);
    return { x, y, endX: Math.round(last.left + last.width * 0.7), endY: Math.round(last.top + last.height / 2), hit: document.elementFromPoint(x,y)?.className,
      selectable: !!document.elementFromPoint(x,y)?.closest('.textLayer') };
  })()`);
  assert.ok(line.selectable, 'Text is blocked by overlay: ' + line.hit);
  win.focus();
  win.webContents.sendInputEvent({ type: 'mouseDown', x: line.x, y: line.y, button: 'left', clickCount: 1 });
  for (let x = line.x; x <= line.endX; x += 5) {
    win.webContents.sendInputEvent({ type: 'mouseMove', x, y: Math.round(line.y + (line.endY-line.y)*(x-line.x)/(line.endX-line.x)), buttons: ['left'] });
  }
  win.webContents.sendInputEvent({ type: 'mouseUp', x: line.endX, y: line.endY, button: 'left', clickCount: 1 });
  await waitFor("!!document.querySelector('.selection-menu')");
  assert.match(await ui('window.getSelection().toString()'), /Gradient/);
  assert.match(await ui('window.getSelection().toString()'), /Each step/);
  await delay(160);
  await mouseClick('.selection-menu .chip-mark');
  await waitFor("!!document.querySelector('.mark')");
  assert.equal(await ui("!!document.querySelector('.selection-menu')"), false);
  const geometry = await ui(`(() => {
    const mark = document.querySelector('.mark').getBoundingClientRect();
    const text = document.querySelector('.textLayer span').getBoundingClientRect();
    return { top: Math.abs(mark.top - text.top), height: mark.height, textHeight: text.height };
  })()`);
  assert.ok(geometry.top < 3, JSON.stringify(geometry));
  assert.ok(geometry.height < geometry.textHeight * 1.5, JSON.stringify(geometry));
  const savedKey = 'tiro:doc:' + encodeURIComponent(pdfPath);
  await waitFor(`JSON.parse(localStorage.getItem(${JSON.stringify(savedKey)}))?.highlights?.length === 1`);
  await ui("[...document.querySelectorAll('button')].find(b => b.getAttribute('role') === 'tab' && b.textContent.trim().startsWith('Marks')).click()");
  await waitFor("document.body.innerText.includes('Gradient')");
  await waitFor("!!document.querySelector('.mark-actions button')");
  await mouseClick('.mark-actions button');
  await waitFor("!!document.querySelector('.composer-quote')");
  assert.match(await ui("document.querySelector('.composer-quote').textContent"), /Gradient/);
  await mouseClick('.composer-quote-drop');
  win.webContents.sendInputEvent({ type: 'mouseDown', x: line.x, y: line.y, button: 'left', clickCount: 1 });
  for (let x = line.x; x <= line.endX; x += 5) {
    win.webContents.sendInputEvent({ type: 'mouseMove', x, y: Math.round(line.y + (line.endY-line.y)*(x-line.x)/(line.endX-line.x)), buttons: ['left'] });
  }
  win.webContents.sendInputEvent({ type: 'mouseUp', x: line.endX, y: line.endY, button: 'left', clickCount: 1 });
  await waitFor("!!document.querySelector('.selection-menu')");
  await delay(160);
  await mouseClick('.selection-menu button:last-child');
  await waitFor("!!document.querySelector('.composer-quote')");
  assert.match(await ui("document.querySelector('.composer-quote').textContent"), /Gradient/);
  if (process.env.TIRO_SMOKE_VECTOR === '1') {
    await mouseClick('.index-row button');
    await waitFor("document.querySelector('.index-row')?.textContent.includes('this document is indexed')");
    const status = await ui(`window.tiro.indexedScope(${JSON.stringify(pdfPath)})`);
    assert.equal(status.semantic, true);
    const directory = path.join(tmp, 'profile', 'document-index');
    const snapshot = JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8'));
    assert.equal(snapshot.vectors.dimensions, 384);
    assert.equal(snapshot.vectors.values.length, snapshot.passages.length);
    console.log('PASS: packaged Electron app builds and persists personal vectors using cached local model files.');
  }
  console.log('PASS: native mouse click on floating Ask pins the selected snippet in the sidebar.');
  console.log('PASS: selected text saves as a mark and its Ask action pins the snippet in the sidebar, without a configured model.');
  console.log('PASS: native mouse drag selects PDF text, opens Highlight, and creates a correctly placed saved mark.');
  fs.writeFileSync(path.join(tmp, 'highlight.png'), (await win.webContents.capturePage()).toPNG());
  console.log('Screenshot: ' + path.join(tmp, 'highlight.png'));
  app.exit(0);
})().catch(error => { console.error(error); app.exit(1); });
setTimeout(() => { console.error('Selection smoke timeout'); app.exit(1); }, 45000);
