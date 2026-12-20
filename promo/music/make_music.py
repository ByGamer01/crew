"""Original background track for the launch video, synthesized from scratch (no samples, no licence).

Am - F - C - G pads, a soft plucked arpeggio and a light kick at 96 bpm, 46 s, written as a 44.1 kHz WAV.
Usage: python3 make_music.py out.wav
"""
import sys, wave
import numpy as np

SR, BPM, LENGTH = 44100, 96, 46.0
beat = 60 / BPM
t_all = np.arange(int(SR * LENGTH)) / SR
mix = np.zeros_like(t_all)

def hz(midi):
    return 440.0 * 2 ** ((midi - 69) / 12)

def env(n, attack, release):
    e = np.ones(n)
    a, r = int(attack * SR), int(release * SR)
    e[:a] = np.linspace(0, 1, a)
    e[-r:] *= np.linspace(1, 0, r)
    return e

def add(signal, start):
    i = int(start * SR)
    if i >= len(mix):
        return
    j = min(len(mix), i + len(signal))
    mix[i:j] += signal[: j - i]

chords = [[57, 60, 64, 69], [53, 57, 60, 65], [48, 55, 60, 64], [55, 59, 62, 67]]  # Am F C G
bar = 4 * beat
step = 0
t = 0.0
while t < LENGTH:
    chord = chords[step % 4]
    n = int(bar * SR)
    tt = np.arange(n) / SR
    pad = sum(np.sin(2 * np.pi * hz(m) * tt) + 0.5 * np.sin(2 * np.pi * hz(m) * 1.003 * tt) for m in chord)
    add(0.05 * pad * env(n, 0.8, 0.9), t)
    bass = np.sin(2 * np.pi * hz(chord[0] - 12) * tt)
    add(0.09 * bass * env(n, 0.05, 0.6), t)
    for k in range(8):  # eighth-note arpeggio
        m = chord[[0, 1, 2, 3, 2, 1, 2, 3][k]] + 12
        dn = int(beat / 2 * SR)
        x = np.arange(dn) / SR
        pluck = np.sin(2 * np.pi * hz(m) * x) * np.exp(-x * 9)
        add(0.06 * pluck, t + k * beat / 2)
    if t >= bar * 2:  # the pulse enters after two bars
        for k in range(4):
            x = np.arange(int(0.25 * SR)) / SR
            kick = np.sin(2 * np.pi * (45 + 80 * np.exp(-x * 30)) * x) * np.exp(-x * 14)
            add(0.22 * kick, t + k * beat)
    t += bar
    step += 1

mix *= env(len(mix), 1.5, 3.0)
mix /= np.max(np.abs(mix)) * 1.12
assert np.isfinite(mix).all() and np.max(np.abs(mix)) < 1
stereo = np.repeat((mix * 32767).astype(np.int16)[:, None], 2, axis=1)
with wave.open(sys.argv[1], "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes(stereo.tobytes())
