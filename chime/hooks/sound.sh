#!/bin/bash
# Audible cue & terminal tab-title sync for Antigravity / Gemini CLI.
#
# Three distinct sounds so you know what happened without looking at the screen:
#   DONE_SOUND   -- the main session is actually finished and idle (Hero.aiff)
#   ASK_SOUND    -- the agent is blocked on your decision (ask_question or a
#                   plan/artifact with RequestFeedback=true) (Ping.aiff)
#   ERROR_SOUND  -- the turn terminated with an error (Basso.aiff)
#
# Also updates the owning terminal tab title via OSC 1 (e.g.
# "✅ ipab · Project Startup Guide") so multiple `agy` tabs in iTerm2/etc. are
# immediately distinguishable.
#
# Overridable per machine via env vars OR ~/.gemini/config/chime.env
# (explicit env vars always win over chime.env):
#   GEMINI_CHIME_OFF=1               disable sounds (tab title still optional)
#   GEMINI_CHIME_DONE=<path|name>    sound for "finished" (default: Hero.aiff)
#   GEMINI_CHIME_ASK=<path|name>     sound for "needs decision" (default: Ping.aiff)
#   GEMINI_CHIME_ERROR=<path|name>   sound for "error" (default: Basso.aiff)
#   GEMINI_CHIME_VOLUME=0.6          afplay volume
#   GEMINI_CHIME_REPEAT=3            how many times to play
#   GEMINI_CHIME_GAP=0.2             seconds between repeats
#   GEMINI_CHIME_ASK_DEDUP=10        seconds one blocked episode stays deduplicated
#   GEMINI_CHIME_DONE_DELAY=3        seconds DONE waits for a follow-up invocation
#   GEMINI_CHIME_LOG=<path>          append a line per chime (diagnostics)
#   GEMINI_CHIME_SAY=1               speak window title instead of chimes (0 for sounds)
#   GEMINI_CHIME_VOICE=Tingting      `say` voice (list: say -v '?')
#   GEMINI_CHIME_TAB_TITLE=1         sync terminal tab title via OSC 1 (0 disables)
#   GEMINI_CHIME_CONFIG=<path>       config file (default: ~/.gemini/config/chime.env)

set -u

input=$(cat)

# Emit the required JSON response for Antigravity's hook contract.
# Must always produce valid JSON on stdout and exit 0.
detect_event_fallback() {
  case "$input" in
    *'"hookEventName":"PreToolUse"'*|*'"hookEventName": "PreToolUse"'*)
      printf 'PreToolUse' ;;
    *) printf '' ;;
  esac
}

emit_result() {
  if [ "${event:-}" = "PreToolUse" ]; then
    printf '{"decision":"allow"}\n'
  else
    printf '{}\n'
  fi
}

# Load allowlisted GEMINI_CHIME_* defaults from ~/.gemini/config/chime.env
# without executing arbitrary shell code. Explicit env vars always take priority.
load_config_file() {
  local cfg="${GEMINI_CHIME_CONFIG:-${HOME:-}/.gemini/config/chime.env}"
  [ -r "$cfg" ] || return 0
  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    # Trim leading whitespace
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in ""|\#*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"
    val="${line#*=}"
    # Trim trailing whitespace on key and leading/trailing whitespace on val
    key="${key%"${key##*[![:space:]]}"}"
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    # Strip matching surrounding quotes
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    case "$key" in
      GEMINI_CHIME_OFF|GEMINI_CHIME_DONE|GEMINI_CHIME_ASK|GEMINI_CHIME_ERROR|\
      GEMINI_CHIME_VOLUME|GEMINI_CHIME_REPEAT|GEMINI_CHIME_GAP|\
      GEMINI_CHIME_ASK_DEDUP|GEMINI_CHIME_DONE_DELAY|GEMINI_CHIME_LOG|\
      GEMINI_CHIME_SAY|GEMINI_CHIME_VOICE|GEMINI_CHIME_TAB_TITLE|GEMINI_CHIME_TAB_TTY)
        if [ -z "${!key+x}" ]; then
          printf -v "$key" '%s' "$val"
        fi
        ;;
    esac
  done < "$cfg"
}

