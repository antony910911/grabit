"""GrabIt 的 App 圖示，延續 Beamup／Mothership 的像素風：石墨色星空裡，一支夾娃娃機的爪子
從上方垂下，夾起一份文件，準備放進下方的資料夾。

用法：python3 scripts/make_icons.py   （需要 Pillow）
輸出 web/public/ 的 icon-192.png、icon-512.png、icon-maskable-512.png、apple-touch-icon.png、icon.svg。
"""
import math
import random
from PIL import Image, ImageChops, ImageDraw, ImageFilter

S = 1024
OUT = 'web/public'

# C 吊索, K 吊索暗面, T 暗面, S 銀色機身, W 高光, Y 燈, A 爪臂, B 爪臂暗面
# P 紙, F 摺角, L 文字線（藍）, R 文字線（紅）
CLAW = [
    '.........CK.........',
    '.........CK.........',
    '.........CK.........',
    '.......TTTTTT.......',
    '.....SWSSSSSSSS.....',
    '....SSYSSSSSSYSS....',
    '....TTTTTTTTTTTT....',
    '...AB..........BA...',
    '..AB...PPPPF....BA..',
    '..A....PPPPFF....A..',
    '..A....PPPPPP....A..',
    '..AB...PPPPPP...BA..',
    '...AB..PPPPPP..BA...',
    '....AABPPPPPPBAA....',
    '.......PPPPPP.......',
]
# 文件上的文字線（格座標，可以是小數）：(起始欄, 列, 結束欄, 高度, 顏色)
LINES = [(7.8, 10.25, 11.6, 0.45, 'L'), (7.8, 11.35, 10.8, 0.45, 'L'), (7.8, 12.75, 10.2, 0.45, 'R')]
# 資料夾：O 正面, D 背板與標籤, H 正面上緣高光
FOLDER = [
    '....DDDDD...........',
    '....DDDDDDDDDDDD....',
    '...HHHHHHHHHHHHHH...',
    '...OOOOOOOOOOOOOO...',
    '...OOOOOOOOOOOOOO...',
    '...OOOOOOOOOOOOOO...',
]
GAP = 2  # 爪子和資料夾之間的距離（格）
COL = {
    'C': (196, 202, 218), 'K': (120, 126, 148), 'T': (140, 146, 168), 'S': (214, 218, 230),
    'W': (255, 255, 255), 'Y': (255, 214, 10), 'A': (226, 230, 240), 'B': (150, 156, 178),
    'P': (250, 250, 252), 'F': (190, 198, 214), 'L': (96, 165, 250), 'R': (248, 113, 113),
    'O': (251, 191, 36), 'D': (196, 138, 18), 'H': (253, 224, 120),
}
BG = ((84, 90, 106), (42, 46, 58), (14, 15, 21))
STAR = (255, 236, 160)


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * max(0, min(1, t))) for i in range(3))


def layout(scale):
    rows = CLAW + ['.' * 20] * GAP + FOLDER
    u = S * 0.78 * scale / len(rows)
    w, h = len(rows[0]) * u, len(rows) * u
    ox, oy = (S - w) / 2, (S - h) / 2 + u * 0.6
    return rows, u, ox, oy


def stars(ox, oy, w, h, u):
    grid = S / 32
    rnd = random.Random(11)
    dots = []
    for _ in range(34):
        x, y = rnd.randrange(0, 32) * grid, rnd.randrange(0, 32) * grid
        if ox + u < x < ox + w - u and oy - u * 4 < y < oy + h:
            continue
        a = rnd.choice([110, 160, 220])
        dots.append((x, y, grid / 2, (a, a, min(255, a + 20))))
    sparkles = []
    for cx, cy in [(4, 6), (27, 5), (28, 26), (3, 25)]:
        x, y, hh = cx * grid, cy * grid, grid / 2
        for dx, dy in [(0, 0), (-1, 0), (1, 0), (0, -1), (0, 1)]:
            sparkles.append((x + dx * hh, y + dy * hh, hh, STAR))
    return dots + sparkles


def background():
    img = Image.new('RGB', (S, S))
    px = img.load()
    cx, cy = S * 0.5, S * 0.3
    for y in range(S):
        for x in range(S):
            t = min(1, math.hypot(x - cx, y - cy) / (S * 0.85))
            px[x, y] = lerp(BG[0], BG[1], t / 0.5) if t < 0.5 else lerp(BG[1], BG[2], (t - 0.5) / 0.5)
    return img


def cells(draw, rows, ox, oy, u, fill=None, only=None):
    for r, row in enumerate(rows):
        for c, ch in enumerate(row):
            if ch != '.' and (only is None or ch in only):
                x, y = ox + c * u, oy + r * u
                draw.rectangle([round(x), round(y), round(x + u) - 1, round(y + u) - 1], fill=fill or COL[ch])


