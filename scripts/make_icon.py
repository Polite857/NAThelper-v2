from PIL import Image, ImageDraw, ImageFilter
import numpy as np
from pathlib import Path

S = 1024
out = Path(__file__).resolve().parent.parent
build = out / 'build'
build.mkdir(exist_ok=True)

# Background: deep navy to teal diagonal gradient with a soft cyan glow.
y, x = np.mgrid[0:S, 0:S].astype(np.float32)
t = np.clip((x + y) / (2 * (S - 1)), 0, 1)
c0 = np.array([8, 28, 49], dtype=np.float32)
c1 = np.array([11, 110, 112], dtype=np.float32)
arr = c0[None, None, :] * (1 - t[..., None]) + c1[None, None, :] * t[..., None]
glow = np.clip(1 - np.sqrt((x - 850) ** 2 + (y - 95) ** 2) / 560, 0, 1) ** 2
arr = arr + glow[..., None] * np.array([15, 110, 92], dtype=np.float32)
arr = np.clip(arr, 0, 255).astype(np.uint8)
icon = Image.fromarray(arr, 'RGB').convert('RGBA')

mask = Image.new('L', (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle((0, 0, S - 1, S - 1), radius=228, fill=255)
icon.putalpha(mask)
draw = ImageDraw.Draw(icon)

# Brand glyph: a device outline, three status LEDs, and a lower signal arc/bridge node.
w = 58
draw.rounded_rectangle((198, 268, 826, 620), radius=104, outline=(238, 254, 255, 255), width=w)
for cx in (330, 432, 534):
    draw.ellipse((cx - 25, 382 - 25, cx + 25, 382 + 25), fill=(110, 239, 227, 255))
draw.arc((250, 330, 774, 820), start=25, end=155, fill=(98, 233, 221, 255), width=56)
draw.ellipse((458, 680, 566, 788), fill=(244, 255, 255, 255))
draw.ellipse((490, 712, 534, 756), fill=(12, 102, 105, 255))

icon = icon.resize((256, 256), Image.Resampling.LANCZOS)
png = build / 'icon.png'
ico = build / 'icon.ico'
icon.save(png)
icon.save(ico, format='ICO', sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)])
print(f'wrote {png} ({png.stat().st_size} bytes), {ico} ({ico.stat().st_size} bytes)')