resolve_sound() {
  local s="${1:-}"
  [ -n "$s" ] || return 0
  case "$s" in
    \~/*) s="${HOME:-}/${s#\~/}" ;;
  esac
  case "$s" in
    */*) printf '%s' "$s" ;;
    *)
      if [ -r "/System/Library/Sounds/$s" ]; then
        printf '/System/Library/Sounds/%s' "$s"
      elif [ -r "/System/Library/Sounds/$s.aiff" ]; then
        printf '/System/Library/Sounds/%s.aiff' "$s"
      else
        printf '%s' "$s"
      fi
      ;;
  esac
}

load_config_file

if ! command -v jq >/dev/null 2>&1; then
  event=$(detect_event_fallback)
  emit_result
  exit 0
fi

field() { printf '%s' "$input" | jq -r "($1) | if . == null then empty else . end" 2>/dev/null; }

event=$(field '.hookEventName')
conversation=$(field '.conversationId')
cwd=$(field '.cwd')

CHIME_OFF="${GEMINI_CHIME_OFF:-0}"
TAB_TITLE_ON="${GEMINI_CHIME_TAB_TITLE:-1}"

# If both sound and tab-title sync are off, exit immediately.
if [ "$CHIME_OFF" = "1" ] && [ "$TAB_TITLE_ON" != "1" ]; then
  emit_result
  exit 0
fi

DONE_SOUND=$(resolve_sound "${GEMINI_CHIME_DONE-/System/Library/Sounds/Hero.aiff}")
ASK_SOUND=$(resolve_sound "${GEMINI_CHIME_ASK-/System/Library/Sounds/Ping.aiff}")
ERROR_SOUND=$(resolve_sound "${GEMINI_CHIME_ERROR-/System/Library/Sounds/Basso.aiff}")
VOLUME="${GEMINI_CHIME_VOLUME:-0.6}"
REPEAT="${GEMINI_CHIME_REPEAT:-3}"
GAP="${GEMINI_CHIME_GAP:-0.2}"
ASK_DEDUP="${GEMINI_CHIME_ASK_DEDUP:-10}"
DONE_DELAY="${GEMINI_CHIME_DONE_DELAY:-3}"
CHIME_LOG="${GEMINI_CHIME_LOG:-}"
SAY="${GEMINI_CHIME_SAY:-1}"
VOICE="${GEMINI_CHIME_VOICE:-Tingting}"

state="${TMPDIR:-/tmp}/gemini-chime/${conversation:-noconv}"

# Query Antigravity ConversationService (if env is present) to learn:
#   1. whether this conversation is a subagent (metadata.parentConversationId)
#   2. the human-readable conversation title (annotations.title)
conv_title=""
is_subagent="0"

