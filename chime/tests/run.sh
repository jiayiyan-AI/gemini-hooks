#!/bin/bash
# Replays Antigravity hook event sequences through sound.sh and asserts
# stdout JSON contract, played sounds/speech, and OSC 1 tab titles.
# afplay, say, and curl are stubbed via PATH so nothing actually plays or
# hits the network, and no test-only branch is needed in sound.sh.
set -u

HOOK="$(cd "$(dirname "$0")/.." && pwd)/hooks/sound.sh"
pass=0; fail=0

stub_dir=$(mktemp -d)
trap 'rm -rf "$stub_dir"' EXIT

cat > "$stub_dir/afplay" <<'STUB'
#!/bin/bash
# args: -v <volume> <file>
basename "$3" >> "$CHIME_TEST_LOG"
STUB
chmod +x "$stub_dir/afplay"

cat > "$stub_dir/say" <<'STUB'
#!/bin/bash
# args: -v <voice> <text>
printf 'say[%s]:%s\n' "$2" "$3" >> "$CHIME_TEST_LOG"
STUB
chmod +x "$stub_dir/say"

cat > "$stub_dir/curl" <<'STUB'
#!/bin/bash
if [ -n "${CHIME_TEST_CONV_JSON:-}" ]; then
  printf '%s' "$CHIME_TEST_CONV_JSON"
  exit 0
fi
exit 1
STUB
chmod +x "$stub_dir/curl"

export PATH="$stub_dir:$PATH"

setup() {
  TEST_TMP=$(mktemp -d)
  export TMPDIR="$TEST_TMP"
  export CHIME_TEST_LOG="$TEST_TMP/played"
  export GEMINI_CHIME_TAB_TTY="$TEST_TMP/tty"
  export GEMINI_CHIME_CONFIG="$TEST_TMP/no-config.env"
  : > "$CHIME_TEST_LOG"
  : > "$GEMINI_CHIME_TAB_TTY"
  export GEMINI_CHIME_REPEAT=1 GEMINI_CHIME_GAP=0 GEMINI_CHIME_DONE_DELAY=0 GEMINI_CHIME_SAY=0
  unset GEMINI_CHIME_OFF GEMINI_CHIME_DONE GEMINI_CHIME_ASK GEMINI_CHIME_ERROR \
    GEMINI_CHIME_VOLUME GEMINI_CHIME_ASK_DEDUP GEMINI_CHIME_LOG \
    GEMINI_CHIME_VOICE GEMINI_CHIME_TAB_TITLE \
    ANTIGRAVITY_LS_ADDRESS ANTIGRAVITY_CSRF_TOKEN CHIME_TEST_CONV_JSON 2>/dev/null || true
}

settle() {
  local want="${1:-1}" i=0
  while [ "$i" -lt 25 ]; do
    [ "$(wc -l < "$CHIME_TEST_LOG" | tr -d ' ')" -ge "$want" ] && return
    sleep 0.1; i=$((i + 1))
  done
}

send() { printf '%s' "$1" | "$HOOK"; }

played() { settle "${1:-1}"; tr '\n' ' ' < "$CHIME_TEST_LOG" | sed 's/ *$//'; }

# Extract the last OSC 1 title written to the fake TTY (strip ESC ] 1 ; and BEL).
last_tab() {
  python3 -c '
import sys, re
data = open(sys.argv[1], "rb").read()
matches = re.findall(rb"\x1b\]1;([^\x07]*)\x07", data)
sys.stdout.write(matches[-1].decode("utf-8", "replace") if matches else "")
' "$GEMINI_CHIME_TAB_TTY"
}

check() {
  local name="$1" want="$2" got="$3"
  if [ "$got" = "$want" ]; then
    pass=$((pass + 1)); printf '  ok   %s\n' "$name"
  else
    fail=$((fail + 1)); printf '  FAIL %s\n       want=[%s] got=[%s]\n' "$name" "$want" "$got"
  fi
}

