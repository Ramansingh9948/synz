# native/installer/common.sh — shared steps of the installer builds (sourced, not run).
#
#   fetch_node <platform-arch>     → path of the verified Node archive in the cache
#   stage_cli <dir>                → synz (dist/ + production node_modules) in <dir>
#   stage_runtime <bundle> <dir> <files…>   → those bundle files + a manifest of them in <dir>

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE_LOCK="$ROOT/native/installer/node.lock"
CACHE="${TNC_BUNDLE_CACHE:-$HOME/.tnc/cache/dock-artifacts}/node"

sha() { shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1 || sha256sum "$1" | cut -d' ' -f1; }

fetch_node() {
  local key="$1" line sum url file
  line="$(awk -v k="$key" '$1==k' "$NODE_LOCK")"
  [[ -n "$line" ]] || { echo "node.lock has no $key" >&2; exit 1; }
  sum="$(echo "$line" | awk '{print $2}')"; url="$(echo "$line" | awk '{print $3}')"
  mkdir -p "$CACHE"
  file="$CACHE/$(basename "$url")"
  if [[ ! -f "$file" || "$(sha "$file")" != "$sum" ]]; then curl -fsSL -o "$file.part" "$url"; mv "$file.part" "$file"; fi
  [[ "$(sha "$file")" == "$sum" ]] || { echo "sha256 mismatch: $file" >&2; rm -f "$file"; exit 1; }
  echo "$file"
}

# The CLI as npm would install it: the built dist/ plus production dependencies.
stage_cli() {
  local dest="$1" work
  work="$(mktemp -d)"
  ( cd "$ROOT" && npm run build >/dev/null && npm pack --pack-destination "$work" >/dev/null )
  tar -xzf "$work"/thinkncollab-shell-*.tgz -C "$work"
  ( cd "$work/package" && npm install --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund >/dev/null )
  mkdir -p "$dest"
  cp -R "$work/package/dist/." "$dest/"
  cp -R "$work/package/node_modules" "$dest/node_modules"
  cp "$work/package/package.json" "$dest/package.json"
  rm -rf "$work"
}

stage_runtime() {
  local bundle="$1" dest="$2"; shift 2
  mkdir -p "$dest"
  for f in "$@"; do
    [[ -f "$bundle/$f" ]] || { echo "bundle $bundle has no $f (build it with native/bundle/build.sh)" >&2; exit 1; }
    cp "$bundle/$f" "$dest/"
  done
  python3 -I - "$bundle/manifest.json" "$dest" "$@" <<'PYEOF'
import json, sys
src, dest, names = sys.argv[1], sys.argv[2], sys.argv[3:]
m = json.load(open(src))
json.dump({'version': m['version'], 'files': {n: m['files'][n] for n in names}}, open(dest + '/manifest.json', 'w'), indent=2)
PYEOF
}
