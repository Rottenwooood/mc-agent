"""Size the dedicated Xephyr game window even when the launcher ignores resolution arguments."""
import ctypes as c
import os
import re
import subprocess
import time

if os.environ['DISPLAY'] != os.environ.get('MCAGENT_DISPLAY', ':97'):
    raise SystemExit('Expected the rehearsal display')
lib = c.CDLL('libX11.so.6')
lib.XOpenDisplay.restype = c.c_void_p
display = c.c_void_p(lib.XOpenDisplay(None))
if not display:
    raise SystemExit('No rehearsal display')
for _ in range(40):
    tree = subprocess.check_output(['xwininfo', '-root', '-tree'], text=True)
    match = re.search(r'(0x[0-9a-f]+) "Minecraft[^\n]+? (\d+x\d+[-+]\d+[-+]\d+)', tree)
    if match:
        if match[2] == '1920x1080+0+0':
            break
        lib.XMoveResizeWindow(display, c.c_ulong(int(match[1], 16)), 0, 0, 1920, 1080)
        lib.XSync(display, 0)
    time.sleep(.2)
else:
    raise SystemExit('Minecraft window did not reach 1920x1080')
lib.XCloseDisplay(display)
