// 화면(src/ui.html, src/terminal.html)에 엔진·시뮬레이터를 넣어 public/ 아래 한 장씩으로 묶는다: node build.js
const fs = require('fs');
const path = require('path');
const d = __dirname;
const ui = fs.readFileSync(path.join(d, 'src', 'ui.html'), 'utf8');
const out = ui
  .replace('/*@ENGINE@*/', () => fs.readFileSync(path.join(d, 'engine.js'), 'utf8'))
  .replace('/*@SIM@*/', () => fs.readFileSync(path.join(d, 'sim.js'), 'utf8'))
  .replace('/*@DIRECTOR@*/', () => fs.readFileSync(path.join(d, 'director.js'), 'utf8'));
if (out.includes('/*@')) throw new Error('placeholder left');
fs.mkdirSync(path.join(d, 'public'), { recursive: true });
fs.writeFileSync(path.join(d, 'public', 'app.html'), out);
console.log('public/app.html', out.length, 'chars');
// 선수 거래 화면(src/terminal.html) → public/terminal.html
const term = fs.readFileSync(path.join(d, 'src', 'terminal.html'), 'utf8').replace('/*@ENGINE@*/', () => fs.readFileSync(path.join(d, 'engine.js'), 'utf8'));
if (term.includes('/*@')) throw new Error('placeholder left in terminal');
fs.writeFileSync(path.join(d, 'public', 'terminal.html'), term);
console.log('public/terminal.html', term.length, 'chars');
// 시청 페이지(src/watch.html) → public/watch.html
const watch = fs.readFileSync(path.join(d, 'src', 'watch.html'), 'utf8').replace('/*@ENGINE@*/', () => fs.readFileSync(path.join(d, 'engine.js'), 'utf8'));
if (watch.includes('/*@')) throw new Error('placeholder left in watch');
fs.writeFileSync(path.join(d, 'public', 'watch.html'), watch);
console.log('public/watch.html', watch.length, 'chars');
// 현장 점검 화면(src/check.html) → public/check.html
fs.copyFileSync(path.join(d, 'src', 'check.html'), path.join(d, 'public', 'check.html'));
console.log('public/check.html');
// 공개 데모(아티팩트)용 한 장: 서버가 없으니 글꼴을 jsDelivr(fontsource, 같은 판)에서 받는다 → dist/demo.html
const CDN_FONTS = [
  'https://cdn.jsdelivr.net/npm/@fontsource-variable/noto-sans-kr@5.3.1/index.css',
  'https://cdn.jsdelivr.net/npm/@fontsource/do-hyeon@5.3.0/400.css',
  'https://cdn.jsdelivr.net/npm/@fontsource/londrina-solid@5.3.0/400.css',
  'https://cdn.jsdelivr.net/npm/@fontsource/londrina-solid@5.3.0/900.css'
].map((u) => `<link rel="stylesheet" href="${u}">`).join('\n');
const LOCAL_FONTS = '<link rel="stylesheet" href="/fonts/fonts.css">';
if (!out.includes(LOCAL_FONTS)) throw new Error('font link missing in app.html');
fs.mkdirSync(path.join(d, 'dist'), { recursive: true });
fs.writeFileSync(path.join(d, 'dist', 'demo.html'), out.replace(LOCAL_FONTS, () => CDN_FONTS));
console.log('dist/demo.html (공개 데모용)');
