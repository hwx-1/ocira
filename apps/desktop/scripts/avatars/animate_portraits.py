"""Create portrait loops using user-supplied stills. Pillow, NumPy, SciPy."""
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy.ndimage import map_coordinates

SRC, OUT, GIF = map(Path, sys.argv[1:4])
OUT.mkdir(parents=True, exist_ok=True)
SIDE, COUNT = 160, 24
SPEC = (
    ("judy-square.jpg", "rabbit", "JUDY HOPPS", (22, 0, 738, 716), (0.50, 0.49), -.06),
    ("nick-square.jpg", "fox", "NICK WILDE", (0, 0, 740, 740), (0.55, 0.47), .17),
    ("flash.jpg", "sloth", "FLASH", (35, 0, 795, 760), (0.51, 0.40), .42),
    ("bogo.jpg", "bogo", "CHIEF BOGO", (90, 0, 730, 640), (.51,.38), .75),
    ("clawhauser.jpg", "clawhauser", "CLAWHAUSER", (88, 47, 738, 697), (.50,.42), .36),
    ("gazelle.jpg", "gazelle", "GAZELLE", (250, 23, 610, 383), (.66,.58), .04),
    ("bellwether.jpg", "bellwether", "BELLWETHER", (325, 245, 750, 670), (.51,.44), .22),
    ("lionheart.jpg", "lionheart", "LIONHEART", (80, 0, 740, 660), (.55,.38), .61),
    ("parents.jpg", "bonnie", "BONNIE HOPPS", (0, 75, 429, 504), (.40,.64), .11),
    ("parents.jpg", "stu", "STU HOPPS", (387, 90, 800, 503), (.54,.62), .52),
)
all_frames = []
for filename, slug, title, crop, pivot, phase in SPEC:
    im = Image.open(SRC / filename).convert("RGB").crop(crop)
    im = im.resize((SIDE * 2, SIDE * 2), Image.Resampling.LANCZOS)
    pixels = np.asarray(im).astype(np.float32)
    side = len(pixels)
    y, x = np.mgrid[:side, :side].astype(np.float32)
    cx, cy = pivot[0]*side, pivot[1]*side
    mesh = np.exp(-((x-cx)/(.43*side))**2-((y-cy)/(.42*side))**2)
    frames = []
    strip = Image.new("RGB", (SIDE*COUNT,SIDE))
    for i in range(COUNT):
        a=2*math.pi*(i/COUNT + phase)
        wobble=math.sin(a)
        # Gentle depth/parallax and head tilt; preserve facial features and fur from the original still.
        rx=(x-side/2)*.966+side/2 - wobble*side*(.008+.023*mesh)
        ry=(y-side/2)*.966+side/2 + (x-cx)*(.022*wobble)*mesh - math.sin(a+.5)*side*(.007+.014*mesh)
        frame=np.stack([map_coordinates(channel,[ry,rx],order=1,mode="nearest") for channel in pixels.transpose(2,0,1)],axis=-1)
        f=Image.fromarray(np.uint8(np.clip(frame,0,255))).resize((SIDE,SIDE),Image.Resampling.LANCZOS)
        strip.paste(f,(SIDE*i,0))
        frames.append(f)
    strip.save(OUT / (slug+".webp"), quality=86, method=6)
    all_frames.append(frames)
preview=[]
font=ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",12)
for i in range(COUNT):
    bg=Image.new("RGB",(920,420),"#171c28")
    d=ImageDraw.Draw(bg)
    for k, (_,_,title,_,_,_) in enumerate(SPEC):
        left=(k%5)*180+20
        top=(k//5)*205+16
        f=all_frames[k][i]
        mask=Image.new("L",(SIDE,SIDE))
        ImageDraw.Draw(mask).rounded_rectangle((0,0,SIDE-1,SIDE-1),radius=26,fill=255)
        bg.paste(f,(left,top),mask)
        d.text((left+SIDE/2,top+175),title,anchor="mt",font=font,fill="#eef2fc")
    preview.append(bg)
preview[0].save(GIF,save_all=True,append_images=preview[1:],duration=118,loop=0,optimize=True)
