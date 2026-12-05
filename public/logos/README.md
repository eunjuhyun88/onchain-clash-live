# 스폰서 로고

스폰서가 준 로고 파일(png·svg·webp·jpg)을 여기에 넣고 `config.json`의 `skins`에 적어요.

```json
"skins": { "aster": { "logo": "/logos/aster.svg" } }
```

- 파일 이름은 영문 소문자·숫자·`.`·`_`·`-`만 써요(예: `aster.svg`, `gmgn-dark.png`).
- 서버는 이 폴더의 그림만 내보내고, SVG 안의 스크립트는 돌지 않게 막아요.
- 회사의 공식 자료(브랜드 키트·공식 사이트·공식 저장소)에서 받은 파일만 넣어요. 비슷하게 그린 로고는 넣지 않아요.
- 회사에서 정식 파일을 받으면 같은 이름으로 덮어쓰면 돼요.

## 지금 들어 있는 파일과 출처 (2026-12-06 받음)

| 파일 | 출처 | 메모 |
|---|---|---|
| hyperliquid-logo.svg | https://hyperliquid.xyz/ 머리말 SVG | 어두운 바탕용으로 채움색만 흰색으로 바꿈(원래 #03211C) |
| hyperliquid-icon.png | https://hyperliquid.xyz/apple-touch-icon.png | |
| aster-logo.svg | https://static.asterdexstatic.com/cloud-futures/static/images/aster/logo.svg | |
| aster-icon.svg | https://static.asterdexstatic.com/cloud-futures/static/images/aster/favicon.svg | |
| variational-logo.svg | https://variational.io/ 머리말 SVG | |
| variational-icon.png | https://variational.io/apple-icon.png | |
| bullet-logo.svg | https://bullet.xyz/ 머리말 SVG | currentColor를 흰색으로 바꿈 |
| bullet-icon.png | https://bullet.xyz/icon.png | 32×32라 작음 |
| gmgn-logo.svg | https://3168316658-files.gitbook.io/~/files/v0/b/gitbook-x-prod.appspot.com/o/spaces%2FcwvUtvEIyqrWZx7sPliY%2Fuploads%2FTflhfZ8u1LCJwZWYD1WM%2Flogo%20white.svg (공식 문서 docs.gmgn.ai/index/gmgn-logo) | |
| gmgn-icon.png | https://3168316658-files.gitbook.io/~/files/v0/b/gitbook-x-prod.appspot.com/o/spaces%2FcwvUtvEIyqrWZx7sPliY%2Ficon%2F7w8hnO27U3UqVWOzti01%2Flogo.png | |
| risex-logo.svg | https://www.rise.trade/assets/risex-big-logo.svg | 글자가 흰색이라 RISEx 스킨 바탕을 어둡게 바꿈 |
| risex-icon.png | https://www.rise.trade/icons/apple-touch-icon.png | |
| nouns-logo.svg | https://raw.githubusercontent.com/nounsDAO/nouns-monorepo/master/packages/nouns-webapp/public/brand-assets/color_noggles.svg | Nouns 공식 안경 마크(Nouns Korea 글자는 없음) |
| nouns-icon.png | https://nouns.wtf/apple-touch-icon.png | |
