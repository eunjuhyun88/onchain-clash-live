// 화면(src/ui.html)에 엔진·시뮬레이터를 넣어 public/app.html 한 장으로 묶는다: node build.js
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
