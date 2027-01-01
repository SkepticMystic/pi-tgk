#!/bin/sh
# Builds the image if needed and runs the tests in it. Arguments go to `vp test run`: a file name, or -t and a test name.
# See README.md for the variables. E2E_IMAGE names an image that is already built, as in CI.
set -eu
cd "$(dirname "$0")/.."
if [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]; then
  echo "The end-to-end tests need Linux on x86-64." >&2
  exit 1
fi
ubuntu=${E2E_UBUNTU:-24.04}
image=${E2E_IMAGE:-pi-tgk-e2e:$ubuntu}
if [ -z "${E2E_IMAGE:-}" ]; then
  docker build --quiet --file e2e/Dockerfile --tag "$image" --build-arg UBUNTU="$ubuntu" --build-arg UID="$(id -u)" . >/dev/null
fi
out=${E2E_RESULTS:-e2e/results}
rm -rf "$out"
mkdir -p "$out"
out=$(realpath "$out")
# The renderer's frames and the terminals' pictures live in shared memory; Docker's 64 MB isn't enough.
exec docker run --rm --init --shm-size 2g \
  --volume "$PWD:/repo:ro" --volume "$out:/results" \
  --add-host remote.test:127.0.0.1 \
  --env E2E_OUT=/results --env CI="${CI:-}" --env E2E_WORKERS="${E2E_WORKERS:-}" \
  "$image" node_modules/.bin/vp test run --configLoader native --config e2e/vite.config.ts "$@"
