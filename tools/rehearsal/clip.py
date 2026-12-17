"""Keep the action and a short lead-in/out at real speed with game audio."""
import json
from pathlib import Path
import re
import subprocess
import sys

take = Path(sys.argv[1])
summary = json.loads((take / 'verified.json').read_text())
rows = [json.loads(line) for line in (take / 'events.jsonl').read_text().splitlines()]
start = next(row['ms'] for row in rows if row['kind'] == 'dispatch') / 1000
end = max(row['ms'] for row in rows if row['kind'] == 'receipt' and row['method'] != 'aim')
t0 = float(re.search(r'start: ([0-9.]+)', (take / 'ffmpeg.log').read_text())[1])
dest = take / 'action.mp4'
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', str(start-t0-1.25), '-i', str(take/'raw.mp4'),
                '-t', str(end/1000-start+2.65), '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'libx264',
                '-preset', 'veryfast', '-crf', '16', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', str(dest)], check=True)
video, audio = json.loads(subprocess.check_output(['ffprobe','-v','error','-show_streams','-of','json',str(dest)]))['streams']
assert (video['width'],video['height'],video['avg_frame_rate']) == (1920,1080,'60/1')
assert audio['channels']==2 and audio['sample_rate']=='48000'
assert abs(float(video['duration'])-float(audio['duration'])) < .1
stats = subprocess.run(['ffmpeg','-hide_banner','-i',str(dest),'-vn','-af','volumedetect','-f','null','-'],capture_output=True,text=True,check=True)
peak = float(re.search(r'max_volume: ([-.0-9]+)',stats.stderr)[1])
assert peak > -60, 'No clear game audio'
print(summary['scene'],summary['flowMs'],video['duration'],audio['duration'],peak)
