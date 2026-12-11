#!/usr/bin/env bash
# Verify TLA+ state-machine specifications with TLC.
#
# Checks:
# 1. BrowserPaymentLifecycle.cfg passes all safety invariants, deadlock checking,
#    and EventuallySettled liveness (exit 0).
# 2. Each negative fix-toggle config violates a safety invariant (exit 12),
#    proving each modeled concurrency/recovery guard closes a real bug.
# 3. Each reachability config violates its negated-outcome invariant (exit 12),
#    proving every modeled path is non-vacuously reachable.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SPEC_DIR="$ROOT/specs/tla/browser-payment"
SPEC="BrowserPaymentLifecycle.tla"

# A stable release: TLA+ rebuilds prerelease jars in place, which breaks the pin.
TLA2TOOLS_VERSION="v1.7.4"
TLA2TOOLS_URL="https://github.com/tlaplus/tlaplus/releases/download/${TLA2TOOLS_VERSION}/tla2tools.jar"
TLA2TOOLS_SHA256="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

resolve_java() {
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ] && "$JAVA_HOME/bin/java" -version >/dev/null 2>&1; then
    printf '%s\n' "$JAVA_HOME/bin/java"
    return 0
  fi
  if command -v java >/dev/null 2>&1 && java -version >/dev/null 2>&1; then
    command -v java
    return 0
  fi
  for candidate in \
    /opt/homebrew/opt/openjdk@21/bin/java \
    /opt/homebrew/opt/openjdk/bin/java \
    /usr/local/opt/openjdk@21/bin/java \
    /usr/local/opt/openjdk/bin/java; do
    if [ -x "$candidate" ] && "$candidate" -version >/dev/null 2>&1; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

JAVA_BIN="$(resolve_java)" || {
  echo "java not found (install JDK 11+)" >&2
  exit 3
}

JAR="${TLA2TOOLS_JAR:-$HOME/.cache/tla/tla2tools-${TLA2TOOLS_VERSION}.jar}"
case "$JAR" in
  /*) ;;
  *) JAR="$PWD/$JAR" ;;
esac
if [ ! -s "$JAR" ]; then
  mkdir -p "$(dirname "$JAR")"
  echo "Downloading pinned tla2tools.jar (${TLA2TOOLS_VERSION})..." >&2
  tmp_jar="$(mktemp "$(dirname "$JAR")/.tla2tools.XXXXXX")"
  if ! curl -fsSL -m 120 -o "$tmp_jar" "$TLA2TOOLS_URL"; then
    rm -f "$tmp_jar"
    exit 4
  fi
  ACTUAL_SHA="$(sha256_of "$tmp_jar")"
  if [ "$ACTUAL_SHA" != "$TLA2TOOLS_SHA256" ]; then
    rm -f "$tmp_jar"
    echo "tla2tools.jar SHA-256 mismatch: expected $TLA2TOOLS_SHA256, got $ACTUAL_SHA" >&2
    exit 4
  fi
  mv "$tmp_jar" "$JAR"
else
  ACTUAL_SHA="$(sha256_of "$JAR")"
  if [ "$ACTUAL_SHA" != "$TLA2TOOLS_SHA256" ]; then
    echo "tla2tools.jar SHA-256 mismatch: expected $TLA2TOOLS_SHA256, got $ACTUAL_SHA" >&2
    exit 4
  fi
fi

run_tlc() {
  local cfg="$1"
  local expected_rc="$2"
  local meta out rc
  meta="$(mktemp -d)"
  out="$(mktemp)"
  set +e
  (cd "$SPEC_DIR" && "$JAVA_BIN" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC \
    -workers auto -cleanup -metadir "$meta" \
    -config "$cfg" "$SPEC") >"$out" 2>&1
  rc=$?
  set -e
  rm -rf "$meta"
  if [ "$rc" -ne "$expected_rc" ]; then
    echo "FAIL: $cfg exited with $rc (expected $expected_rc)" >&2
    cat "$out" >&2
    rm -f "$out"
    exit 1
  fi
  local summary
  summary="$(grep -E 'Model checking completed|Error: Invariant .* is violated|states generated,' "$out" | tail -n 2 | tr '\n' ' ')"
  echo "PASS: $cfg (rc=$rc) $summary"
  rm -f "$out"
}

run_tlc "BrowserPaymentLifecycle.cfg" 0

for cfg in \
  test_no_atomic.cfg \
  test_no_revoking.cfg \
  test_no_orphan.cfg \
  test_no_press_recheck.cfg \
  BrowserPaymentLifecycle_reach_card.cfg \
  BrowserPaymentLifecycle_reach_lpt.cfg \
  BrowserPaymentLifecycle_reach_host_card.cfg \
  BrowserPaymentLifecycle_reach_abort.cfg \
  BrowserPaymentLifecycle_reach_unconfirmed.cfg \
  BrowserPaymentLifecycle_reach_req_action.cfg \
  BrowserPaymentLifecycle_reach_reconcile_revoke.cfg; do
  run_tlc "$cfg" 12
done

echo "All TLA+ model checks passed."
