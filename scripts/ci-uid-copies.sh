#!/bin/sh
# ci-uid-copies.sh <image>: the uid preset's CI setup, on a GitHub-hosted runner of that image only. It checks the slot
# uid range and copies the workspace and Node to root-owned directories, so that no slot uid can write the package,
# Node or any directory above them (the image's /opt and tool cache are writable by others). The copy is not a defence
# against the runner user, who has passwordless sudo. The image gives packer and runner subordinate spans from 100000
# to 231071, so the range starts above them; an id of 300000 to 300016 in a subordinate span fails here with the reason
# and not inside a test.
# The commands are the uid job's, word for word. GITHUB_WORKSPACE is set by the runner; a failed node or readlink in the
# cp line leaves a path that cp or set -e refuses.
# shellcheck disable=SC2154,SC2312
/bin/sh "$(dirname "$0")/ci-hosted-only.sh" "$1" || exit 1
set -eu
/usr/bin/setpriv --version || { echo "::error::/usr/bin/setpriv is absent on this image"; exit 1; }
cat /etc/subuid /etc/subgid 2>/dev/null || true
for f in /etc/subuid /etc/subgid; do
  if [ -r "$f" ] && awk -F: '$2 + 0 <= 300016 && $2 + $3 - 1 >= 300000 { found = 1 } END { exit !found }' "$f"; then
    echo "::error::ids 300000 to 300016 fall in a subordinate span of $f"
    exit 1
  fi
done
sudo install -d -m 0700 /run/restact-tmp
sudo install -d -m 0755 /restact-ci
sudo cp -a "$GITHUB_WORKSPACE" /restact-ci/work
sudo cp -a "$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")" /restact-ci/node
sudo chown -R root:root /restact-ci
sudo chmod -R go-w /restact-ci
