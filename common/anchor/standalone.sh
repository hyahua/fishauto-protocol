#!/bin/sh
# [anchor:岸(An)]
# 锚 · 独立进程启动（Linux）
#
#   ./standalone.sh                    用 /opt/QQ 和系统 node
#   ANCHOR_APP_DIR=/x/y ./standalone.sh  指定 QQ 的 resources/app
#   ANCHOR_NODE=/x/node ./standalone.sh  指定 node
#
# 它做两件事：
#   ① 找 libgnutls（QQ 的 libbugly.so 缺这个符号，标准 node 里没有）
#   ② 把 qqshim.so 和它一起 LD_PRELOAD 进去，补上 qq_magic_napi_register

set -e

# 装在哪：环境变量优先（一台机器跑两个号时，两份目录分开）
ANCHOR_DIR="${ANCHOR_HOME:-${HOME}/.anchor}"

# node 从哪儿来：环境变量 > 装的时候自带的那份（没有系统 node 的机器会有）
# > 系统 PATH。顺序不能反 —— 自带的那份是我们验证过的版本。
NODE="${ANCHOR_NODE:-}"
if [ -z "$NODE" ] && [ -x "${ANCHOR_DIR}/runtime/node" ]; then
  NODE="${ANCHOR_DIR}/runtime/node"
fi
if [ -z "$NODE" ]; then
  NODE="$(command -v node || true)"
fi

[ -n "$NODE" ] || { echo "找不到 node。装的时候要是没带，就自己装一个 Node 18+，或者用 ANCHOR_NODE 指定"; exit 1; }

# QQ 的 resources/app：环境变量 > config.json 的 appDir > /opt/QQ
QQ_APP="${ANCHOR_APP_DIR:-}"
if [ -z "$QQ_APP" ]; then
  QQ_APP=$("$NODE" -e "try{const c=require(process.env.HOME+'/.anchor/config.json');if(c.appDir)console.log(c.appDir)}catch(e){}" 2>/dev/null || true)
fi
[ -n "$QQ_APP" ] || QQ_APP="/opt/QQ/resources/app"
[ -f "${ANCHOR_DIR}/qqshim.so" ] || { echo "缺 ${ANCHOR_DIR}/qqshim.so，先编：gcc -shared -fPIC -O2 -o ${ANCHOR_DIR}/qqshim.so ${ANCHOR_DIR}/qqshim.c -ldl"; exit 1; }

# libgnutls：优先用 ldconfig 里的绝对路径
GNUTLS=""
for p in $(ldconfig -p 2>/dev/null | awk '/libgnutls\.so\.30/ {print $NF}') \
         /lib/aarch64-linux-gnu/libgnutls.so.30 /usr/lib/aarch64-linux-gnu/libgnutls.so.30 \
         /lib/x86_64-linux-gnu/libgnutls.so.30 /usr/lib/x86_64-linux-gnu/libgnutls.so.30; do
  if [ -f "$p" ]; then GNUTLS="$p"; break; fi
done

if [ -z "$GNUTLS" ]; then
  echo "找不到 libgnutls.so.30，QQ 的 libbugly.so 会加载失败。"
  echo "Debian/Ubuntu 上装一下：apt-get install -y libgnutls30"
  exit 1
fi

echo "[standalone.sh] gnutls = $GNUTLS"
echo "[standalone.sh] shim   = ${ANCHOR_DIR}/qqshim.so"
echo "[standalone.sh] node   = $NODE"
echo "[standalone.sh] APP    = $QQ_APP"

# 要登哪个号：环境变量优先，其次读 config.json 的 uin
# 不读它，每次重启都走扫码 —— 这是真踩过的坑：起锚的人忘了带号，就得重新扫一次
if [ -z "${ANCHOR_UIN:-}" ]; then
  ANCHOR_UIN=$("$NODE" -e "try{const c=require('${ANCHOR_DIR}/config.json');if(c.uin)console.log(c.uin)}catch(e){}" 2>/dev/null || true)
  export ANCHOR_UIN
fi

exec env \
  ANCHOR_UIN="${ANCHOR_UIN}" \
  LD_PRELOAD="${GNUTLS}:${ANCHOR_DIR}/qqshim.so" \
  ANCHOR_APP_DIR="$QQ_APP" \
  "$NODE" "${ANCHOR_DIR}/standalone.cjs"
# fp:234aef55d5 · shore-under-moon
