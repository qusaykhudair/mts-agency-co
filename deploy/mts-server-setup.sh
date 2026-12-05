#!/usr/bin/env bash
#
# MTS Agency store - one-time server setup (safe to run again).
#
#   scp "deploy/mts-server-setup.sh" qusay@72.60.125.51:/tmp/
#   scp ".env" qusay@72.60.125.51:/tmp/mts-agency.env
#   ssh -t qusay@72.60.125.51 "sudo bash /tmp/mts-server-setup.sh"
#
# What it does (everything for MTS lives in its own folder, port, service and nginx file,
# so the other apps on this server are not touched):
#   1. Node 22 inside /opt/mts-agency-node (the system Node is left alone), Chrome for the PDF invoices.
#   2. Clones the repo, installs dependencies, writes the server .env from your local .env.
#   3. systemd service "mts-agency" + a timer that deploys every new commit on `main` within a minute
#      (and rolls back by itself if the new version does not start).
#   4. nginx + a Let's Encrypt certificate for the origin address, which accepts only requests that
#      carry the secret header Vercel adds. The public site is the Vercel domain.
#
set -euo pipefail

# ------------------------------------------------------------------ settings
APP_NAME="mts-agency"
REPO="qusaykhudair/mts-agency-co"
BRANCH="main"
PUBLIC_URL="https://mts-agency-co.vercel.app"      # what visitors open (Vercel)
ORIGIN_HOST="${ORIGIN_HOST:-mts.72-60-125-51.sslip.io}" # what Vercel talks to (this server)
CERT_EMAIL="${CERT_EMAIL:-}"                        # optional: Let's Encrypt expiry notices
APP_USER="${APP_USER:-${SUDO_USER:-}}"

BASE=""; APP_DIR=""; DATA_DIR=""; UPLOAD_DIR=""; BIN_DIR=""
NODE_DIR="/opt/${APP_NAME}-node"
ENV_UPLOAD="/tmp/mts-agency.env"                    # the local .env, copied by scp