def render(scale=1.0):
    rows, u, ox, oy = layout(scale)
    img = background()
    d = ImageDraw.Draw(img)
    for x, y, s, c in stars(ox, oy, len(rows[0]) * u, len(rows) * u, u):
        d.rectangle([x, y, x + s - 1, y + s - 1], fill=c)

    # 吊索一路延伸到畫面頂端
    cable = ['.........CK.........'] * (math.ceil(oy / u) + 1)
    cable_oy = oy - len(cable) * u

    glow = Image.new('RGB', (S, S), (0, 0, 0))
    cells(ImageDraw.Draw(glow), rows, ox, oy, u, fill=(110, 110, 140))
    img = ImageChops.screen(img, glow.filter(ImageFilter.GaussianBlur(60 * scale)))
    lights = Image.new('RGB', (S, S), (0, 0, 0))
    cells(ImageDraw.Draw(lights), rows, ox, oy, u, fill=(255, 170, 40), only='YO')
    img = ImageChops.screen(img, lights.filter(ImageFilter.GaussianBlur(34 * scale)))

    shadow = Image.new('L', (S, S), 0)
    sd = ImageDraw.Draw(shadow)
    cells(sd, rows, ox + u * 0.35, oy + u * 0.45, u, fill=150)
    cells(sd, cable, ox + u * 0.35, cable_oy + u * 0.45, u, fill=150)
    img = Image.composite(Image.new('RGB', (S, S), (8, 8, 14)), img, shadow)
    d = ImageDraw.Draw(img)
    cells(d, cable, ox, cable_oy, u)
    cells(d, rows, ox, oy, u)
    for c0, r, c1, h, ch in LINES:
        d.rectangle([round(ox + c0 * u), round(oy + r * u), round(ox + c1 * u), round(oy + (r + h) * u)], fill=COL[ch])
    return img


def svg():
    """給瀏覽器分頁用的向量版：同一組像素格，背景用放射漸層。"""
    rows, u, ox, oy = layout(1.0)
    k = 512 / S
    rects = []

    def rect(x, y, w, h, c):
        rects.append(f'<rect x="{x * k:.1f}" y="{y * k:.1f}" width="{w * k:.1f}" height="{h * k:.1f}" fill="#{c[0]:02x}{c[1]:02x}{c[2]:02x}"/>')

    for x, y, s, c in stars(ox, oy, len(rows[0]) * u, len(rows) * u, u):
        rect(x, y, s, s, c)
    rects.append('<g filter="url(#glow)" opacity="0.55">')
    for r, row in enumerate(rows):
        for c, ch in enumerate(row):
            if ch in 'O':
                rect(ox + c * u, oy + r * u, u + 0.6, u + 0.6, (255, 170, 40))
    rects.append('</g>')
    cable_h = oy
    rect(ox + 9 * u, 0, u, cable_h, COL['C'])
    rect(ox + 10 * u, 0, u, cable_h, COL['K'])
    for r, row in enumerate(rows):
        for c, ch in enumerate(row):
            if ch != '.':
                rect(ox + c * u, oy + r * u, u + 0.6, u + 0.6, COL[ch])
    for c0, r, c1, h, ch in LINES:
        rect(ox + c0 * u, oy + r * u, (c1 - c0) * u, h * u, COL[ch])
    hexc = lambda c: '#%02x%02x%02x' % c
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" shape-rendering="crispEdges">
<defs><radialGradient id="bg" cx="0.5" cy="0.3" r="0.85"><stop offset="0" stop-color="{hexc(BG[0])}"/><stop offset="0.5" stop-color="{hexc(BG[1])}"/><stop offset="1" stop-color="{hexc(BG[2])}"/></radialGradient>
<clipPath id="round"><rect width="512" height="512" rx="112"/></clipPath>
<filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="14"/></filter></defs>
<rect width="512" height="512" rx="112" fill="url(#bg)"/>
<g clip-path="url(#round)">
{chr(10).join(rects)}
</g>
</svg>
'''


if __name__ == '__main__':
    full = render(1.0)
    for size, name in [(180, 'apple-touch-icon.png'), (192, 'icon-192.png'), (512, 'icon-512.png')]:
        full.resize((size, size), Image.LANCZOS).save(f'{OUT}/{name}', optimize=True)
    render(0.8).resize((512, 512), Image.LANCZOS).save(f'{OUT}/icon-maskable-512.png', optimize=True)
    with open(f'{OUT}/icon.svg', 'w') as f:
        f.write(svg())
    print('ok')
