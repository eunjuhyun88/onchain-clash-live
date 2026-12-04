#!/usr/bin/env bash
# Oracle Cloud 무료 서버(Ubuntu 22.04/24.04, ARM·x86 모두)에 Onchain Clash 경기 서버를 올린다.
# 사용: 압축을 푼 폴더에서  sudo bash deploy/oracle-setup.sh clash.도메인   (도메인 없이 시험만: sudo bash deploy/oracle-setup.sh)
# 하는 일: Node 22 설치 → /opt/onchain-clash 복사 → 서버 자동 실행(꺼져도 다시 켜짐) → 방화벽 80·443 열기 → (도메인이 있으면) Caddy로 HTTPS
set -euo pipefail
DOMAIN="${1:-}"
APP=/opt/onchain-clash
SRC="$(cd "$(dirname "$0")/.." && pwd)"
[ "$(id -u)" = 0 ] || { echo "sudo로 실행해 주세요"; exit 1; }

echo "[1/5] Node 22"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
node --version

echo "[2/5] 파일 복사 → $APP"
id clash >/dev/null 2>&1 || useradd --system --home "$APP" --shell /usr/sbin/nologin clash
mkdir -p "$APP/data"
cp -r "$SRC"/server.js "$SRC"/feeds.js "$SRC"/engine.js "$SRC"/sim.js "$SRC"/build.js "$SRC"/package.json "$SRC"/public "$SRC"/src "$APP"/
[ -f "$APP/config.json" ] || cp "$SRC/config.json" "$APP/config.json"   # 이미 고친 설정은 덮어쓰지 않는다
chown -R clash:clash "$APP"

echo "[3/5] 자동 실행(systemd)"
cat > /etc/systemd/system/onchain-clash.service <<UNIT
[Unit]
Description=Onchain Clash match server
After=network-online.target
Wants=network-online.target

[Service]
User=clash
WorkingDirectory=$APP
ExecStart=/usr/bin/node server.js --online --port 8080
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now onchain-clash

echo "[4/5] 방화벽(Oracle 우분투 이미지는 기본으로 80·443을 막아 둔다)"
for p in 80 443; do iptables -C INPUT -p tcp --dport $p -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport $p -j ACCEPT; done
if command -v netfilter-persistent >/dev/null; then netfilter-persistent save; else apt-get install -y iptables-persistent && netfilter-persistent save; fi

if [ -n "$DOMAIN" ]; then
  echo "[5/5] HTTPS: $DOMAIN (도메인 A 레코드가 이 서버 공인 IP를 가리켜야 해요)"
  if ! command -v caddy >/dev/null; then
    apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update && apt-get install -y caddy
  fi
  printf '%s {\n  reverse_proxy localhost:8080\n}\n' "$DOMAIN" > /etc/caddy/Caddyfile
  systemctl reload caddy || systemctl restart caddy
  URL="https://$DOMAIN"
else
  echo "[5/5] 도메인 없이: 8080을 바로 엽니다(시험용, HTTPS 아님)"
  iptables -C INPUT -p tcp --dport 8080 -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport 8080 -j ACCEPT
  netfilter-persistent save
  URL="http://$(curl -fsS https://ifconfig.me || echo 서버IP):8080"
fi

sleep 3
echo
echo "끝났어요 → $URL"
echo "운영·좌석 코드: sudo cat $APP/data/codes.txt"
echo "로그 보기: journalctl -u onchain-clash -f    다시 시작: sudo systemctl restart onchain-clash"
echo "Oracle 콘솔의 보안 목록(Security List)에서도 80·443(도메인 없으면 8080) 들어오는 것을 열어 두어야 해요."
