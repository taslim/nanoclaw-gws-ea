#!/usr/bin/env bash
# Verify TLA+ state-machine specifications with TLC.
#
# Checks:
# 1. Safe configs pass all safety invariants, deadlock checking, and liveness (exit 0).
# 2. Each negative guard-toggle config violates a safety invariant (exit 12),
#    proving each modeled concurrency/recovery guard closes a real bug.
# 3. Each reachability config violates its negated-outcome invariant (exit 12),
#    proving every modeled path is non-vacuously reachable.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SPECS_ROOT="$ROOT/specs/tla"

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
  local spec_dir="$1"
  local spec="$2"
  local cfg="$3"
  local expected_rc="$4"
  local meta out rc
  meta="$(mktemp -d)"
  out="$(mktemp)"
  set +e
  (cd "$spec_dir" && "$JAVA_BIN" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC \
    -workers auto -cleanup -metadir "$meta" \
    -config "$cfg" "$spec") >"$out" 2>&1
  rc=$?
  set -e
  rm -rf "$meta"
  if [ "$rc" -ne "$expected_rc" ]; then
    echo "FAIL: $spec/$cfg exited with $rc (expected $expected_rc)" >&2
    cat "$out" >&2
    rm -f "$out"
    exit 1
  fi
  local summary
  summary="$(grep -E 'Model checking completed|Error: Invariant .* is violated|states generated,' "$out" | tail -n 2 | tr '\n' ' ')"
  echo "PASS: $spec/$cfg (rc=$rc) $summary"
  rm -f "$out"
}

resolve_spec_for_cfg() {
  local spec_dir="$1"
  local cfg="$2"
  local stem="${cfg%.cfg}"
  local tla_files=()
  local f
  for f in "$spec_dir"/*.tla; do
    [ -f "$f" ] && tla_files+=("$(basename "$f")")
  done
  if [ "${#tla_files[@]}" -eq 0 ]; then
    echo "FAIL: no .tla files in $spec_dir" >&2
    exit 1
  fi
  if [ "${#tla_files[@]}" -eq 1 ]; then
    printf '%s\n' "${tla_files[0]}"
    return 0
  fi
  # Exact match (<Module>.cfg) or prefix match (<Module>_*.cfg).
  local mod
  for f in "${tla_files[@]}"; do
    mod="${f%.tla}"
    if [ "$stem" = "$mod" ] || [[ "$stem" == "${mod}_"* ]]; then
      printf '%s\n' "$f"
      return 0
    fi
  done
  # Fallback for unprefixed configs (safe.cfg, no_*.cfg, reach_*.cfg) when exactly
  # one module in the directory is not claimed by its own <Module>.cfg file.
  local unowned=()
  for f in "${tla_files[@]}"; do
    mod="${f%.tla}"
    if [ ! -f "$spec_dir/${mod}.cfg" ]; then
      unowned+=("$f")
    fi
  done
  if [ "${#unowned[@]}" -eq 1 ]; then
    printf '%s\n' "${unowned[0]}"
    return 0
  fi
  echo "FAIL: cannot determine .tla module for $spec_dir/$cfg" >&2
  exit 1
}

expected_rc_for_cfg() {
  local cfg="$1"
  case "$cfg" in
    test_no_*.cfg | no_*.cfg | *_no_*.cfg | *_no[A-Z]*.cfg | reach_*.cfg | *_reach_*.cfg | *_reach[A-Z]*.cfg)
      printf '12\n'
      ;;
    *)
      printf '0\n'
      ;;
  esac
}

checked=0
for spec_dir in "$SPECS_ROOT"/*/; do
  [ -d "$spec_dir" ] || continue
  spec_dir="${spec_dir%/}"
  dir_checked=0
  for cfg_path in "$spec_dir"/*.cfg; do
    [ -f "$cfg_path" ] || continue
    cfg="$(basename "$cfg_path")"
    spec="$(resolve_spec_for_cfg "$spec_dir" "$cfg")"
    expected_rc="$(expected_rc_for_cfg "$cfg")"
    run_tlc "$spec_dir" "$spec" "$cfg" "$expected_rc"
    dir_checked=$((dir_checked + 1))
    checked=$((checked + 1))
  done
  if [ "$dir_checked" -eq 0 ]; then
    echo "FAIL: no .cfg files found in $spec_dir" >&2
    exit 1
  fi
done

if [ "$checked" -eq 0 ]; then
  echo "FAIL: no TLA+ spec directories found under $SPECS_ROOT" >&2
  exit 1
fi

echo "All TLA+ model checks passed ($checked configs)."
