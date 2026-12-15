#!/usr/bin/env bash

set -euo pipefail

if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ]; then
  cat >&2 <<'EOF'
Error: Do not run the OriginRouter installer with sudo.
OriginRouter installs into your user directory (~/.originrouter) and manages a per-user background service.
Re-run the installer as your normal user without sudo.
EOF
  exit 1
fi

PACKAGE_NAME="@originrouter/cli"
RELEASE="${ORIGINROUTER_RELEASE:-latest}"
DRY_RUN=false
SETUP_ARGS=()
MANAGED_ROOT="${ORIGINROUTER_HOME:-$HOME/.originrouter}"
MANAGED_BIN_DIR="${MANAGED_ROOT}/bin"
MANAGED_VERSIONS_DIR="${MANAGED_ROOT}/versions"
LOCK_DIR="${MANAGED_ROOT}/install.lock.d"

usage() {
  cat <<'EOF'
Usage: install.sh [--release VERSION] [--yes] [--no-proxy] [--with-agy] [--dry-run]

Installs OriginRouter CLI from npm, then completes first-run setup and
installation verification. Node.js 22 or later and npm are required.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --release)
      [[ $# -ge 2 ]] || { echo "--release requires a value." >&2; exit 1; }
      RELEASE="$2"
      shift
      ;;
    --yes)
      SETUP_ARGS+=("$1")
      ;;
    --with-agy)
      SETUP_ARGS+=("$1")
      ;;
    --no-proxy|--noproxy)
      SETUP_ARGS+=("$1")
      ;;
    --dry-run)
      DRY_RUN=true
      SETUP_ARGS+=("--dry-run")
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
  shift
done