ev() { printf '{"hookEventName":"%s","conversationId":"c1","cwd":"/w/ipab"}' "$1"; }
evStop() {
  local reason="${1:-NO_TOOL_CALL}" idle="${2:-true}" cid="${3:-c1}" cwd="${4:-/w/ipab}"
  printf '{"hookEventName":"Stop","conversationId":"%s","cwd":"%s","terminationReason":"%s","fullyIdle":%s}' \
    "$cid" "$cwd" "$reason" "$idle"
}
evPreTool() {
  local tool="$1" cid="${2:-c1}" cwd="${3:-/w/ipab}"
  printf '{"hookEventName":"PreToolUse","conversationId":"%s","cwd":"%s","toolCall":{"id":"t1","name":"%s","args":{}}}' \
    "$cid" "$cwd" "$tool"
}
evPostWrite() {
  local tool="$1" fb="$2" cid="${3:-c1}"
  printf '{"hookEventName":"PostToolUse","conversationId":"%s","cwd":"/w/ipab","toolCall":{"id":"t1","name":"%s","args":{"Path":"/a","ArtifactMetadata":{"RequestFeedback":%s}}}}' \
    "$cid" "$tool" "$fb"
}

echo "gemini-hooks chime/hooks/sound.sh behaviour"

# --- stdout JSON contract ---------------------------------------------------
setup
out=$(send "$(evStop)")
check "Stop stdout is valid empty JSON {}" "{}" "$out"

setup
out=$(send "$(evPreTool ask_question)")
check "PreToolUse stdout is allow decision JSON" '{"decision":"allow"}' "$out"

setup
out=$(GEMINI_CHIME_OFF=1 GEMINI_CHIME_TAB_TITLE=0 send "$(evPreTool ask_question)")
check "PreToolUse still returns allow JSON when disabled" '{"decision":"allow"}' "$out"

setup
out=$(GEMINI_CHIME_OFF=1 GEMINI_CHIME_TAB_TITLE=0 send "$(evStop)")
check "Stop still returns {} when disabled" "{}" "$out"

# --- three cue types: DONE / ASK / ERROR ------------------------------------
setup
send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "Stop (fullyIdle=true) -> Hero.aiff" "Hero.aiff" "$(played)"
check "Stop (fullyIdle=true) -> tab title ✅ ipab" "✅ ipab" "$(last_tab)"

setup
send "$(evStop NO_TOOL_CALL false)" >/dev/null
check "Stop (fullyIdle=false, background busy) -> silent" "" "$(played)"
check "Stop (fullyIdle=false) -> tab title untouched" "" "$(last_tab)"

setup
send "$(evStop USER_CANCELED true)" >/dev/null
check "Stop (USER_CANCELED) -> silent" "" "$(played)"
check "Stop (USER_CANCELED) -> tab title ⏹ ipab" "⏹ ipab" "$(last_tab)"

setup
send "$(evStop ERROR true)" >/dev/null
check "Stop (ERROR) -> Basso.aiff" "Basso.aiff" "$(played)"
check "Stop (ERROR) -> tab title ❌ ipab" "❌ ipab" "$(last_tab)"

setup
send "$(evPreTool ask_question)" >/dev/null
check "PreToolUse(ask_question) -> Ping.aiff" "Ping.aiff" "$(played)"
check "PreToolUse(ask_question) -> tab title ❓ ipab" "❓ ipab" "$(last_tab)"

setup
send "$(evPreTool run_command)" >/dev/null
check "PreToolUse(unrelated tool) -> silent" "" "$(played)"

# --- ASK deduplication ------------------------------------------------------
setup
send "$(evPreTool ask_question)" >/dev/null
send "$(evPreTool ask_question)" >/dev/null
check "repeated ask_question inside dedup window -> one ASK" "Ping.aiff" "$(played 2)"

setup
GEMINI_CHIME_ASK_DEDUP=0 send "$(evPreTool ask_question)" >/dev/null
GEMINI_CHIME_ASK_DEDUP=0 send "$(evPreTool ask_question)" >/dev/null
check "separate ask_question with DEDUP=0 -> two ASK" "Ping.aiff Ping.aiff" "$(played 2)"

setup
send "$(evPreTool ask_question)" >/dev/null
send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "Stop right after ASK still rings DONE" "Ping.aiff Hero.aiff" "$(played 2)"

# --- RequestFeedback artifact -> Stop upgraded to ASK -----------------------
setup
send "$(evPostWrite write_file true)" >/dev/null
send "$(ev PreInvocation)" >/dev/null
send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "RequestFeedback write_file -> PreInvocation -> Stop rings ASK" "Ping.aiff" "$(played)"
check "RequestFeedback Stop -> tab title ❓ ipab" "❓ ipab" "$(last_tab)"

# Flag must be consumed so the following normal Stop rings DONE.
send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "next Stop after RequestFeedback consumed -> DONE" "Ping.aiff Hero.aiff" "$(played 2)"

setup
send "$(evPostWrite edit_file true)" >/dev/null
send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "RequestFeedback edit_file -> Stop rings ASK" "Ping.aiff" "$(played)"

