# 스폰서 로고

스폰서가 준 로고 파일(png·svg·webp·jpg)을 여기에 넣고 `config.json`의 `skins`에 적어요.

```json
"skins": { "aster": { "logo": "/logos/aster.svg" } }
```

- 파일 이름은 영문 소문자·숫자·`.`·`_`·`-`만 써요(예: `aster.svg`, `gmgn-dark.png`).
- 서버는 이 폴더의 그림만 내보내고, SVG 안의 스크립트는 돌지 않게 막아요.
- 받은 파일만 넣어요. 웹에서 가져온 로고나 비슷하게 그린 로고는 넣지 않아요.
