# The voice trial (PAN-7835)

These scripts find out whether the speech model Haru can say an agent's answers, and how fast, how big and how hot it is.
The rules and the order of the runs are in `.pan/drafts/PAN-7835.md` (WI-2 and WI-3).

**No run on the graphics card without the operator's yes, and none without `guard.py`.** The watcher starts a run only when
the card is cool and free and the processor is below 80 °C, for a full minute, and ends it at 75 °C, at 90 °C on the processor, or after 115 seconds.

| File | What it does |
|---|---|
| `guard.py` | The watcher. Exit codes: the command's own, 75 conditions not met, 76 stopped by a limit, 77 no further run allowed |
| `all_slots.mjs` | Takes every slot of the admission queue for one run, so that no build or test runs beside it; at most 5 minutes |
| `pacer.py` | Decides Haru's token of each frame |
| `run_haru.py` | Lets Haru say the texts, or holds one live call |
| `run_speech_cpp.py` | Holds one live call with Haru in speech.cpp and times each frame |
| `make_clips.py` | Makes voices, questions and the baseline with Overdeck's voice design |
| `score.py` | Writes down what was said, counts wrong words, and decides |
| `make_report.py` | Makes the samples, the listening page and the tables of the report |
| `texts.json` | The 12 texts with their key words |

Tests, without torch and without a graphics card:

```bash
python3 -m unittest discover -s scripts/voice-trial/tests -v
```

## Preparation

Run everything from the root of the repository. All downloads go to `~/.overdeck/voice-trial`.

```bash
T=~/.overdeck/voice-trial
export HF_HOME=$T/hf UV_CACHE_DIR=$T/uv SPEECH_MODEL_DIR=$T/speech-models
mkdir -p $T/haru-4b $T/speech

# Haru's weights at a fixed revision (10.5 GB)
B=https://huggingface.co/higurashi-ai/Haru-4B/resolve/8d6e83bcd3701a76fc27a764965665da1df7da78
for f in config.json tokenizer.json model.safetensors; do curl -fL -C - -o $T/haru-4b/$f $B/$f; done
sha256sum -c - <<EOF
ad2c3534ef6bd88525e22e5da3ac4fb739368406bf3b1c852cbafbade647c0fa  $T/haru-4b/model.safetensors
06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523  $T/haru-4b/tokenizer.json
EOF

# The packages (about 3.5 GB); uv checks the hash of each one
uv venv --python 3.12 $T/venv
uv pip install --python $T/venv/bin/python --require-hashes --index-strategy unsafe-best-match \
  -r scripts/voice-trial/requirements.txt

# speech.cpp and its smaller form of Haru (6.6 GB). Its install.sh is not used, because it changes the PATH
curl -fL -o $T/speech.zip \
  https://github.com/nyosegawa/speech.cpp/releases/download/v0.20.3/speech-0.20.3-linux-x64-vulkan.zip
echo "92a9fc634d4c8f45828c72e543c120dea6a6f520e882c7c68c8a7a719da95ba1  $T/speech.zip" | sha256sum -c -
unzip -d $T/speech $T/speech.zip
SPEECH=$(find $T/speech -type f -name speech)
sha256sum $($SPEECH pull haru-4b:q8_0)   # c372a527e63ca4251429a48863535b8bca03ebd6f414bbf31f28a9d175349934
```

`requirements.txt` was made with:

```bash
printf '%s\n' haru-speech==0.2.1 torch==2.11.0 transformers==5.24.1 'tokenizers<1' faster-whisper==1.2.1 > in.txt
uv pip compile in.txt --python-version 3.12 --python-platform x86_64-manylinux_2_28 --generate-hashes \
  --extra-index-url https://download.pytorch.org/whl/cu128 --index-strategy unsafe-best-match --emit-index-url \
  --no-annotate -o scripts/voice-trial/requirements.txt
```

## The runs

One after the other. `all_slots.mjs` lets running builds and tests finish, keeps new ones waiting, and gives the slots
back after the run, so the others work during the pause of 2 minutes. Exit code 75 means: wait and try again later.

```bash
run()  { node scripts/voice-trial/all_slots.mjs python3 scripts/voice-trial/guard.py --name "$@"; }
COOL="taskset -c $(cat /sys/devices/cpu_atom/cpus)"   # the efficiency cores of an Intel processor stay cooler
hear() { node scripts/voice-trial/all_slots.mjs nice -n 19 python3 scripts/voice-trial/guard.py --name "hear-$1" --no-gpu -- $COOL \
           env -u HF_HOME $T/venv/bin/python scripts/voice-trial/score.py transcribe "$2"; }
haru() { name=$1; shift; run "$name" -- $COOL $T/venv/bin/python scripts/voice-trial/run_haru.py \
           --model $T/haru-4b --questions $T/clips --out "$T/$name" "$@"; }
DAEMON=<main checkout>/packages/qwen-tts-linux-x64/.venv/bin/python   # the Python of the speech daemon
clips() { run "$1" -- $COOL env -u HF_HOME HF_HUB_OFFLINE=1 $DAEMON scripts/voice-trial/make_clips.py "$2" "$3"; }

run watcher-test --stop-card 40 -- sleep 60          # must end with 76, by the card's temperature
clips C1 voices $T/clips
clips C2 texts $T/C2;                                                          hear C2 $T/C2
haru H0 --voice $T/clips/voice1.wav --seed 1 --way burst --texts 1-2;          hear H0 $T/H0
haru H1 --voice $T/clips/voice1.wav --seed 1 --way burst --texts 1-6;          hear H1 $T/H1
haru H2 --voice $T/clips/voice1.wav --seed 1 --way own-pauses --texts 1-6;     hear H2 $T/H2
haru H3 --voice $T/clips/voice1.wav --seed 1 --way phrases --texts 1-6;        hear H3 $T/H3
WAY=$(python3 scripts/voice-trial/score.py best $T/H1 $T/H2 $T/H3)
haru H4 --voice $T/clips/voice1.wav --seed 1 --way $WAY --texts 7-12;          hear H4 $T/H4
haru H5 --voice $T/clips/voice2.wav --seed 2 --way $WAY --texts 1-6;           hear H5 $T/H5
haru H6 --voice $T/clips/voice2.wav --seed 2 --way $WAY --texts 7-12;          hear H6 $T/H6
haru H7 --live --voice $T/clips/voice1.wav --seed 1 --way $WAY;                hear H7 $T/H7
# a 40 s recording of the user: the four questions with 6 s of silence after each
$T/venv/bin/python -c 'import sys, numpy as np, soundfile as sf; t = sys.argv[1]; sf.write(f"{t}/question40.wav",
np.concatenate([np.append(sf.read(f"{t}/clips/question{n}.wav")[0], np.zeros(6 * 24000)) for n in (1, 2, 3, 4)])[:40 * 24000],
24000, "PCM_16")' $T
run S1 -- $COOL python3 scripts/voice-trial/run_speech_cpp.py $SPEECH $T/clips/voice1.wav $T/question40.wav $T/reply.wav

# H1, H2 or H3 is the first half of the best way
python3 scripts/voice-trial/score.py verdict $T/C2 $T/<best of H1 to H3>,$T/H4 $T/H5,$T/H6
python3 scripts/voice-trial/make_report.py $T <best of H1 to H3> docs/research/haru-voice
```

After a run that was stopped by time, repeat it once with half the texts. After a stop at 75 °C no further run starts.

## Deleting everything

Look first, then delete. The voice models of Overdeck's own speech are elsewhere and stay.

```bash
ls ~/.overdeck/voice-trial
rm -rf ~/.overdeck/voice-trial
```