if [[ ! "$RELEASE" =~ ^(latest|[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)$ ]]; then
  echo "Invalid release: $RELEASE. Expected latest or a semantic version." >&2
  exit 1
fi

if [[ "$(id -u)" -eq 0 && -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
  echo "Do not run the OriginRouter installer with sudo." >&2
  echo "Run the same installation command as your normal user." >&2
  exit 1
fi

NODE_MIN_MAJOR=22
NODESOURCE_MAJOR=22

# Bootstrap before Node is available. Keep this policy aligned with
# src/utils/systemProxy.js: environment first, OS static settings second.
# --no-proxy skips LiteLLM; ORIGINROUTER_NO_PROXY=1 skips network detection.
bootstrap_proxy_pair() {
  local kind="$1" value="$2"
  export "${kind}_proxy=$value" "$(echo "$kind" | tr '[:lower:]' '[:upper:]')_PROXY=$value"
}

bootstrap_proxy_host() {
  local kind="$1" host="$2" port="$3" scheme=http
  [[ -n "$host" && "$port" =~ ^[0-9]+$ ]] || return 0
  [[ "$port" -gt 0 && "$port" -le 65535 ]] || return 0
  [[ "$host" != *:* || "$host" == \[* ]] || host="[$host]"
  [[ "$kind" != all ]] || scheme=socks5h
  bootstrap_proxy_pair "$kind" "$scheme://$host:$port"
}

bootstrap_proxy_environment() {
  if [[ -z "${http_proxy:-}${HTTP_PROXY:-}${https_proxy:-}${HTTPS_PROXY:-}${all_proxy:-}${ALL_PROXY:-}" && "${ORIGINROUTER_NO_PROXY:-0}" != 1 ]]; then
    if [[ -n "${ORIGINROUTER_PROXY:-}" ]]; then
      case "$ORIGINROUTER_PROXY" in
        http://*|https://*) bootstrap_proxy_pair http "$ORIGINROUTER_PROXY"; bootstrap_proxy_pair https "$ORIGINROUTER_PROXY" ;;
        socks://*|socks5://*|socks5h://*) bootstrap_proxy_pair all "$ORIGINROUTER_PROXY" ;;
        *) echo "ORIGINROUTER_PROXY requires a complete supported proxy URL." >&2; return 1 ;;
      esac
    elif [[ "$(uname -s)" == Darwin ]] && command -v scutil >/dev/null 2>&1; then
      local proxy_info prefix kind enabled host port
      proxy_info="$(scutil --proxy 2>/dev/null || true)"
      for prefix in HTTP HTTPS SOCKS; do
        case "$prefix" in HTTP) kind=http ;; HTTPS) kind=https ;; SOCKS) kind=all ;; esac
        enabled="$(awk -v key="${prefix}Enable" '$1==key && $2==":" {print $3}' <<<"$proxy_info")"
        [[ "$enabled" == 1 ]] || continue
        host="$(awk -v key="${prefix}Proxy" '$1==key && $2==":" {print $3}' <<<"$proxy_info")"
        port="$(awk -v key="${prefix}Port" '$1==key && $2==":" {print $3}' <<<"$proxy_info")"
        bootstrap_proxy_host "$kind" "$host" "$port"
      done
    elif [[ "$(uname -s)" == Linux ]] && [[ "${XDG_CURRENT_DESKTOP:-}" != *KDE* ]] && command -v gsettings >/dev/null 2>&1; then
      local proxy_info mode protocol host port
      proxy_info="$(gsettings list-recursively org.gnome.system.proxy 2>/dev/null || true)"
      mode="$(awk '$1=="org.gnome.system.proxy" && $2=="mode" {gsub(/\047/,"",$3);print $3}' <<<"$proxy_info")"
      if [[ "$mode" == manual ]]; then
        for protocol in http https socks; do
          host="$(awk -v schema="org.gnome.system.proxy.$protocol" '$1==schema && $2=="host" {gsub(/\047/,"",$3);print $3}' <<<"$proxy_info")"
          port="$(awk -v schema="org.gnome.system.proxy.$protocol" '$1==schema && $2=="port" {print $3}' <<<"$proxy_info")"
          [[ "$protocol" != socks ]] || protocol=all
          bootstrap_proxy_host "$protocol" "$host" "$port"
        done
      fi
    fi
    if [[ -n "${http_proxy:-}${https_proxy:-}${all_proxy:-}" ]]; then
      local bypass="${no_proxy:-${NO_PROXY:-}}"
      export no_proxy="${bypass:+$bypass,}localhost,127.0.0.1,::1"
      export NO_PROXY="$no_proxy"
      echo "==> Using proxy settings for the installer and its child processes"
    fi
  fi
  # Preserve explicitly supplied values, including different per-scheme URLs.
  [[ -n "${http_proxy:-}" || -z "${HTTP_PROXY:-}" ]] || export http_proxy="$HTTP_PROXY"
  [[ -n "${HTTP_PROXY:-}" || -z "${http_proxy:-}" ]] || export HTTP_PROXY="$http_proxy"
  [[ -n "${https_proxy:-}" || -z "${HTTPS_PROXY:-}" ]] || export https_proxy="$HTTPS_PROXY"
  [[ -n "${HTTPS_PROXY:-}" || -z "${https_proxy:-}" ]] || export HTTPS_PROXY="$https_proxy"
  [[ -n "${all_proxy:-}" || -z "${ALL_PROXY:-}" ]] || export all_proxy="$ALL_PROXY"
  [[ -n "${ALL_PROXY:-}" || -z "${all_proxy:-}" ]] || export ALL_PROXY="$all_proxy"
  [[ -n "${no_proxy:-}" || -z "${NO_PROXY:-}" ]] || export no_proxy="$NO_PROXY"
  [[ -n "${NO_PROXY:-}" || -z "${no_proxy:-}" ]] || export NO_PROXY="$no_proxy"
}

bootstrap_proxy_environment

# Privilege helper: on a root session run directly; otherwise require sudo.
priv_prefix() {
  if [[ "$(id -u)" -eq 0 ]]; then
    echo ""
  elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    echo "sudo"
  else
    return 1
  fi
}

