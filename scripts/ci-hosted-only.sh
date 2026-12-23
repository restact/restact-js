#!/bin/sh
# ci-hosted-only.sh <image>: exits 0 on a GitHub-hosted runner of that image. A virtual machine built from the same image
# passes too if RUNNER_ENVIRONMENT is exported there by hand. It reads and changes nothing.
set -eu
stop() {
  echo "ci-hosted-only: $1; nothing was run" >&2
  exit 1
}
[ "$#" -eq 1 ] || stop "it takes one argument, the image"
case $1 in
  ubuntu-24.04 | ubuntu-26.04) ;;
  *) stop "$1 is not an image this slice uses" ;;
esac
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || stop "RUNNER_ENVIRONMENT is not github-hosted"
if /usr/bin/env -i /usr/bin/systemd-detect-virt --quiet --container; then stop "this is a container"; fi
/usr/bin/env -i /usr/bin/systemd-detect-virt --quiet --vm || stop "this is not a virtual machine"
/usr/bin/grep -qF "Image: $1\nVersion: " /imagegeneration/imagedata.json || stop "the image's own file does not name $1"
echo "ci-hosted-only: passed for $1"
