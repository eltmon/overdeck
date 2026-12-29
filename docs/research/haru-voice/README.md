# Talk with your agent by voice, with Haru: the trial (PAN-7835)

It is **not known** whether Haru can say an agent's answers, because the trial ended before Haru ran.
What is left of the feature: Haru listens, reacts and fills the wait, and Overdeck's own voice says the answer.
The recommended engine is **speech.cpp, for now**: its published speed is well inside our limit of 100 ms for a frame, but
our rule asks for a measurement here, and there is none.

**Why the trial ended.** The processor of the trial computer (Intel i7-13700KF) gets too hot, not the graphics card (NVIDIA
RTX 3090, 24 GB). At rest it is at about 70 °C, and one busy program alone brings it above 90 °C for a second. The watcher
ends a run at 90 °C on the processor. It ended the first run twice, after 1 and 5 seconds, before Haru was loaded. The
operator chose to repair the cooling, which takes days, and to end the trial here (question od-75ee9177, 2026-12-28).
So the trial says nothing for or against Haru.

There are no samples and no listening page, because no sound was made.

## The 12 texts

| Text | Wanted | Overdeck's voice (baseline): heard, wrong words | Haru: heard, wrong words |
|---|---|---|---|
| 1 | The tests pass now. | not tried | not tried |
| 2 | Two tests failed, and both are in the login form. | not tried | not tried |
| 3 | I did not merge it, because the review is still open. | not tried | not tried |
| 4 | Issue seven eight three five is ready for review. | not tried | not tried |
| 5 | The build took eleven minutes, four more than yesterday. | not tried | not tried |
| 6 | I renamed the file and updated the three places that use it. | not tried | not tried |
| 7 | There is a question on your screen. Please answer it there. | not tried | not tried |
| 8 | The server stopped because the disk is full. | not tried | not tried |
| 9 | I need about ten more minutes. Nothing is blocked. | not tried | not tried |
| 10 | Your change broke the phone view, so I took it back out. | not tried | not tried |
| 11 | First I fix the crash, then I write the test, and then I ask for a review. | not tried | not tried |
| 12 | The search is slow because it reads every file twice. I can keep a small index instead, which is about ten times faster, but it uses more disk space. Should I do that? | not tried | not tried |

## Delays

| What | Result |
|---|---|
| Until Haru answers | not tried |
| Until Haru stops when you interrupt | not tried |
| Until given words start | not tried |
| Haru stays silent for 10 s while you speak | not tried |

## The runs

The watcher test came first and ended the process within 0.1 s. Every line is in [runs.jsonl](runs.jsonl).

| Run | Seconds | Highest, card | Highest, processor | Ended by |
|---|---|---|---|---|
| watcher-test | 0.1 | 49 °C | 83 °C | card temperature |
| C1 | 1.1 | 52 °C | 92 °C | processor temperature |
| watcher-test | 0.1 | 50 °C | 77 °C | card temperature |
| C1 | 5.1 | 50 °C | 92 °C | processor temperature |

The first watcher test and the first C1 ran before the start rule was made stricter. From then on, a run started only
below 80 °C on the processor. After the second C1 the rule became a full minute below 80 °C; the watcher then refused each
start, so no further run was lost.

**Not tried, because the processor was too hot:** C2 (the baseline), H0 to H6 (Haru says the 12 texts, in three ways and with
two voices), H7 (a live call) and S1 (speech.cpp). C1 (two voices and four questions) was stopped twice and gave no result.

## Systems

"Published" figures come from the documents of [speech.cpp 0.20.3](https://github.com/nyosegawa/speech.cpp/blob/v0.20.3/docs/models/haru.md)
and were not checked here. A frame is 133 ms of speech: the time to compute one must stay below that.

| System | Download | Memory | Time for one frame | Heat | State |
|---|---|---|---|---|---|
| Linux, NVIDIA card | 6.62 GB model, 34 MB program | no figure | no figure | no figure for Haru; the card was at 52 °C or less without it | **untested**: downloaded and checked here, but Haru did not run |
| Linux, AMD card | the same files | no figure | no figure | no figure | **untested**; the program uses Vulkan, which AMD cards have |
| Mac, Apple silicon | 6.62 GB model, 7 MB program | 6.9 GB | 60 ms, at most 64 ms in 99 of 100 (M5) | no figure | **published**; not tried here |
| Windows, NVIDIA card | 6.62 GB model, 22 MB program | 6.8 GB with 10 minutes of conversation | 34 ms, at most 35 ms in 99 of 100 (RTX 2080) | no figure | **untested on Windows**; the figures are published |
| No usable card | 6.62 GB model | no figure | 118 ms on an M5 processor, 122 ms in 99 of 100 | no figure | **published** for the M5 only: too close to 133 ms to rely on |

- **Overdeck's voice for the answers** adds 1.21 GB to the download (`qwen3-tts-0.6b` in speech.cpp), 7.9 GB
  in all. Published memory: 1.37 GB on an M5, 1.33 GB on an RTX 2080. It is recommended because our own speech program runs
  only on Linux with NVIDIA.
- **Graphics memory needed: 10 GB is our estimate**, not a measurement: 6.9 GB for Haru, 1.4 GB for the voice, and room to spare.
- **Smaller forms of Haru do not help.** Below the 8-bit form (`q8_0`), its text breaks.
- **A shared card can be late.** On a Windows computer with 8 GB, whose other programs held 3.2 GB, 68 of 143 frames of the
  first conversation came late.

## What was not tried, and why

- **Haru itself, on any system:** see the top of this page.
- **Windows:** no Windows computer with a graphics card is here.
- **Mac:** the operator's yes covers this computer only, and the linked Mac was offline.
- **AMD cards:** none is here.
- **A long call:** no run may be longer than 2 minutes, so the heat over a long call stays unknown.
- **Given words in speech.cpp:** it has no call for them. A good result with the official package does not mean that
  speech.cpp can do it; that call would have to be added first.

## Open points for the operator

- **The licence of the sound part.** Haru is under Apache 2.0. Its sound part comes from Microsoft's VibeVoice, which has a
  "research only" note. Whether that note also covers Haru was asked in Haru's issue 19 and not answered.
- **Google on Mac and Windows.** Overdeck's local dictation exists for Linux only. On Mac and Windows the sound of your words
  would go to Google, unless speech.cpp also writes them down (0.84 GB more).

## Where the trial files are

They were deleted on 2026-12-28, after the operator's choice (24 GB). A later trial downloads them again; the scripts and
every command for it are in [scripts/voice-trial](../../../scripts/voice-trial/README.md).

## What comes next

The operator chose to build Talk with the layout `panel` (question od-9123c6a4). The missing trial is the first step of
[issue 7859](https://github.com/eltmon/overdeck/issues/7859), once the cooling is repaired and the operator says yes to it.