# Run a slow command with an elapsed-time indicator; dump its log on failure.
run_with_elapsed() {
  local label="$1"
  shift
  local log_file cmd_pid started_at elapsed exit_code=0
  log_file="$(mktemp "${TMPDIR:-/tmp}/originrouter-step.XXXXXX.log")"
  "$@" >"$log_file" 2>&1 &
  cmd_pid=$!
  started_at=$SECONDS
  while kill -0 "$cmd_pid" 2>/dev/null; do
    elapsed=$((SECONDS - started_at))
    printf '\r==> %s (%02dm%02ds)\033[K' "$label" "$((elapsed / 60))" "$((elapsed % 60))"
    sleep 1
  done
  wait "$cmd_pid" || exit_code=$?
  printf '\r\033[K'
  if [[ "$exit_code" -ne 0 ]]; then
    cat "$log_file" >&2
  fi
  rm -f "$log_file"
  return "$exit_code"
}

install_node_via_nvm() {
  echo "==> Installing Node.js ${NODE_MIN_MAJOR} via nvm (installs to your home directory, no sudo required)"
  curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash || return 1
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  # shellcheck disable=SC1091
  [ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh" || return 1
  run_with_elapsed "Downloading and installing Node.js ${NODE_MIN_MAJOR} via nvm (this may take a few minutes)" \
    nvm install "${NODE_MIN_MAJOR}" || return 1
  nvm use "${NODE_MIN_MAJOR}" || return 1
}

install_node_runtime() {
  local pkg_manager=""
  if command -v apt-get >/dev/null 2>&1; then
    pkg_manager="apt"
  elif command -v dnf >/dev/null 2>&1; then
    pkg_manager="dnf"
  elif command -v yum >/dev/null 2>&1; then
    pkg_manager="yum"
  elif command -v apk >/dev/null 2>&1; then
    pkg_manager="apk"
  fi

  case "$pkg_manager" in
    apt|dnf|yum|apk)
      if prefix="$(priv_prefix)"; then
        case "$pkg_manager" in
          apt)
            echo "==> Installing Node.js ${NODESOURCE_MAJOR} LTS from NodeSource (system-wide)"
            curl -fsSL "https://deb.nodesource.com/setup_${NODESOURCE_MAJOR}.x" | bash - || return 1
            $prefix apt-get install -y nodejs || return 1
            ;;
          dnf|yum)
            echo "==> Installing Node.js ${NODESOURCE_MAJOR} LTS from NodeSource (system-wide)"
            curl -fsSL "https://rpm.nodesource.com/setup_${NODESOURCE_MAJOR}.x" | bash - || return 1
            $prefix "$pkg_manager" install -y nodejs || return 1
            ;;
          apk)
            echo "==> Installing Node.js via apk (system-wide)"
            $prefix apk add --no-cache nodejs npm || return 1
            ;;
        esac
        return 0
      fi
      echo "==> No root privileges available; falling back to nvm (user directory)."
      install_node_via_nvm
      ;;
    *)
      install_node_via_nvm || {
        echo "Could not install Node.js automatically on this system." >&2
        echo "Install Node.js ${NODE_MIN_MAJOR} or later from https://nodejs.org/en/download, then run this command again." >&2
        return 1
      }
      ;;
  esac
}

