#!/bin/sh
# OpenWrt and ImmortalWrt use procd and BusyBox, including on x86.
set -e
export LC_ALL=C
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

fail() { echo "moni-agent: $*" >&2; exit 1; }

dir=/etc/moni
bin=/usr/bin/moni-agent
svc=/etc/init.d/moni-agent
repo=
server=
version=
prompt=false
uninstall=false
argc=$#
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo|--server|--version)
      [ "$#" -ge 2 ] && [ -n "$2" ] || fail "$1 requires a value"
      case "$1" in
        --repo) repo=$2 ;;
        --server) server=$2 ;;
        --version) version=$2 ;;
      esac
      shift ;;
    --token-stdin) prompt=true ;;
    --uninstall) [ "$argc" = 1 ] || fail 'use --uninstall alone'; uninstall=true ;;
    --help)
      echo 'First install: sh install-openwrt.sh --server wss://HOST/ws/agent --repo OWNER/REPO --version vX.Y.Z --token-stdin'
      echo 'Upgrade: sh /etc/moni/install.sh --version vX.Y.Z'
      echo 'Remove: sh /etc/moni/install.sh --uninstall'
      exit 0 ;;
    *) fail 'unknown option (see --help)' ;;
  esac
  shift
done

[ "$(id -u)" = 0 ] || fail 'run as root'
[ "$(cat /proc/1/comm)" = procd ] && [ -f /lib/functions/procd.sh ] || fail 'OpenWrt with procd is required'
. /lib/functions.sh

# BusyBox images may lack stat. Never follow a link or trust writable service/config files.
trusted() {
  [ ! -L "$1" ] || fail "unsafe link: $1"
  [ -e "$1" ] || return 0
  [ -n "$(find "$1" -maxdepth 0 -type "$2" -user 0 ! -perm -020 ! -perm -002 -print)" ] ||
    fail "unsafe owner, permissions or type: $1"
}
trusted "$dir" d
for file in "$svc" "$bin" "$dir/token" "$dir/server" "$dir/repo" "$dir/version" "$dir/release.pub" "$dir/install.sh"; do
  trusted "$file" f
done

if [ "$uninstall" = true ]; then
  if [ -f "$svc" ]; then
    "$svc" stop
    "$svc" disable
  fi
  rm -f "$svc" "$bin" "$dir/token" "$dir/server" "$dir/repo" "$dir/version" "$dir/release.pub" "$dir/install.sh"
  rmdir "$dir" 2>/dev/null || :
  exit 0
fi

case "$(uname -m)" in
  x86_64|amd64) asset=moni-agent-linux-amd64 ;;
  aarch64|arm64) asset=moni-agent-linux-arm64 ;;
  *) fail 'only x86_64 and aarch64 are supported' ;;
esac

if [ -f "$dir/repo" ] || [ -f "$dir/release.pub" ]; then
  [ -f "$dir/repo" ] && [ -f "$dir/release.pub" ] || fail 'incomplete release pin'
  pinned=$(cat "$dir/repo")
  [ -z "$repo" ] || [ "$repo" = "$pinned" ] || fail 'release repository differs from local pin'
  repo=$pinned
fi
if [ -f "$dir/server" ]; then
  previous=$(cat "$dir/server")
  server=${server:-$previous}
  [ "$server" = "$previous" ] || [ "$prompt" = true ] || fail 'changing server requires a new token'
fi
case "$server" in wss://?*/ws/agent) ;; *) fail 'expected --server wss://HOST/ws/agent' ;; esac
host=${server#wss://}
host=${host%/ws/agent}
case "$host" in *[!a-zA-Z0-9.:_-]*) fail 'invalid dashboard host' ;; esac
case "$repo$version" in *[![:graph:]]*) fail 'invalid repo or version' ;; esac
printf '%s\n' "$repo" | grep -Eq '^[A-Za-z0-9_-][A-Za-z0-9_.-]*/[A-Za-z0-9_-][A-Za-z0-9_.-]*$' || fail 'expected --repo OWNER/REPO'
printf '%s\n' "$version" | grep -Eq '^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$' || fail 'expected --version vX.Y.Z'
if [ -f "$dir/version" ]; then
  awk -v target="$version" 'NR == 1 {
    split(substr($0,2), a, "."); split(substr(target,2), b, ".")
    for (i=1; i<=3; i++) { if (a[i]+0 > b[i]+0) exit 1; if (a[i]+0 < b[i]+0) exit 0 }
  }' "$dir/version" || fail 'downgrade refused'
fi
[ "$prompt" = true ] || [ -s "$dir/token" ] || fail 'first install requires --token-stdin'

if ! command -v openssl >/dev/null; then
  umask 022
  echo 'Installing openssl-util for release signature verification'
  if command -v apk >/dev/null; then
    apk update && apk add openssl-util
  elif command -v opkg >/dev/null; then
    opkg update && opkg install openssl-util
  fi
  command -v openssl >/dev/null || fail 'install openssl-util from the firmware package feed and retry'
fi

