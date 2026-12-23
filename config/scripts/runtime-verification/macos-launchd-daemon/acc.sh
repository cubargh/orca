# real reads, each limited to 6 s so an unanswered prompt shows as "asked"
t() { n=$1; shift; perl -e 'alarm 6; exec @ARGV' "$@" >/dev/null 2>&1; c=$?; [ $c = 0 ] && printf '%s ' "$n=ok " || { [ $c = 142 ] && printf '%s ' "$n=asked " || printf '%s ' "$n=refused "; }; }
for x in "$@"; do case $x in
 fda) t fda head -c1 "$HOME/Library/Application Support/com.apple.TCC/TCC.db";;
 desk) t desktop ls "$HOME/Desktop";; docs) t documents ls "$HOME/Documents";; dl) t downloads ls "$HOME/Downloads";; esac; done
/private/tmp/ofl/probe | python3 -c 'import json,sys; j=json.load(sys.stdin); d=j["decisions"]; print("mic="+d["Microphone"],"screen="+d["ScreenCapture"],"fdaDecision="+d["SystemPolicyAllFiles"],"by="+j["responsible"].split("/")[-1].replace(" ","_"))'