ensure_node_runtime() {
  if command -v node >/dev/null 2>&1; then
    NODE_VERSION="$(node --version 2>/dev/null || true)"
    NODE_MAJOR="${NODE_VERSION#v}"
    NODE_MAJOR="${NODE_MAJOR%%.*}"
    if [[ "$NODE_MAJOR" =~ ^[0-9]+$ && "$NODE_MAJOR" -ge "$NODE_MIN_MAJOR" ]] \
      && command -v npm >/dev/null 2>&1 && npm --version >/dev/null 2>&1; then
      return 0
    fi
    echo "==> Node.js ${NODE_MIN_MAJOR}+ with npm is required; detected ${NODE_VERSION:-no usable installation}." >&2
  else
    echo "==> Node.js was not found on this system." >&2
  fi

  if ! command -v curl >/dev/null 2>&1; then
    echo "curl is required to install Node.js automatically. Install curl and Node.js ${NODE_MIN_MAJOR}+, then run this command again." >&2
    return 1
  fi

  install_node_runtime || {
    echo "Automatic Node.js installation failed. Install Node.js ${NODE_MIN_MAJOR}+ manually from https://nodejs.org/en/download and run this command again." >&2
    return 1
  }
  hash -r

  NODE_VERSION="$(node --version 2>/dev/null || true)"
  NODE_MAJOR="${NODE_VERSION#v}"
  NODE_MAJOR="${NODE_MAJOR%%.*}"
  if [[ ! "$NODE_MAJOR" =~ ^[0-9]+$ || "$NODE_MAJOR" -lt "$NODE_MIN_MAJOR" ]] \
    || ! command -v npm >/dev/null 2>&1 || ! npm --version >/dev/null 2>&1; then
    echo "Node.js installation did not produce a usable Node.js ${NODE_MIN_MAJOR}+ with npm." >&2
    echo "Install Node.js manually from https://nodejs.org/en/download and run this command again." >&2
    return 1
  fi
}

if ! ensure_node_runtime; then
  exit 1
fi

NODE_VERSION="$(node --version 2>/dev/null || true)"

LOCK_OWNED=false
ACTIVE_NPM_PID=""
ACTIVE_INSTALL_LOG=""
ACTIVE_STAGING_DIR=""

