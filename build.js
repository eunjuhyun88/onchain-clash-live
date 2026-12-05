// 화면(src/ui.html, src/terminal.html)에 엔진·시뮬레이터를 넣어 public/ 아래 한 장씩으로 묶는다: node build.js
const fs = require('fs');
const path = require('path');
const d = __dirname;
const ui = fs.readFileSync(path.join(d, 'src', 'ui.html'), 'utf8');
const out = ui
  .replace('/*@ENGINE@*/', () => fs.readFileSync(path.join(d, 'engine.js'), 'utf8'))
  .replace('/*@SIM@*/', () => fs.readFileSync(path.join(d, 'sim.js'), 'utf8'));
if (out.includes('/*@')) throw new Error('placeholder left');
fs.mkdirSync(path.join(d, 'public'), { recursive: true });
fs.writeFileSync(path.join(d, 'public', 'app.html'), out);
console.log('public/app.html', out.length, 'chars');
// 선수 거래 화면(src/terminal.html) → public/terminal.html
const term = fs.readFileSync(path.join(d, 'src', 'terminal.html'), 'utf8').replace('/*@ENGINE@*/', () => fs.readFileSync(path.join(d, 'engine.js'), 'utf8'));
if (term.includes('/*@')) throw new Error('placeholder left in terminal');
fs.writeFileSync(path.join(d, 'public', 'terminal.html'), term);
console.log('public/terminal.html', term.length, 'chars');
