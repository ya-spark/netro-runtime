#!/bin/sh
# Brings what changed in the runtime's part of netrobot into this repo, with its history.
# Needed only until netrobot uses this repo's packages. Then this script is deleted.
#
#   sh scripts/from-netrobot.sh [a netrobot repo] [a branch]
#
# It needs git-filter-repo: https://github.com/newren/git-filter-repo
# The same commits always get the same names, so git knows which of them are here already.
set -eu
from=${1:-https://github.com/ya-spark/netrobot}
branch=${2:-main}
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

git clone --quiet --no-local --single-branch --no-tags --branch "$branch" "$from" "$work/netrobot"
cd "$work/netrobot"
grep -v '^#' "$here/scripts/from-netrobot.txt" >"$work/keep"
grep -v '^#' "$here/scripts/not-from-netrobot.txt" >"$work/drop"
git filter-repo --quiet --force --paths-from-file "$work/keep"
git filter-repo --quiet --force --invert-paths --paths-from-file "$work/drop"

cd "$here"
git fetch --quiet --no-tags "$work/netrobot" "$branch"
git merge --no-edit --allow-unrelated-histories -m "Bring over the runtime from netrobot" FETCH_HEAD
