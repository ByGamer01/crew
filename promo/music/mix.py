"""Joins intro + demo + outro and lays the voiceover and ducked music under them.

Run from promo/: python3 music/mix.py  ->  out/crew-demo-45s.mp4
Each line of music/voiceover.tsv is "start seconds<TAB>text"; its audio is out/vo/l<N>.mp3, made with
  edge-tts --voice en-US-AndrewMultilingualNeural --rate=+6% --text "<text>" --write-media out/vo/l<N>.mp3
(the last line uses --rate=+8% so it ends before the video does).
"""
import subprocess

STARTS = [float(line.split("\t")[0]) for line in open("music/voiceover.tsv") if line.strip()]
FADE = 0.6

def duration(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path], capture_output=True, text=True, check=True)
    return float(out.stdout)

body = duration("out/demo-body.mp4")
intro = duration("out/intro.mp4")
total = intro + body + duration("out/outro.mp4") - 2 * FADE

inputs = ["-i", "out/intro.mp4", "-i", "out/demo-body.mp4", "-i", "out/outro.mp4", "-i", "out/music.wav"]
for i in range(len(STARTS)):
    inputs += ["-i", f"out/vo/l{i + 1}.mp3"]

f = [f"[{k}:v]fps=30,format=yuv420p,setsar=1[v{k}]" for k in range(3)]
f.append(f"[v0][v1]xfade=transition=fade:duration={FADE}:offset={intro - FADE:.3f}[v01]")
f.append(f"[v01][v2]xfade=transition=fade:duration={FADE}:offset={intro + body - 2 * FADE:.3f}[v]")
for i, start in enumerate(STARTS):
    ms = int(start * 1000)
    f.append(f"[{4 + i}:a]aresample=44100,aformat=channel_layouts=stereo,adelay={ms}|{ms}[l{i}]")
f.append("".join(f"[l{i}]" for i in range(len(STARTS))) + f"amix=inputs={len(STARTS)}:normalize=0,apad=whole_dur={total:.3f},atrim=0:{total:.3f},asplit[vo1][vo2]")
f.append(f"[3:a]aresample=44100,volume=0.11,atrim=0:{total:.3f}[m]")
f.append("[m][vo1]sidechaincompress=threshold=0.02:ratio=8:attack=15:release=350[md]")
f.append("[md][vo2]amix=inputs=2:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11[a]")

cmd = ["ffmpeg", "-loglevel", "error", "-y", *inputs, "-filter_complex", ";".join(f), "-map", "[v]", "-map", "[a]",
       "-c:v", "libx264", "-crf", "17", "-preset", "slow", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
       "-t", f"{total:.3f}", "-movflags", "+faststart", "out/crew-demo-45s.mp4"]
subprocess.run(cmd, check=True)
assert abs(duration("out/crew-demo-45s.mp4") - total) < 0.2
print(f"out/crew-demo-45s.mp4 {total:.2f}s")