say()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok()   { printf '    \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '    \033[33m!\033[0m %s\n' "$*" >&2; }
die()  { printf '\n\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run it with sudo:  sudo bash $0"
[ -n "$APP_USER" ] && [ "$APP_USER" != "root" ] || die "Run it as your normal user through sudo (SUDO_USER is empty). Or: sudo APP_USER=qusay bash $0"
id "$APP_USER" >/dev/null 2>&1 || die "User $APP_USER does not exist"

APP_HOME="$(getent passwd "$APP_USER" | cut -d: -f6)"
BASE="$APP_HOME/apps/$APP_NAME"
APP_DIR="$BASE/app"; DATA_DIR="$BASE/data"; UPLOAD_DIR="$BASE/uploads"; BIN_DIR="$BASE/bin"
as_user() { sudo -u "$APP_USER" -H "$@"; }

# ------------------------------------------------------------------ 0. preflight
say "0/9  Preflight"
. /etc/os-release 2>/dev/null || true
ok "OS: ${PRETTY_NAME:-unknown}, arch: $(uname -m), user: $APP_USER"
command -v apt-get >/dev/null || die "This script supports Debian/Ubuntu (apt) only"
command -v systemctl >/dev/null || die "systemd is required"
SYSTEMCTL="$(command -v systemctl)"
# IPv6 listeners only where the server has IPv6, otherwise nginx refuses to load.
V6_80=""; V6_443=""
if [ -f /proc/net/if_inet6 ]; then V6_80="listen [::]:80;"; V6_443="listen [::]:443 ssl;"; fi

# Reuse the port from a previous run, otherwise take the first free one from 3100.
PORT=""
if [ -f "$APP_DIR/.env" ]; then PORT="$(grep -E '^PORT=' "$APP_DIR/.env" | tail -1 | cut -d= -f2 || true)"; fi
if [ -z "$PORT" ]; then
  for p in $(seq 3100 3199); do
    if ! ss -ltnH "sport = :$p" 2>/dev/null | grep -q .; then PORT="$p"; break; fi
  done
fi
[ -n "$PORT" ] || die "No free port found between 3100 and 3199"
ok "MTS will listen on 127.0.0.1:$PORT (not exposed to the internet, nginx forwards to it)"

if [ ! -f "$ENV_UPLOAD" ] && [ ! -f "$APP_DIR/.env" ]; then
  die "No .env found. Copy your local .env first:  scp .env $APP_USER@<server>:/tmp/mts-agency.env"
fi

# ------------------------------------------------------------------ 1. packages
say "1/9  System packages (only the missing ones, nothing is upgraded)"
export DEBIAN_FRONTEND=noninteractive
missing=()
for pkg in git curl ca-certificates openssl xz-utils fonts-dejavu-core; do
  dpkg -s "$pkg" >/dev/null 2>&1 || missing+=("$pkg")
done
# nginx and certbot may already be there from another source (snap, nginx.org repo): do not add a second copy.
command -v nginx   >/dev/null || missing+=(nginx)
command -v certbot >/dev/null || missing+=(certbot)
if [ "${#missing[@]}" -gt 0 ]; then
  apt-get update -y >/dev/null
  apt-get install -y --no-upgrade "${missing[@]}" >/dev/null
  ok "installed: ${missing[*]}"
else
  ok "all present"
fi
grep -rqs "conf.d/\*.conf" /etc/nginx/nginx.conf || die "/etc/nginx/nginx.conf does not include conf.d/*.conf - tell me and I will adapt the script"

# ------------------------------------------------------------------ 2. Node 22 (private copy)
say "2/9  Node.js 22 (private copy in $NODE_DIR)"
if [ ! -x "$NODE_DIR/bin/node" ]; then
  case "$(uname -m)" in x86_64) NA=x64 ;; aarch64) NA=arm64 ;; *) die "Unsupported CPU: $(uname -m)" ;; esac
  dist="https://nodejs.org/dist/latest-v22.x"
  sums="$(curl -fsSL "$dist/SHASUMS256.txt")"
  file="$(printf '%s\n' "$sums" | awk -v s="linux-$NA.tar.xz" '$2 ~ s {print $2; exit}')"
  sha="$(printf '%s\n' "$sums" | awk -v f="$file" '$2 == f {print $1}')"
  [ -n "$file" ] && [ -n "$sha" ] || die "Could not find the Node 22 download"
  curl -fsSL "$dist/$file" -o /tmp/mts-node.tar.xz
  echo "$sha  /tmp/mts-node.tar.xz" | sha256sum -c - >/dev/null || die "Node download checksum mismatch"
  mkdir -p "$NODE_DIR"
  tar -xJf /tmp/mts-node.tar.xz -C "$NODE_DIR" --strip-components=1
  rm -f /tmp/mts-node.tar.xz
fi
ok "node $("$NODE_DIR/bin/node" -v) (the site needs >= 22.13)"

# ------------------------------------------------------------------ 3. Chrome for PDF invoices
say "3/9  Chrome (prints invoices as PDF)"
CHROME=""
if [ -x /usr/bin/google-chrome-stable ]; then
  CHROME=/usr/bin/google-chrome-stable
elif [ "$(dpkg --print-architecture)" = "amd64" ]; then
  curl -fsSL https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o /tmp/mts-chrome.deb
  apt-get install -y /tmp/mts-chrome.deb >/dev/null
  rm -f /tmp/mts-chrome.deb
  CHROME=/usr/bin/google-chrome-stable
else
  apt-get install -y --no-upgrade chromium >/dev/null 2>&1 || true
  [ -x /usr/bin/chromium ] && CHROME=/usr/bin/chromium
fi
if [ -n "$CHROME" ]; then ok "using $CHROME"; else warn "no Chrome found - the store works, but invoices will not become PDF files until one is installed"; fi

# ------------------------------------------------------------------ 4. folders + git access
say "4/9  Folders and GitHub access"
install -d -o "$APP_USER" -g "$APP_USER" "$BASE" "$DATA_DIR" "$UPLOAD_DIR" "$BIN_DIR"

REMOTE="https://github.com/$REPO.git"
if as_user env GIT_TERMINAL_PROMPT=0 git ls-remote "$REMOTE" HEAD >/dev/null 2>&1; then
  ok "repository is readable over HTTPS (public) - no key needed"
else
  KEY="$APP_HOME/.ssh/${APP_NAME}_deploy"
  as_user install -d -m 700 "$APP_HOME/.ssh"
  [ -f "$KEY" ] || as_user ssh-keygen -q -t ed25519 -N "" -C "${APP_NAME}-server-deploy" -f "$KEY"
  if ! grep -qs "^Host github-$APP_NAME\$" "$APP_HOME/.ssh/config" 2>/dev/null; then
    as_user tee -a "$APP_HOME/.ssh/config" >/dev/null <<EOF

Host github-$APP_NAME
  HostName github.com
  User git
  IdentityFile $KEY
  IdentitiesOnly yes
  StrictHostKeyChecking accept-new
EOF
    as_user chmod 600 "$APP_HOME/.ssh/config"
  fi
  REMOTE="git@github-$APP_NAME:$REPO.git"
  if ! as_user git ls-remote "$REMOTE" HEAD >/dev/null 2>&1; then
    echo
    echo "The repository is private, so this server needs a read-only deploy key."
    echo "1) Open:  https://github.com/$REPO/settings/keys/new"
    echo "2) Title: MTS server    |    paste this key    |    leave 'Allow write access' OFF"
    echo
    cat "$KEY.pub"
    echo
    echo "3) Run the same setup command again."
    exit 2
  fi
  ok "deploy key works"
fi

# ------------------------------------------------------------------ 5. code + dependencies
say "5/9  Code and dependencies"
if [ -d "$APP_DIR/.git" ]; then
  as_user git -C "$APP_DIR" remote set-url origin "$REMOTE"
  as_user git -C "$APP_DIR" fetch --quiet origin "$BRANCH"
  as_user git -C "$APP_DIR" reset --hard --quiet "origin/$BRANCH"
else
  as_user git clone --quiet --branch "$BRANCH" "$REMOTE" "$APP_DIR"
fi
ok "at commit $(as_user git -C "$APP_DIR" rev-parse --short HEAD)"
as_user env PATH="$NODE_DIR/bin:$PATH" bash -c "cd '$APP_DIR' && npm ci --omit=dev --no-audit --no-fund --silent"
ok "dependencies installed"

# ------------------------------------------------------------------ 6. .env
say "6/9  Server .env"
if [ -f "$ENV_UPLOAD" ]; then
  tmp="$(mktemp)"
  # Keep KEY=value lines only, fix "KEY =" spacing, drop the settings this script owns, last duplicate wins.
  tr -d '\r' < "$ENV_UPLOAD" \
    | sed -E 's/^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=/\1=/' \
    | grep -E '^[A-Za-z_][A-Za-z0-9_]*=' \
    | grep -vE '^(PORT|NODE_ENV|APP_URL|TRUST_PROXY|DATA_DIR|UPLOAD_DIR|DB_FILE|CHROME_PATH|MAIL_TRANSPORT|RATE_LIMIT|DRIVE_BACKUP|ADMIN_RESET_PASSWORD)=' \
    | awk -F= '{ if (!($1 in seen)) { order[++n] = $1; seen[$1] = 1 } line[$1] = $0 } END { for (i = 1; i <= n; i++) print line[order[i]] }' \
    > "$tmp"
  {
    cat "$tmp"
    echo ""
    echo "# --- written by mts-server-setup.sh (server settings) ---"
    echo "NODE_ENV=production"
    echo "PORT=$PORT"
    echo "TRUST_PROXY=1"
    echo "APP_URL=$PUBLIC_URL"
    echo "DATA_DIR=$DATA_DIR"
    echo "UPLOAD_DIR=$UPLOAD_DIR"
    if [ -n "$CHROME" ]; then echo "CHROME_PATH=$CHROME"; fi
  } > "$APP_DIR/.env"
  rm -f "$tmp" "$ENV_UPLOAD"
  chown "$APP_USER:$APP_USER" "$APP_DIR/.env"; chmod 600 "$APP_DIR/.env"
  ok "written from your local .env (the copy in /tmp was deleted)"
else
  ok "keeping the existing $APP_DIR/.env"
fi
grep -q '^ADMIN_EMAIL=.\+' "$APP_DIR/.env" && grep -q '^ADMIN_PASSWORD=.\{8,\}' "$APP_DIR/.env" \
  || warn "ADMIN_EMAIL / ADMIN_PASSWORD (8+ characters) missing in .env - the first admin account will not be created"

# ------------------------------------------------------------------ 7. systemd (app + auto-deploy)
say "7/9  systemd service and auto-deploy"
cat > "/etc/systemd/system/$APP_NAME.service" <<EOF
[Unit]
Description=MTS Agency store (Node.js)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
WorkingDirectory=$APP_DIR
ExecStart=$NODE_DIR/bin/node --disable-warning=ExperimentalWarning server.js
Environment=NODE_ENV=production
Restart=always
RestartSec=3
LimitNOFILE=65535
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

cat > "$BIN_DIR/deploy.sh" <<EOF
#!/usr/bin/env bash
BASE="$BASE"
APP_DIR="$APP_DIR"
NODE_DIR="$NODE_DIR"
BRANCH="$BRANCH"
PORT="$PORT"
SERVICE="$APP_NAME.service"
SYSTEMCTL="$SYSTEMCTL"
EOF
cat >> "$BIN_DIR/deploy.sh" <<'EOF'
# Deploys the newest commit of $BRANCH. Run by the mts-agency-deploy timer every minute.
set -uo pipefail
export PATH="$NODE_DIR/bin:/usr/local/bin:/usr/bin:/bin"
export GIT_TERMINAL_PROMPT=0

exec 9>"$BASE/deploy.lock"
flock -n 9 || exit 0
cd "$APP_DIR" || exit 1

git fetch --quiet origin "$BRANCH" || { echo "[deploy] git fetch failed, will retry"; exit 0; }
current="$(git rev-parse HEAD)"
target="$(git rev-parse "origin/$BRANCH")"
[ "$current" = "$target" ] && exit 0
# A commit that already failed to start is not retried every minute.
[ -f "$BASE/bad-commit" ] && [ "$(cat "$BASE/bad-commit")" = "$target" ] && exit 0

echo "[deploy] $(date -Is)  ${current:0:7} -> ${target:0:7}"
lock_before="$(git hash-object package-lock.json 2>/dev/null || echo none)"
git reset --hard --quiet "$target"
lock_after="$(git hash-object package-lock.json 2>/dev/null || echo none)"
if [ "$lock_before" != "$lock_after" ]; then
  npm ci --omit=dev --no-audit --no-fund --silent || echo "[deploy] npm ci failed"
fi

sudo -n "$SYSTEMCTL" restart "$SERVICE"

healthy() {
  for _ in $(seq 1 40); do
    curl -fsS --max-time 3 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

if healthy; then
  rm -f "$BASE/bad-commit"
  echo "[deploy] live at ${target:0:7}"
  exit 0
fi

echo "[deploy] ${target:0:7} did not start - rolling back to ${current:0:7}"
echo "$target" > "$BASE/bad-commit"
git reset --hard --quiet "$current"
npm ci --omit=dev --no-audit --no-fund --silent || true
sudo -n "$SYSTEMCTL" restart "$SERVICE"
healthy && echo "[deploy] rollback ok" || echo "[deploy] rollback did not start either - check: journalctl -u mts-agency"
exit 1
EOF
chown "$APP_USER:$APP_USER" "$BIN_DIR/deploy.sh"; chmod 755 "$BIN_DIR/deploy.sh"

cat > "/etc/systemd/system/$APP_NAME-deploy.service" <<EOF
[Unit]
Description=Deploy the newest MTS Agency commit from GitHub

[Service]
Type=oneshot
User=$APP_USER
ExecStart=$BIN_DIR/deploy.sh
EOF
cat > "/etc/systemd/system/$APP_NAME-deploy.timer" <<EOF
[Unit]
Description=Check GitHub for a new MTS Agency commit every minute

[Timer]
OnBootSec=1min
OnUnitActiveSec=1min
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF

# The deploy user may restart this one service without a password, nothing else.
echo "$APP_USER ALL=(root) NOPASSWD: $SYSTEMCTL restart $APP_NAME.service" > "/etc/sudoers.d/$APP_NAME"
chmod 440 "/etc/sudoers.d/$APP_NAME"
visudo -cf "/etc/sudoers.d/$APP_NAME" >/dev/null || { rm -f "/etc/sudoers.d/$APP_NAME"; die "sudoers check failed"; }

systemctl daemon-reload
systemctl enable "$APP_NAME.service" >/dev/null 2>&1
systemctl restart "$APP_NAME.service"
systemctl enable --now "$APP_NAME-deploy.timer" >/dev/null 2>&1
ok "service and timer enabled"

say "     waiting for the store to answer on 127.0.0.1:$PORT"
up=0
for _ in $(seq 1 45); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then up=1; break; fi
  sleep 1
done
if [ "$up" -ne 1 ]; then
  journalctl -u "$APP_NAME.service" -n 40 --no-pager || true
  die "the store did not start - see the log above"
fi
ok "store is running: $(curl -fsS "http://127.0.0.1:$PORT/healthz")"

# ------------------------------------------------------------------ 8. nginx + HTTPS
say "8/9  nginx and HTTPS for $ORIGIN_HOST"
ORIGIN_CONF="/etc/nginx/conf.d/$APP_NAME-origin.conf"
if [ -f "$ORIGIN_CONF" ] && grep -q 'X-Origin-Secret\|http_x_origin_secret' "$ORIGIN_CONF"; then
  SECRET="$(grep -oE '"[0-9a-f]{32}"' "$ORIGIN_CONF" | head -1 | tr -d '"')"
fi
# 32 hex characters (128 bits): long enough, and short enough for nginx's default map hash size.
[ -n "${SECRET:-}" ] || SECRET="$(openssl rand -hex 16)"

cat > "$ORIGIN_CONF" <<EOF
# MTS Agency - values nginx needs before it forwards a request (written by mts-server-setup.sh)
# Only requests carrying Vercel's secret header are served; that is also what makes the visitor IP
# in X-Forwarded-For trustworthy for the store's rate limits.
map \$http_x_origin_secret \$mts_agency_from_vercel {
    default 0;
    "$SECRET" 1;
}
# The address the visitor typed (Vercel sends it as X-Forwarded-Host); this host name when called directly.
map \$http_x_forwarded_host \$mts_agency_host {
    default \$http_x_forwarded_host;
    ""      \$host;
}
map \$http_x_forwarded_for \$mts_agency_xff {
    default \$http_x_forwarded_for;
    ""      \$remote_addr;
}
# Never let Vercel's CDN keep a page that does not say it may: no Cache-Control from the store -> private.
map \$upstream_http_cache_control \$mts_agency_cc {
    default \$upstream_http_cache_control;
    ""      "private, no-cache";
}
EOF
chmod 640 "$ORIGIN_CONF"

if [ -d /etc/nginx/sites-available ] && [ -d /etc/nginx/sites-enabled ]; then
  SITE_CONF="/etc/nginx/sites-available/$APP_NAME"; SITE_LINK="/etc/nginx/sites-enabled/$APP_NAME"
else
  SITE_CONF="/etc/nginx/conf.d/$APP_NAME.conf"; SITE_LINK=""
fi
rollback_nginx() { rm -f "$ORIGIN_CONF" "$SITE_CONF" ${SITE_LINK:+"$SITE_LINK"}; }

nginx_apply() {
  if [ -n "$SITE_LINK" ]; then ln -sf "$SITE_CONF" "$SITE_LINK"; fi
  if ! nginx -t >/tmp/mts-nginx-test.log 2>&1; then
    cat /tmp/mts-nginx-test.log >&2
    rollback_nginx
    die "nginx rejected the new config - it was removed again, your other sites are untouched"
  fi
  systemctl reload nginx
}

mkdir -p /var/www/certbot
CERT_DIR="/etc/letsencrypt/live/$ORIGIN_HOST"
if [ ! -s "$CERT_DIR/fullchain.pem" ]; then
  cat > "$SITE_CONF" <<EOF
server {
    listen 80;
    $V6_80
    server_name $ORIGIN_HOST;
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { return 404; }
}
EOF
  nginx_apply
  certargs=(certonly --webroot -w /var/www/certbot -d "$ORIGIN_HOST" --non-interactive --agree-tos --deploy-hook "systemctl reload nginx")
  if [ -n "$CERT_EMAIL" ]; then certargs+=(-m "$CERT_EMAIL"); else certargs+=(--register-unsafely-without-email); fi
  certbot "${certargs[@]}" || die "Let's Encrypt could not issue a certificate for $ORIGIN_HOST (ports 80/443 open? try again in a few minutes)"
fi

cat > "$SITE_CONF" <<EOF
server {
    listen 80;
    $V6_80
    server_name $ORIGIN_HOST;
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { return 301 https://\$host\$request_uri; }
}

server {
    listen 443 ssl;
    $V6_443
    server_name $ORIGIN_HOST;

    ssl_certificate     $CERT_DIR/fullchain.pem;
    ssl_certificate_key $CERT_DIR/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    # Receipts are 8 MB, service files up to 25 MB each.
    client_max_body_size 120m;

    # Reached only through Vercel.
    if (\$mts_agency_from_vercel = 0) { return 403; }

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host \$mts_agency_host;
        proxy_set_header X-Forwarded-For \$mts_agency_xff;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 120s;
        proxy_hide_header Cache-Control;
        add_header Cache-Control \$mts_agency_cc always;
    }
}
EOF
nginx_apply
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ok "ufw: ports 80 and 443 allowed"
fi
ok "nginx reloaded"

# ------------------------------------------------------------------ 9. checks
say "9/9  Checks"
code_no="$(curl -s -o /dev/null -w '%{http_code}' --resolve "$ORIGIN_HOST:443:127.0.0.1" "https://$ORIGIN_HOST/healthz" || true)"
code_ok="$(curl -s -o /dev/null -w '%{http_code}' --resolve "$ORIGIN_HOST:443:127.0.0.1" -H "X-Origin-Secret: $SECRET" -H "X-Forwarded-Host: ${PUBLIC_URL#https://}" "https://$ORIGIN_HOST/healthz" || true)"
[ "$code_no" = "403" ] && ok "without the secret: 403 (closed to everyone except Vercel)" || warn "without the secret got HTTP $code_no (expected 403)"
[ "$code_ok" = "200" ] && ok "with the secret: 200 (nginx -> store works over HTTPS)" || warn "with the secret got HTTP $code_ok (expected 200)"
systemctl is-active --quiet "$APP_NAME-deploy.timer" && ok "auto-deploy timer is active (checks GitHub every minute)"

cat <<EOF

=====================================================================
 DONE - the store is running on this server.

 Copy this value into Vercel (Project -> Settings -> Environment Variables):
     Name : ORIGIN_SECRET
     Value: $SECRET
 (all environments), THEN push the new vercel.json so Vercel redeploys.

 Useful commands on the server:
     journalctl -u $APP_NAME -f              the store's log
     journalctl -u $APP_NAME-deploy -n 30    the last deployments
     sudo systemctl restart $APP_NAME        restart the store
 Data lives in: $DATA_DIR   (database)   and   $UPLOAD_DIR   (uploads)
=====================================================================
EOF