setup
send "$(evPostWrite write_file false)" >/dev/null
send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "normal write_file (RequestFeedback=false) -> DONE" "Hero.aiff" "$(played)"

setup
send "$(evPostWrite write_file true)" >/dev/null
send "$(evStop NO_TOOL_CALL false)" >/dev/null
check "RequestFeedback + Stop(fullyIdle=false) -> still silent" "" "$(played)"
send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "RequestFeedback preserved until fullyIdle=true -> ASK" "Ping.aiff" "$(played)"

setup
send "$(evPostWrite write_file true)" >/dev/null
send "$(evStop USER_CANCELED true)" >/dev/null
send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "USER_CANCELED clears RequestFeedback -> next Stop is DONE" "Hero.aiff" "$(played)"

# --- deferred DONE cancelled by immediate PreInvocation ---------------------
setup
GEMINI_CHIME_DONE_DELAY=1 send "$(evStop NO_TOOL_CALL true)" >/dev/null
send "$(ev PreInvocation)" >/dev/null
sleep 1.4
check "Stop then immediate PreInvocation -> no premature DONE" "" "$(played)"
check "PreInvocation sets tab title to ⏳ ipab" "⏳ ipab" "$(last_tab)"

setup
GEMINI_CHIME_DONE_DELAY=1 send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "Stop with nothing after -> DONE once delay passes" "Hero.aiff" "$(played)"
check "deferred DONE updates tab title to ✅ ipab" "✅ ipab" "$(last_tab)"

setup
GEMINI_CHIME_DONE_DELAY=1 send "$(evStop NO_TOOL_CALL true c1)" >/dev/null
printf '{"hookEventName":"PreInvocation","conversationId":"c2","cwd":"/w/other"}' | "$HOOK" >/dev/null
check "another conversation's PreInvocation does not cancel c1 DONE" "Hero.aiff" "$(played)"

# --- custom sounds, short names, chime.env & env precedence -----------------
setup
GEMINI_CHIME_DONE="Glass" send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "short macOS sound name resolves to /System/Library/Sounds/Glass.aiff" "Glass.aiff" "$(played)"

setup
GEMINI_CHIME_ERROR="" send "$(evStop ERROR true)" >/dev/null
check "empty GEMINI_CHIME_ERROR mutes error sound" "" "$(played)"

setup
cat > "$TEST_TMP/chime.env" <<'EOF'
# comment
GEMINI_CHIME_DONE="Glass"
GEMINI_CHIME_ASK=Funk.aiff
GEMINI_CHIME_ERROR='Sosumi'
EOF
export GEMINI_CHIME_CONFIG="$TEST_TMP/chime.env"
send "$(evStop NO_TOOL_CALL true)" >/dev/null
send "$(evPreTool ask_question)" >/dev/null
send "$(evStop ERROR true)" >/dev/null
check "chime.env loads DONE/ASK/ERROR overrides" "Glass.aiff Funk.aiff Sosumi.aiff" "$(played 3)"

setup
cat > "$TEST_TMP/chime.env" <<'EOF'
GEMINI_CHIME_DONE=Glass
EOF
export GEMINI_CHIME_CONFIG="$TEST_TMP/chime.env"
GEMINI_CHIME_DONE=Pop send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "explicit env var overrides chime.env" "Pop.aiff" "$(played)"

setup
GEMINI_CHIME_OFF=1 send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "GEMINI_CHIME_OFF=1 mutes sound" "" "$(played)"
check "GEMINI_CHIME_OFF=1 still syncs tab title by default" "✅ ipab" "$(last_tab)"

setup
GEMINI_CHIME_TAB_TITLE=0 send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "GEMINI_CHIME_TAB_TITLE=0 disables tab title writes" "" "$(last_tab)"

# --- default mode is voice announcement (SAY=1) -----------------------------
setup
unset GEMINI_CHIME_SAY
send "$(evStop NO_TOOL_CALL true c1 /w/ipab)" >/dev/null
check "default (GEMINI_CHIME_SAY unset) DONE speaks 完成了" \
  "say[Tingting]:ipab 完成了" "$(played)"

setup
unset GEMINI_CHIME_SAY
send "$(evPreTool ask_question c1 /w/ipab)" >/dev/null
check "default (GEMINI_CHIME_SAY unset) ASK speaks 需要你决定" \
  "say[Tingting]:ipab 需要你决定" "$(played)"