stop_active_npm() {
  local pid="${ACTIVE_NPM_PID:-}"
  [[ -n "$pid" ]] || return 0
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true
    local waited=0
    while kill -0 "$pid" 2>/dev/null && [[ "$waited" -lt 15 ]]; do
      sleep 0.2
      waited=$((waited + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  wait "$pid" 2>/dev/null || true
  ACTIVE_NPM_PID=""
}

cleanup_staging_dir() {
  if [[ -n "${ACTIVE_STAGING_DIR:-}" && -d "${ACTIVE_STAGING_DIR}" ]]; then
    rm -rf "$ACTIVE_STAGING_DIR"
    ACTIVE_STAGING_DIR=""
  fi
}

cleanup() {
  stop_active_npm
  cleanup_staging_dir
  if [[ "$LOCK_OWNED" == true ]]; then
    rm -rf "$LOCK_DIR"
    LOCK_OWNED=false
  fi
}

handle_signal() {
  local sig="$1"
  local code=143
  [[ "$sig" == "INT" ]] && code=130
  printf '\r\033[K' >&2
  if [[ -n "${ACTIVE_NPM_PID:-}" ]]; then
    echo "Installation interrupted (${sig}); stopping npm and cleaning up staging directory..." >&2
  fi
  stop_active_npm
  cleanup_staging_dir
  if [[ -n "${ACTIVE_INSTALL_LOG:-}" && -f "${ACTIVE_INSTALL_LOG}" ]]; then
    rm -f "$ACTIVE_INSTALL_LOG"
    ACTIVE_INSTALL_LOG=""
  fi
  exit "$code"
}

mkdir -p "$(dirname "$LOCK_DIR")"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  LOCK_PID="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [[ -n "$LOCK_PID" ]] && kill -0 "$LOCK_PID" 2>/dev/null; then
    echo "Another OriginRouter installation is running (PID $LOCK_PID)." >&2
    exit 1
  fi
  STALE_TMP="${LOCK_DIR}.stale.$$"
  if mv "$LOCK_DIR" "$STALE_TMP" 2>/dev/null; then
    rm -rf "$STALE_TMP"
  fi
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    LOCK_PID="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    echo "Another OriginRouter installation is running${LOCK_PID:+ (PID $LOCK_PID)}." >&2
    exit 1
  fi
fi
LOCK_OWNED=true
echo "$$" >"$LOCK_DIR/pid"
trap cleanup EXIT
trap 'handle_signal INT' INT
trap 'handle_signal TERM' TERM

EXISTING_COMMAND="$(command -v originrouter 2>/dev/null || true)"
NPM_PREFIX="$(npm prefix --global 2>/dev/null || true)"
GLOBAL_PACKAGE_ROOT="$(npm root --global 2>/dev/null || true)/@originrouter/cli"
if [[ -L "$GLOBAL_PACKAGE_ROOT" ]]; then
  echo "A repository-linked OriginRouter installation was found at $GLOBAL_PACKAGE_ROOT." >&2
  echo "Run npm unlink --global @originrouter/cli before using the official installer." >&2
  exit 1
fi

PACKAGE_SPEC="${PACKAGE_NAME}@${RELEASE}"
echo "==> Node.js $NODE_VERSION"
echo "==> Installing $PACKAGE_SPEC into managed slot ($MANAGED_VERSIONS_DIR)"
if [[ "$DRY_RUN" == true ]]; then
  echo "Would stage $PACKAGE_SPEC under $MANAGED_VERSIONS_DIR and atomically link $MANAGED_BIN_DIR/originrouter"
  if [[ -x "$MANAGED_BIN_DIR/originrouter" ]]; then
    "$MANAGED_BIN_DIR/originrouter" setup "${SETUP_ARGS[@]}"
  elif [[ -n "$EXISTING_COMMAND" ]]; then
    "$EXISTING_COMMAND" setup "${SETUP_ARGS[@]}"
  else
    echo "Would run: originrouter setup --dry-run"
  fi
  exit 0
fi

run_npm_install_with_progress() {
  local log_file="$1"
  shift
  local npm_pid started_at elapsed latest_line exit_code=0

  : >"$log_file"
  env -u npm_config_prefix -u npm_config_omit -u NPM_CONFIG_OMIT npm_config_include=optional npm "$@" >"$log_file" 2>&1 &
  npm_pid=$!
  ACTIVE_NPM_PID="$npm_pid"
  started_at=$SECONDS

  while kill -0 "$npm_pid" 2>/dev/null; do
    elapsed=$((SECONDS - started_at))
    latest_line="$(tail -n 1 "$log_file" 2>/dev/null | tr -d '\r' | sed $'s/\\033\\[[0-9;]*[[:alpha:]]//g' | cut -c1-120)"
    if [[ -n "$latest_line" ]]; then
      printf '\r==> Installing %s (%02dm%02ds) — %s\033[K' \
        "$PACKAGE_SPEC" "$((elapsed / 60))" "$((elapsed % 60))" "$latest_line"
    else
      printf '\r==> Installing %s (%02dm%02ds) — waiting for npm\033[K' \
        "$PACKAGE_SPEC" "$((elapsed / 60))" "$((elapsed % 60))"
    fi
    sleep 1
  done

  wait "$npm_pid" || exit_code=$?
  ACTIVE_NPM_PID=""
  printf '\r\033[K'
  return "$exit_code"
}

ensure_managed_bin_on_path() {
  export PATH="$MANAGED_BIN_DIR:$PATH"
  local profile_file=""
  case "${SHELL:-}" in
    */zsh) profile_file="$HOME/.zshrc" ;;
    */bash)
      if [[ -f "$HOME/.bashrc" ]]; then
        profile_file="$HOME/.bashrc"
      elif [[ -f "$HOME/.bash_profile" ]]; then
        profile_file="$HOME/.bash_profile"
      else
        profile_file="$HOME/.bashrc"
      fi
      ;;
    *) profile_file="$HOME/.profile" ;;
  esac
  [[ -n "$profile_file" ]] || return 0
  if [[ -f "$profile_file" ]] && grep -Fq "# >>> originrouter path >>>" "$profile_file" 2>/dev/null; then
    return 0
  fi
  {
    printf '\n# >>> originrouter path >>>\n'
    printf 'export PATH="%s:$PATH"\n' "$MANAGED_BIN_DIR"
    printf '# <<< originrouter path <<<\n'
  } >>"$profile_file" 2>/dev/null || true
}

