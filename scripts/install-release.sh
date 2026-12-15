#!/usr/bin/env bash
# Fail-closed local install / rollback of a cc-acp fork release.
#
#   sudo bash scripts/install-release.sh install  <version> <sha256> <tarball>
#   sudo bash scripts/install-release.sh rollback <version>
#
# install:  copies <tarball> into a private root-owned directory on the destination
#           filesystem, verifies THAT copy against <sha256>, extracts only that copy,
#           checks members, ownership, permissions, the file list, the package
#           version and an import + ACP initialize smoke, then publishes
#           <prefix>/lib/cc-acp-<version> and atomically switches <prefix>/bin/cc-acp
#           to it through a unique temporary link.
# rollback: re-validates an already installed <prefix>/lib/cc-acp-<version> the same
#           way (minus the tarball) and switches the link back to it.
# Both refuse unless the current link is a valid cc-acp release link, and never delete
# or overwrite an installed version. Only chats spawned afterwards are affected.
#
# Environment (for rehearsals; production uses the defaults):
#   CC_ACP_PREFIX=/usr/local       install prefix (lib/ and bin/ below it)
#   CC_ACP_REHEARSAL=1             allow running as a non-root user; files must then be
#                                  owned by that user instead of root
#   CC_ACP_ALLOW_FILELIST_CHANGE=1 accept a file list that differs from the current
#                                  release (new or removed files); default: refuse
set -Eeuo pipefail
umask 022
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C

die() { echo "install-release: REFUSED: $*" >&2; exit 1; }
say() { echo "install-release: $*"; }

usage() {
  echo "usage: $0 install <version> <sha256> <tarball> | rollback <version>" >&2
  exit 2
}

readonly prefix=${CC_ACP_PREFIX:-/usr/local}
readonly rehearsal=${CC_ACP_REHEARSAL:-0}
readonly allow_filelist=${CC_ACP_ALLOW_FILELIST_CHANGE:-0}
readonly lib=$prefix/lib
readonly bin=$prefix/bin
readonly link=$bin/cc-acp
readonly pkg_name=@carrerfe/cc-acp

