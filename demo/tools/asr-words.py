#!/usr/bin/env python3
"""Word timestamps for a recording, so a voice-over can be cut into its lines exactly.

    demo/work/asr/venv/bin/python demo/tools/asr-words.py narration.mp3 words.json [model=base.en]

Writes [{ "w": "Pareeksha", "s": 0.52, "e": 1.1 }, ...]. Needs `pip install faster-whisper` (a throwaway venv under demo/work/asr is enough);
tools/voice-fit.mjs --align words.json uses the result. Nothing leaves the machine: the model runs locally. The audio is decoded by ffmpeg."""
import json
import subprocess
import sys

import numpy as np
from faster_whisper import WhisperModel

src, out = sys.argv[1], sys.argv[2]
raw = subprocess.run(["ffmpeg", "-v", "error", "-i", src, "-ac", "1", "-ar", "16000", "-f", "f32le", "-"], capture_output=True, check=True).stdout
audio = np.frombuffer(raw, dtype=np.float32)
model = WhisperModel(sys.argv[3] if len(sys.argv) > 3 else "base.en", device="cpu", compute_type="int8", cpu_threads=4)
segments, info = model.transcribe(audio, word_timestamps=True, vad_filter=False, beam_size=5, language="en", condition_on_previous_text=False)
words = []
for seg in segments:
    for w in seg.words or []:
        words.append({"w": w.word.strip(), "s": round(w.start, 3), "e": round(w.end, 3)})
with open(out, "w") as f:
    json.dump(words, f)
print(f"{len(words)} words, {len(audio) / 16000:.1f} s")