fetch_conversation_meta() {
  [ -n "$conversation" ] || return 0
  if [ -f "$state/is_subagent" ]; then
    is_subagent=$(cat "$state/is_subagent" 2>/dev/null)
    [ "$is_subagent" = "1" ] && return 0
  fi
  [ -n "${ANTIGRAVITY_LS_ADDRESS:-}" ] || return 0
  [ -n "${ANTIGRAVITY_CSRF_TOKEN:-}" ] || return 0
  command -v curl >/dev/null 2>&1 || return 0

  local resp parent
  resp=$(curl -sS --max-time 0.5 -X POST \
    "http://${ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/GetConversation" \
    -H "Content-Type: application/json" \
    -H "Connect-Protocol-Version: 1" \
    -H "x-antigravity-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d "{\"conversationId\":\"${conversation}\"}" 2>/dev/null) || return 0
  [ -n "$resp" ] || return 0

  parent=$(printf '%s' "$resp" | jq -r '.metadata.parentConversationId // empty' 2>/dev/null)
  conv_title=$(printf '%s' "$resp" | jq -r '.annotations.title // empty' 2>/dev/null)
  mkdir -p "$state"
  if [ -n "$parent" ]; then
    is_subagent="1"
    printf '1' > "$state/is_subagent"
  else
    is_subagent="0"
    printf '0' > "$state/is_subagent"
  fi
}

# Build spoken name & terminal tab label.
build_names() {
  local project=""
  [ -n "$cwd" ] && project=$(basename "$cwd")

  local title="$conv_title"
  [ "$title" = "agy" ] && title=""

  # Spoken name: prefer conversation title, else project folder, else "Gemini".
  if [ -n "$title" ]; then
    spoken_name="$title"
  elif [ -n "$project" ]; then
    spoken_name="$project"
  else
    spoken_name="Gemini"
  fi
  spoken_name=$(printf '%s' "$spoken_name" | tr '_-' '  ')

  # Tab label: "project · title" when both exist and differ, so multiple tabs
  # in the same repo OR across repos are both distinguishable at a glance.
  if [ -n "$project" ] && [ -n "$title" ]; then
    local title_lc proj_lc
    title_lc=$(printf '%s' "$title" | tr '[:upper:]' '[:lower:]')
    proj_lc=$(printf '%s' "$project" | tr '[:upper:]' '[:lower:]')
    case "$title_lc" in
      *"$proj_lc"*) tab_label="$title" ;;
      *) tab_label="${project} · ${title}" ;;
    esac
  elif [ -n "$title" ]; then
    tab_label="$title"
  elif [ -n "$project" ]; then
    tab_label="$project"
  else
    tab_label="Gemini"
  fi

  # Strip control characters and keep concise for tab bars.
  tab_label=$(printf '%s' "$tab_label" | tr -d '\000-\037\177')
  if [ "${#tab_label}" -gt 40 ]; then
    tab_label="${tab_label:0:39}…"
  fi
}

# Find the TTY owned by the ancestor `agy` CLI process (or use explicit override).
find_tab_tty() {
  if [ -n "${GEMINI_CHIME_TAB_TTY:-}" ]; then
    printf '%s' "$GEMINI_CHIME_TAB_TTY"
    return 0
  fi
  local pid="$$" depth=0 ppid tty comm fallback=""
  while [ "$depth" -lt 12 ] && [ -n "$pid" ] && [ "$pid" -gt 1 ] 2>/dev/null; do
    read -r ppid tty comm < <(ps -o ppid=,tty=,comm= -p "$pid" 2>/dev/null) || break
    if [ -n "$tty" ] && [ "$tty" != "??" ] && [ -w "/dev/$tty" ]; then
      local base_comm="${comm##*/}"
      if [ "$base_comm" = "agy" ]; then
        printf '/dev/%s' "$tty"
        return 0
      fi
      [ -z "$fallback" ] && fallback="/dev/$tty"
    fi
    pid="$ppid"
    depth=$((depth + 1))
  done
  [ -n "$fallback" ] && printf '%s' "$fallback"
}

set_tab_title() {
  [ "$TAB_TITLE_ON" = "1" ] || return 0
  local icon="$1"
  local target
  target=$(find_tab_tty)
  [ -n "$target" ] || return 0
  # Write OSC 1 (tab title) directly to the terminal TTY, never to hook stdout.
  printf '\033]1;%s %s\007' "$icon" "$tab_label" > "$target" 2>/dev/null || true
}

play() {
  local sound="$1" phrase="$2"
  [ "$CHIME_OFF" = "1" ] && return 0

  if [ "$SAY" = "1" ] && command -v say >/dev/null 2>&1; then
    [ -n "$CHIME_LOG" ] && printf '%s %s %s say %s\n' "$(date +%H:%M:%S)" \
      "${conversation:-noconv}" "$event" "$phrase" >> "$CHIME_LOG" 2>/dev/null
    nohup say -v "$VOICE" "$phrase" </dev/null >/dev/null 2>&1 &
    return 0
  fi

  command -v afplay >/dev/null 2>&1 || return 0
  [ -n "$sound" ] && [ -r "$sound" ] || return 0
  [ -n "$CHIME_LOG" ] && printf '%s %s %s %s x%s\n' "$(date +%H:%M:%S)" \
    "${conversation:-noconv}" "$event" "$(basename "$sound")" "$REPEAT" \
    >> "$CHIME_LOG" 2>/dev/null
  nohup bash -c '
    for _ in $(seq "$1"); do afplay -v "$2" "$4"; sleep "$3"; done
  ' _ "$REPEAT" "$VOLUME" "$GAP" "$sound" </dev/null >/dev/null 2>&1 &
}