[[ $rehearsal == 0 || $rehearsal == 1 ]] || usage
[[ $allow_filelist == 0 || $allow_filelist == 1 ]] || usage
[[ $prefix == /* && $prefix != *..* ]] || die "CC_ACP_PREFIX must be an absolute path without '..'"
if [[ $rehearsal == 1 ]]; then
  [[ $prefix != /usr/local && $prefix != /usr ]] || die "rehearsal mode needs a non-system CC_ACP_PREFIX"
  owner_uid=$(id -u)
else
  [[ $(id -u) == 0 ]] || die "run as root (sudo bash $0 ...), or set CC_ACP_REHEARSAL=1 with a test prefix"
  owner_uid=0
fi
readonly owner_uid

mode=${1:-}
case $mode in
  install)  [[ $# == 4 ]] || usage ;;
  rollback) [[ $# == 2 ]] || usage ;;
  *) usage ;;
esac
readonly version=$2
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+-carrerfe\.[0-9]+$ ]] || die "bad version '$version'"
readonly dest=$lib/cc-acp-$version

[[ -d $lib && ! -L $lib ]] || die "$lib is not a directory"
[[ -d $bin && ! -L $bin ]] || die "$bin is not a directory"

# ---- one install/rollback at a time (also guards the temp names) --------------
exec 9>>"$lib/.cc-acp-install.lock"
flock -w 30 9 || die "another install/rollback holds $lib/.cc-acp-install.lock"

# ---- validation helpers ---------------------------------------------------------

# A release dir is valid when: owned by the expected user throughout, nothing
# group/other-writable, no setuid/setgid, only dirs and regular files, required
# files present, package name/version match, and the bundled runtime imports
# plus an ACP initialize report that version.
check_release_dir() {
  local dir=$1 want=$2 label=$3 bad
  [[ -d $dir && ! -L $dir ]] || die "$label: $dir is not a directory"
  bad=$(find "$dir" \( ! -uid "$owner_uid" -o -perm /022 -o -perm /6000 \) -print -quit)
  [[ -z $bad ]] || die "$label: wrong owner or writable/setuid entry: $bad"
  bad=$(find "$dir" ! -type d ! -type f -print -quit)
  [[ -z $bad ]] || die "$label: unexpected non-regular entry: $bad"
  local f
  for f in package.json dist/index.js mod/hooks/register.ts \
           node_modules/@agentclientprotocol/sdk/dist/acp.js \
           node_modules/zod/v4/index.js node_modules/zod/v3/index.js; do
    [[ -f $dir/$f ]] || die "$label: missing $f"
  done
  [[ -x $dir/dist/index.js ]] || die "$label: dist/index.js is not executable"
  local got
  got=$(cd / && node -e '
    const p = require(process.argv[1]);
    process.stdout.write(`${p.name} ${p.version}`);' "$dir/package.json") ||
    die "$label: unreadable package.json"
  [[ $got == "$pkg_name $want" ]] || die "$label: package.json says '$got', expected '$pkg_name $want'"
  (cd / && timeout 30 node --input-type=module -e '
    const d = process.argv[1];
    await Promise.all([
      import(`${d}/node_modules/@agentclientprotocol/sdk/dist/acp.js`),
      import(`${d}/node_modules/zod/v4/index.js`),
      import(`${d}/node_modules/zod/v3/index.js`),
    ]);' "$dir") || die "$label: bundled SDK/zod imports fail"
  local home reply
  home=$(mktemp -d "$work/smoke-home.XXXXXX")
  reply=$(cd "$home" && printf '%s\n' \
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' |
    env -i PATH="$PATH" HOME="$home" timeout 20 node "$dir/dist/index.js" 2>/dev/null | head -n1) || true
  got=$(node -e '
    let r; try { r = JSON.parse(process.argv[1]); } catch { process.exit(1); }
    process.stdout.write(String(r?.result?.agentInfo?.version ?? ""));' "$reply") ||
    die "$label: ACP initialize smoke returned no JSON"
  [[ $got == "$want" ]] || die "$label: ACP initialize reports version '$got', expected '$want'"
}

# The current link must be a symlink to <lib>/cc-acp-<version>/dist/index.js
# of a valid release; prints that version.
current_link_version() {
  [[ -L $link ]] || die "$link is not a symlink"
  local target cur
  target=$(readlink -- "$link")
  [[ $target =~ ^${lib}/cc-acp-([0-9]+\.[0-9]+\.[0-9]+-carrerfe\.[0-9]+)/dist/index\.js$ ]] ||
    die "$link points at '$target', not a $lib/cc-acp-<version>/dist/index.js release"
  cur=${BASH_REMATCH[1]}
  check_release_dir "$lib/cc-acp-$cur" "$cur" "current release $cur"
  printf '%s' "$cur"
}

switch_link() {
  local to=$1 tmp_link
  tmp_link=$bin/.cc-acp.new.$$.$RANDOM$RANDOM
  [[ ! -e $tmp_link && ! -L $tmp_link ]] || die "temporary link name in use: $tmp_link"
  ln -sT -- "$to/dist/index.js" "$tmp_link"
  if ! mv -Tf -- "$tmp_link" "$link"; then
    rm -f -- "$tmp_link"
    die "could not switch $link"
  fi
  [[ $(readlink -- "$link") == "$to/dist/index.js" ]] || die "$link does not point at $to after the switch"
}

work=$(mktemp -d "$lib/.cc-acp-work.XXXXXX")
chmod 0700 "$work"
cleanup() { rm -rf -- "$work"; }   # only our private work dir; never a release
trap cleanup EXIT

prior=$(current_link_version)
say "current link: $link -> $lib/cc-acp-$prior (valid)"

if [[ $mode == rollback ]]; then
  [[ $prior != "$version" ]] || die "$link already points at $version"
  check_release_dir "$dest" "$version" "rollback target $version"
  switch_link "$dest"
  say "OK: $link -> $dest (was $prior). Only chats spawned from now on use it."
  exit 0
fi

# ---- install ----------------------------------------------------------------------
readonly digest=$3 tarball=$4
[[ $digest =~ ^[0-9a-f]{64}$ ]] || die "digest must be 64 lowercase hex characters"
[[ -f $tarball && ! -L $tarball ]] || die "tarball '$tarball' is not a regular file"
[[ ! -e $dest && ! -L $dest ]] || die "$dest already exists (versions are never overwritten)"
[[ $prior != "$version" ]] || die "$link already points at $version"

# copy once into the private dir, verify THAT copy, extract only that copy
cp --no-preserve=all -- "$tarball" "$work/pkg.tgz"
chmod 0600 "$work/pkg.tgz"
got=$(sha256sum -- "$work/pkg.tgz" | cut -d' ' -f1)
[[ $got == "$digest" ]] || die "digest mismatch: got $got, expected $digest"
say "digest ok: $digest"

# members: only package/… regular files and directories, no absolute or '..' paths
# (awk reads every line: an early exit would SIGPIPE tar and end the script silently)
tar -tvzf "$work/pkg.tgz" > "$work/listing" || die "cannot list the tarball"
bad=$(awk '
  bad != "" { next }
  { t = substr($1, 1, 1); n = $NF }
  t != "-" && t != "d" { bad = "type " t ": " n; next }
  n !~ /^package\// || n ~ /(^|\/)\.\.(\/|$)/ { bad = "path: " n }
  END { print bad }' "$work/listing")
[[ -z $bad ]] || die "unsafe tarball member ($bad)"
tar -tzf "$work/pkg.tgz" > "$work/names" || die "cannot list the tarball"
sed -n 's#^package/##p' "$work/names" | { grep -v -e '/$' -e '^$' || true; } | sort > "$work/members"

stage=$work/stage
mkdir -m 0755 "$stage"
tar -xzf "$work/pkg.tgz" -C "$stage" --strip-components=1 --no-same-owner --no-same-permissions
chmod -R u+rwX,go+rX,go-w "$stage"
chmod 0755 "$stage/dist/index.js"
if [[ $rehearsal == 0 ]]; then chown -R 0:0 "$stage"; fi

(cd "$stage" && find . -type f | sed 's#^\./##' | sort) > "$work/staged"
cmp -s "$work/members" "$work/staged" || die "extracted files differ from the tarball members"
(cd "$lib/cc-acp-$prior" && find . -type f | sed 's#^\./##' | sort) > "$work/prior-list"
if ! cmp -s "$work/prior-list" "$work/staged"; then
  if [[ $allow_filelist == 1 ]]; then
    say "file list differs from $prior (allowed by CC_ACP_ALLOW_FILELIST_CHANGE=1):"
    diff "$work/prior-list" "$work/staged" | grep '^[<>]' | head -n 40 || true
  else
    diff "$work/prior-list" "$work/staged" | grep '^[<>]' | head -n 20 >&2 || true
    die "file list differs from the current release $prior (set CC_ACP_ALLOW_FILELIST_CHANGE=1 after review)"
  fi
fi
say "file list ok ($(wc -l < "$work/staged") files)"

check_release_dir "$stage" "$version" "staged $version"
say "staged release checks ok (owner, permissions, required files, version, imports, ACP initialize)"

# publish: same filesystem rename; the versioned dir must still be absent
[[ ! -e $dest && ! -L $dest ]] || die "$dest appeared during the install"
mv -T -- "$stage" "$dest"
chmod 0755 "$dest"
check_release_dir "$dest" "$version" "published $version"

switch_link "$dest"
say "OK: $link -> $dest (was $prior). Rollback: sudo bash $0 rollback $prior"
say "Only chats spawned from now on use $version; running chats keep $prior until restarted."
