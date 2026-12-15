#!/usr/bin/env bash
# ==============================================================================
# Private Root CA & Per-Node SAN Server Certificate Generator (OpenSSL 3.x)
# Keep root.key offline; install server.key with chmod 0600 owned by postgres.
# Usage: ./tls-certs.sh <node-name> <node-ip> <vip-ip>
# ==============================================================================
set -euo pipefail

NODE="${1:-db-01}"
ADDR="${2:-10.10.20.11}"
VIP="${3:-10.10.20.100}"

if [ ! -f root.key ]; then
  openssl req -new -x509 -nodes -newkey rsa:4096 -sha256 -days 3650 \
    -subj "/CN=plant-root-ca" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout root.key -out root.crt
fi

openssl req -new -nodes -newkey rsa:2048 -sha256 \
  -subj "/CN=${NODE}" -keyout "${NODE}.key" -out "${NODE}.csr"

cat > "${NODE}.ext" <<EXT
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:${NODE},IP:${ADDR},IP:${VIP},IP:127.0.0.1
EXT

openssl x509 -req -in "${NODE}.csr" -sha256 -days 825 \
  -CA root.crt -CAkey root.key -CAcreateserial \
  -extfile "${NODE}.ext" -out "${NODE}.crt"

openssl verify -CAfile root.crt "${NODE}.crt"
openssl x509 -in "${NODE}.crt" -noout -subject -enddate -ext subjectAltName