install_cli_from_npm() {
  local install_log install_log_file staging_dir commit_script installed_version attempt=1 max_attempts=2
  mkdir -p "$MANAGED_VERSIONS_DIR"
  install_log_file="$(mktemp "${TMPDIR:-/tmp}/originrouter-npm-install.XXXXXX.log")"
  ACTIVE_INSTALL_LOG="$install_log_file"

  while [[ "$attempt" -le "$max_attempts" ]]; do
    staging_dir="$MANAGED_VERSIONS_DIR/.staging-${RELEASE//[^0-9A-Za-z._-]/_}-$$-$(date +%s)-${attempt}"
    mkdir -p "$staging_dir"
    ACTIVE_STAGING_DIR="$staging_dir"
    if run_npm_install_with_progress "$install_log_file" install --prefix "$staging_dir" --no-audit --no-fund --no-save --include=optional "$PACKAGE_SPEC"; then
      rm -f "$install_log_file"
      ACTIVE_INSTALL_LOG=""
      commit_script="$staging_dir/node_modules/@originrouter/cli/src/update/commitManagedSlot.js"
      if [[ ! -f "$commit_script" ]]; then
        echo "Staged OriginRouter package is missing commitManagedSlot.js." >&2
        cleanup_staging_dir
        return 1
      fi
      if ! installed_version="$(node "$commit_script" --managed-root "$MANAGED_ROOT" --staging-dir "$staging_dir" --expected-version "$RELEASE")"; then
        echo "Staged OriginRouter package failed pre-commit verification." >&2
        cleanup_staging_dir
        return 1
      fi
      ACTIVE_STAGING_DIR=""
      echo "==> Activated OriginRouter CLI $installed_version"
      return 0
    fi
    cleanup_staging_dir
    if [[ "$attempt" -lt "$max_attempts" ]]; then
      echo "==> npm install attempt $attempt failed; retrying in 3s..." >&2
      sleep 3
    fi
    attempt=$((attempt + 1))
  done

  ACTIVE_INSTALL_LOG=""
  install_log="$(<"$install_log_file")"
  echo "$install_log" >&2
  echo "npm installation log saved at: $install_log_file" >&2
  echo "OriginRouter CLI installation failed." >&2
  echo "Verify that $MANAGED_ROOT is writable and that the npm registry is reachable." >&2
  echo "The installer does not use sudo or change npm permissions automatically." >&2
  return 1
}

ORIGINAL_CALLER_PATH="${PATH:-}"

if ! install_cli_from_npm; then
  exit 1
fi

ensure_managed_bin_on_path
hash -r
CLI="$MANAGED_BIN_DIR/originrouter"
if [[ ! -x "$CLI" ]]; then
  echo "OriginRouter was installed, but $CLI is not executable." >&2
  exit 1
fi

"$CLI" --version
echo "==> Preparing the OriginRouter runtime"
if [[ -r /dev/tty ]]; then
  "$CLI" setup "${SETUP_ARGS[@]}" </dev/tty
elif [[ " ${SETUP_ARGS[*]} " == *" --yes "* ]]; then
  "$CLI" setup "${SETUP_ARGS[@]}"
else
  echo "Interactive setup requires a terminal. Re-run from a terminal or pass --yes." >&2
  exit 1
fi

if [[ -n "$EXISTING_COMMAND" && "$EXISTING_COMMAND" != "$CLI" ]]; then
  echo "==> Removing legacy global npm copy at $EXISTING_COMMAND"
  if npm uninstall --global "$PACKAGE_NAME" >/dev/null 2>&1; then
    echo "==> Removed legacy global npm copy of $PACKAGE_NAME"
  else
    echo "==> Note: an older OriginRouter command still exists at $EXISTING_COMMAND."
    echo "    Your shell PATH now prioritizes $MANAGED_BIN_DIR; remove the old copy if desired:"
    echo "    npm uninstall --global @originrouter/cli"
  fi
fi

echo "==> OriginRouter installation complete"
case ":$ORIGINAL_CALLER_PATH:" in
  *":$MANAGED_BIN_DIR:"*) ;;
  *)
    echo "==> To use \`originrouter\` in this terminal right away, run:"
    echo "    export PATH=\"$MANAGED_BIN_DIR:\$PATH\""
    ;;
esac