setup
unset GEMINI_CHIME_SAY
send "$(evStop ERROR true c1 /w/ipab)" >/dev/null
check "default (GEMINI_CHIME_SAY unset) ERROR speaks 出错了" \
  "say[Tingting]:ipab 出错了" "$(played)"

setup
unset GEMINI_CHIME_SAY
cat > "$TEST_TMP/chime.env" <<'EOF'
GEMINI_CHIME_SAY=0
EOF
export GEMINI_CHIME_CONFIG="$TEST_TMP/chime.env"
send "$(evStop NO_TOOL_CALL true)" >/dev/null
check "chime.env GEMINI_CHIME_SAY=0 switches back to chime sound" "Hero.aiff" "$(played)"

# --- voice mode (SAY=1) & fallback ------------------------------------------
setup
GEMINI_CHIME_SAY=1 send "$(evStop NO_TOOL_CALL true c1 /w/my_proj)" >/dev/null
check "SAY=1 DONE speaks project name + 完成了" "say[Tingting]:my proj 完成了" "$(played)"

setup
GEMINI_CHIME_SAY=1 GEMINI_CHIME_VOICE=Meijia send "$(evPreTool ask_question c1 /w/dumare)" >/dev/null
check "SAY=1 ASK speaks custom voice + 需要你决定" "say[Meijia]:dumare 需要你决定" "$(played)"

setup
GEMINI_CHIME_SAY=1 send "$(evStop ERROR true c1 /w/ipab)" >/dev/null
check "SAY=1 ERROR speaks 出错了" "say[Tingting]:ipab 出错了" "$(played)"

setup
GEMINI_CHIME_SAY=1 send '{"hookEventName":"Stop","conversationId":"c1","terminationReason":"NO_TOOL_CALL","fullyIdle":true}' >/dev/null
check "SAY=1 without cwd falls back to Gemini" "say[Tingting]:Gemini 完成了" "$(played)"

# Without `say` binary, fall back to chime sound.
setup
nosay=$(mktemp -d)
ln -s "$stub_dir/afplay" "$nosay/afplay"
for b in bash jq cat basename tr grep tail date mkdir touch rm find ls seq sleep nohup dirname printf ps; do
  p=$(PATH=/usr/bin:/bin command -v "$b") && ln -sf "$p" "$nosay/$b"
done
printf '%s' "$(evStop NO_TOOL_CALL true)" \
  | PATH="$nosay" GEMINI_CHIME_SAY=1 /bin/bash "$HOOK" >/dev/null
got=$(played)
rm -rf "$nosay"
check "SAY=1 without say binary falls back to Hero.aiff" "Hero.aiff" "$got"

# --- ConversationService: subagent silence & real conversation title --------
setup
export ANTIGRAVITY_LS_ADDRESS="127.0.0.1:9999"
export ANTIGRAVITY_CSRF_TOKEN="tok"
export CHIME_TEST_CONV_JSON='{"id":"c1","metadata":{"parentConversationId":null},"annotations":{"title":"Project Startup Guide"}}'
GEMINI_CHIME_SAY=1 send "$(evStop NO_TOOL_CALL true c1 /w/ipab)" >/dev/null
check "GetConversation title wins over cwd in SAY=1" "say[Tingting]:Project Startup Guide 完成了" "$(played)"
check "tab title combines project · conversation title" "✅ ipab · Project Startup Guide" "$(last_tab)"

setup
export ANTIGRAVITY_LS_ADDRESS="127.0.0.1:9999"
export ANTIGRAVITY_CSRF_TOKEN="tok"
export CHIME_TEST_CONV_JSON='{"id":"c1","metadata":{"parentConversationId":null},"annotations":{"title":"Fix ipab startup bug"}}'
send "$(evStop NO_TOOL_CALL true c1 /w/ipab)" >/dev/null
check "tab title avoids duplicating project name already in title" "✅ Fix ipab startup bug" "$(last_tab)"

setup
export ANTIGRAVITY_LS_ADDRESS="127.0.0.1:9999"
export ANTIGRAVITY_CSRF_TOKEN="tok"
export CHIME_TEST_CONV_JSON='{"id":"sub1","metadata":{"parentConversationId":"parent1"},"annotations":{"title":"Research Subagent"}}'
send "$(evStop NO_TOOL_CALL true sub1 /w/ipab)" >/dev/null
send "$(evPreTool ask_question sub1 /w/ipab)" >/dev/null
check "subagent conversation (parentConversationId set) -> silent" "" "$(played)"
check "subagent conversation does not overwrite tab title" "" "$(last_tab)"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