ask() {
  set_tab_title "❓"
  local now last
  now=$(date +%s)
  last=$(cat "$state/last_ask" 2>/dev/null)
  case "$last" in ""|*[!0-9]*) last=0 ;; esac
  [ "$(( now - last ))" -lt "$ASK_DEDUP" ] && return 0
  mkdir -p "$state"
  printf '%s' "$now" > "$state/last_ask"
  play "$ASK_SOUND" "$spoken_name 需要你决定"
}

done_later() {
  if [ "$DONE_DELAY" = "0" ]; then
    set_tab_title "✅"
    play "$DONE_SOUND" "$spoken_name 完成了"
    return 0
  fi
  mkdir -p "$state"
  local token="$$.$RANDOM"
  printf '%s' "$token" > "$state/pending_done"
  local tab_target=""
  [ "$TAB_TITLE_ON" = "1" ] && tab_target=$(find_tab_tty)
  (
    sleep "$DONE_DELAY"
    [ "$(cat "$state/pending_done" 2>/dev/null)" = "$token" ] || exit 0
    rm -f "$state/pending_done"
    [ -n "$tab_target" ] && printf '\033]1;✅ %s\007' "$tab_label" > "$tab_target" 2>/dev/null || true
    play "$DONE_SOUND" "$spoken_name 完成了"
  ) </dev/null >/dev/null 2>&1 &
}

case "$event" in
  SessionStart)
    rm -rf "$state"
    fetch_conversation_meta
    if [ "$is_subagent" != "1" ]; then
      build_names
      set_tab_title "⏳"
    fi
    ;;

  PreInvocation)
    # A new invocation cancels any pending deferred DONE from a prior Stop.
    # Do NOT clear pending_feedback here: after PostToolUse(RequestFeedback=true)
    # the model runs one more invocation to write its summary before Stop.
    rm -f "$state/pending_done"
    fetch_conversation_meta
    if [ "$is_subagent" != "1" ]; then
      build_names
      set_tab_title "⏳"
    fi
    ;;

  PreToolUse)
    tool=$(field '.toolCall.name')
    if [ "$tool" = "ask_question" ]; then
      fetch_conversation_meta
      if [ "$is_subagent" != "1" ]; then
        build_names
        ask
      fi
    fi
    ;;

  PostToolUse)
    tool=$(field '.toolCall.name')
    case "$tool" in
      write_file|edit_file)
        req_fb=$(field '.toolCall.args.ArtifactMetadata.RequestFeedback')
        if [ "$req_fb" = "true" ]; then
          mkdir -p "$state"
          touch "$state/pending_feedback"
        fi
        ;;
    esac
    ;;

  Stop)
    fetch_conversation_meta
    if [ "$is_subagent" != "1" ]; then
      build_names
      reason=$(field '.terminationReason')
      fully_idle=$(field '.fullyIdle')
      case "$reason" in
        USER_CANCELED)
          rm -f "$state/pending_done" "$state/pending_feedback"
          set_tab_title "⏹"
          ;;
        ERROR)
          rm -f "$state/pending_done" "$state/pending_feedback"
          set_tab_title "❌"
          play "$ERROR_SOUND" "$spoken_name 出错了"
          ;;
        *)
          if [ "$fully_idle" != "false" ]; then
            if [ -f "$state/pending_feedback" ]; then
              rm -f "$state/pending_feedback"
              ask
            else
              done_later
            fi
          fi
          ;;
      esac
    fi
    ;;
esac

emit_result
exit 0