umask 077
work=$(mktemp -d /tmp/moni.XXXXXXXX)
binary=
stage=
service=
cleanup() {
  rm -rf "$work"
  [ -z "$binary" ] || rm -f "$binary"
  [ -z "$stage" ] || rm -rf "$stage"
  [ -z "$service" ] || rm -f "$service"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP

if [ -f "$dir/release.pub" ]; then
  cp "$dir/release.pub" "$work/release.pub"
else
  cat > "$work/release.pub" <<'PUBLIC_KEY'
-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEA2Og3YNdIDqmH7Q4QdMrz
VObbAkuBBFcQ3fIlkgDS82ZDdOqUfzrPeXiu/N3TCtIvfAjdzmSD7hbRSgYaV/W5
F0CwVlYsPKCuvyF0lYljQ2Y6sRcxCv0zaAaJ4YEuHBFL92t3ZT7SYatPnph5XDyO
Erm6vQOS2ZC+PuT4/KZKmFfTW1bjdLSh9n0LBEz4+xfBFzIPcxH05+AhTwCGIBDf
YUPRgoRDJafJfN1tfS65xWkA8paLv3u9XNO2Dbr7sW+lmKn2O3PksCTH0m+Lf8dR
BiaqBNhqyDI4Ibw4P9Q4lP+KCPjI9qMOS1ahvAIGGGYXySmgiyqXcqa/f4cWkB6g
lubOVef9YOZjaLuWO5cAUeGy+oJ/UqXU9H+wystmEfVXfpn/u1cyBtErn06bFae2
2PR7bzuqmw7b5TgvCyiWbmLJEoAzV3xbPxrYaGTSsyJ4AF/uf7rV2mzi696kyOEi
6oHIzCx260gGY2PIvfu5pcTr1P7dkKjLr1Albe+RmPWVAgMBAAE=
-----END PUBLIC KEY-----
PUBLIC_KEY
fi

# Fall back only on transport failure. A bad signature or digest must stop the install.
fetch() {
  (ulimit -f "$3"; wget -q -T 30 -O - "$1" > "$2")
}
download() {
  fetch "https://$host/agent/$version/$1" "$2" "$3" ||
    fetch "https://github.com/$repo/releases/download/$version/$1" "$2" "$3" ||
    fail "download failed for $1"
}

echo "Verifying $asset $version"
download SHA256SUMS "$work/sums" 128
download SHA256SUMS.sig "$work/sig" 32
openssl dgst -sha256 -verify "$work/release.pub" -signature "$work/sig" "$work/sums" >/dev/null ||
  fail 'release signature verification failed'
digest=$(awk -v name="$asset" '$2 == name { n++; print $1 } END { if (n != 1) exit 1 }' "$work/sums") ||
  fail 'missing or duplicate checksum'
binary=$(mktemp "$bin.XXXXXXXX")
download "$asset" "$binary" 65536
sum=$(sha256sum "$binary")
[ "${sum%% *}" = "$digest" ] || fail 'agent checksum mismatch'
chmod 755 "$binary"
[ "$("$binary" --version)" = "moni-agent ${version#v}" ] || fail 'agent version mismatch'

if [ "$prompt" = true ]; then
  if [ -t 0 ]; then
    printf 'Agent Token: ' >&2
    IFS= read -rs token || fail 'missing token'
    echo >&2
  else
    IFS= read -r token || fail 'missing token'
  fi
  case "$token" in *[!a-zA-Z0-9_-]*) fail 'invalid token' ;; mn_?*_?*) ;; *) fail 'invalid token' ;; esac
fi

gid=$(group_add_next moni)
user_exists moni || user_add moni "" "$gid"
[ "$(id -u moni)" -gt 0 ] && [ "$gid" -gt 0 ] && [ "$(id -g moni)" = "$gid" ] || fail 'unsafe moni user or group'
mkdir -p "$dir"
chown root:moni "$dir"
chmod 750 "$dir"
stage=$(mktemp -d "$dir/.install.XXXXXXXX")
if [ "$prompt" = true ]; then
  printf '%s\n' "$token" > "$stage/token"
  unset token
else
  cp "$dir/token" "$stage/token"
fi
printf '%s\n' "$server" > "$stage/server"
printf '%s\n' "$repo" > "$stage/repo"
printf '%s\n' "$version" > "$stage/version"
cp "$work/release.pub" "$stage/release.pub"
cp "$0" "$stage/install.sh"
chmod 600 "$stage"/*
chown root:moni "$stage/token" "$stage/server"
chmod 640 "$stage/token" "$stage/server"

# Read secrets after dropping privileges, never in the procd command or environment dump.
service=$(mktemp "$svc.XXXXXXXX")
cat > "$service" <<'INIT'
#!/bin/sh /etc/rc.common
START=99
STOP=10
USE_PROCD=1

start_service() {
  procd_open_instance
  procd_set_param user moni
  procd_set_param group moni
  procd_set_param command /bin/sh -c '
    IFS= read -r MONI_SERVER < /etc/moni/server || exit 1
    IFS= read -r MONI_TOKEN < /etc/moni/token || exit 1
    export MONI_SERVER MONI_TOKEN MONI_COUNTRY=off
    exec /usr/bin/moni-agent
  '
  procd_set_param respawn 3600 5 5
  procd_set_param stdout 1
  procd_set_param stderr 1
  procd_close_instance
}
INIT
chmod 755 "$service"
mv -f "$binary" "$bin"
mv -f "$stage"/* "$dir/"
mv -f "$service" "$svc"
"$svc" enable
if "$svc" running >/dev/null 2>&1; then
  "$svc" restart
else
  "$svc" start
fi
echo "moni-agent $version installed. Check the dashboard or run logread -e moni-agent."
