# Talk with your agent by voice, with Haru: the trial (PAN-7835)

It is **not known yet** whether Haru can say an agent's answers, because Haru has not run here so far. Until a trial says
yes, this is what is left of the feature: Haru listens, reacts and fills the wait, and Overdeck's own voice says the answer.
The recommended engine is **open**: it is speech.cpp if it computes a frame in under 100 ms here (95th percentile), and the
official packages otherwise.

> **Draft.** The trial waits for a quiet computer. Two runs were stopped at 92 °C on the processor, after 1 and 5 seconds,
> while the graphics card was at 52 °C or less. Other work heated the processor, and Haru was not loaded yet. The tables of
> the 12 texts and of all runs, the measured delays and the samples follow with the runs.

## Systems

"Published" figures come from the documents of [speech.cpp 0.20.3](https://github.com/nyosegawa/speech.cpp/blob/v0.20.3/docs/models/haru.md)
and were not checked here. A frame is 133 ms of speech: the time to compute one must stay below that.

| System | Download | Memory | Time for one frame | Heat | State |
|---|---|---|---|---|---|
| Linux, NVIDIA card | 6.62 GB model, 34 MB program | follows | follows | follows | **not tried yet** |
| Linux, AMD card | the same files | no figure | no figure | no figure | **untested**; the program uses Vulkan, which AMD cards have |
| Mac, Apple silicon | 6.62 GB model, 7 MB program | 6.9 GB | 60 ms, at most 64 ms in 99 of 100 (M5) | no figure | **published**; not tried here |
| Windows, NVIDIA card | 6.62 GB model, 22 MB program | 6.8 GB with 10 minutes of conversation | 34 ms, at most 35 ms in 99 of 100 (RTX 2080) | no figure | **untested on Windows**; the figures are published |
| No usable card | 6.62 GB model | no figure | 118 ms on an M5 processor, 122 ms in 99 of 100 | no figure | **published** for the M5 only: too close to 133 ms to rely on |

- **Overdeck's voice for the answers** adds 1.21 GB to the download (`qwen3-tts-0.6b` in speech.cpp).
- **Smaller forms of Haru do not help.** Below the 8-bit form (`q8_0`), its text breaks.
- **A shared card can be late.** On a Windows computer with 8 GB, whose other programs held 3.2 GB, 68 of 143 frames of the
  first conversation came late.

## What was not tried, and why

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

In `~/.overdeck/voice-trial/` on the computer of the trial, 24 GB. They are deleted when the tickets are written. The
scripts and every command are in [scripts/voice-trial](../../../scripts/voice-trial/README.md).
