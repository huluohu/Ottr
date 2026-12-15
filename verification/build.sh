set -eu
git rev-parse HEAD
npm ci --no-audit --no-fund >"$RUNNER_TEMP/npm-$1.log" 2>&1 || { grep -E '^(npm error code|npm ERR! code)' "$RUNNER_TEMP/npm-$1.log" | head; exit 1; }
npx tauri build --no-bundle --config desktop/tauri.measurement.conf.json --features input-trace-driver -- --locked >"$RUNNER_TEMP/build-$1.log" 2>&1 || {
  grep -E '^(error|Error|failed|npm error code)|error TS[0-9]+' "$RUNNER_TEMP/build-$1.log" | head -15
  exit 1
}
git diff --exit-code --quiet -- Cargo.lock package-lock.json
mkdir -p "$RUNNER_TEMP/$1"
cp target/release/ottr "$RUNNER_TEMP/$1/ottr"
for marker in com.ottr.app.measurement ottr.dev.measurement OTTR_DRIVER_SCENARIO; do
  grep -aqF "$marker" "$RUNNER_TEMP/$1/ottr"
done
shasum -a 256 "$RUNNER_TEMP/$1/ottr" | cut -d' ' -f1
