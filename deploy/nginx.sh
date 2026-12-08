#!/usr/bin/env bash
# nginx in front of the gateway, Let's Encrypt certificates, and TURN over TLS on 443 when FLOCK_TURN_DOMAIN is set.
set -euo pipefail
STATE=$1 ETC=$2
: "${FLOCK_DOMAIN:?}" "${LETSENCRYPT_EMAIL:?}"
port=${SERVER_PORT:-7880} turn_tls=${TURN_TLS_PORT:-5349}
webroot=/var/www/flock-acme
domains=("$FLOCK_DOMAIN")
[[ -z "${FLOCK_TURN_DOMAIN:-}" ]] || domains+=("$FLOCK_TURN_DOMAIN")
install -d -m 755 "$webroot"
rm -f /etc/nginx/sites-enabled/default

cat >/etc/nginx/sites-available/flock-http <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name ${domains[*]};
    location /.well-known/acme-challenge/ { root $webroot; }
    location / { return 301 https://\$host\$request_uri; }
}
EOF
ln -sfn /etc/nginx/sites-available/flock-http /etc/nginx/sites-enabled/flock-http
nginx -t -q
systemctl reload-or-restart nginx

cat >"$ETC/renew-hook" <<EOF
#!/bin/sh
set -e
install -d -o flock -g flock -m 700 $STATE/turn/tls
install -o flock -g flock -m 600 /etc/letsencrypt/live/flock/fullchain.pem $STATE/turn/tls/cert.pem
install -o flock -g flock -m 600 /etc/letsencrypt/live/flock/privkey.pem $STATE/turn/tls/key.pem
systemctl reload nginx || true
pkill -USR2 -u flock -x turnserver || true
EOF
chmod 755 "$ETC/renew-hook"
domain_args=()
for domain in "${domains[@]}"; do domain_args+=(-d "$domain"); done
certbot certonly --webroot -w "$webroot" --cert-name flock "${domain_args[@]}" --non-interactive --agree-tos \
  -m "$LETSENCRYPT_EMAIL" --keep-until-expiring --expand --deploy-hook "$ETC/renew-hook"
"$ETC/renew-hook"

if [[ -n "${FLOCK_TURN_DOMAIN:-}" ]]; then
  listen="listen 127.0.0.1:8443 ssl;"
  cat >/etc/nginx/flock-stream.conf <<EOF
stream {
    map \$ssl_preread_server_name \$flock_upstream {
        $FLOCK_TURN_DOMAIN 127.0.0.1:$turn_tls;
        default 127.0.0.1:8443;
    }
    server {
        listen 443;
        listen [::]:443;
        ssl_preread on;
        proxy_pass \$flock_upstream;
    }
}
EOF
  grep -q 'include /etc/nginx/flock-stream.conf;' /etc/nginx/nginx.conf ||
    printf '\ninclude /etc/nginx/flock-stream.conf;\n' >>/etc/nginx/nginx.conf
else
  listen="listen 443 ssl; listen [::]:443 ssl;"
  rm -f /etc/nginx/flock-stream.conf
  sed -i '/include \/etc\/nginx\/flock-stream.conf;/d' /etc/nginx/nginx.conf
fi

cat >/etc/nginx/sites-available/flock <<EOF
map \$http_upgrade \$flock_connection {
    default upgrade;
    '' close;
}
server {
    $listen
    http2 on;
    server_name $FLOCK_DOMAIN;
    ssl_certificate /etc/letsencrypt/live/flock/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/flock/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    client_max_body_size 1m;
    location / {
        proxy_pass http://127.0.0.1:$port;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$flock_connection;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
EOF
ln -sfn /etc/nginx/sites-available/flock /etc/nginx/sites-enabled/flock
nginx -t -q
systemctl reload-or-restart nginx
