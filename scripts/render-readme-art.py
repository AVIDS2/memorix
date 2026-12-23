"""Regenerate bilingual, self-contained README artwork using Python 3."""
from base64 import b64encode
from pathlib import Path

ASSETS = Path(__file__).resolve().parents[1] / "assets"
LOGO = b64encode((ASSETS / "logo.png").read_bytes()).decode("ascii")
FONT = "Arial, Helvetica, 'Microsoft YaHei', 'PingFang SC', sans-serif"


def hero(zh, dark):
    """The original raster mark forms the x in the hand-lettered wordmark."""
    tag = "让编程助手共享项目记忆" if zh else "Shared memory for coding agents"
    base = "#03041b" if dark else "#050525"
    edge = "#1234a7" if dark else "#194ad0"
    # Two families of filaments, with the folds kept clear of the lettering.
    threads = []
    for side in (0, 1):
        color = "cyan" if side else "blue"
        threads.append(f'<g fill="none" stroke="url(#{color})" transform="'
                       + ('translate(1200 352) rotate(180)' if side else 'translate(0 0)') + '">')
        for i in range(30):
            t = i / 29
            # Curves fan out into the bleed. Only a few lines carry highlights.
            d = (f"M-35 {55+237*t:.1f} C104 {49+298*t:.1f} 116 {378-73*t:.1f} "
                 f"{455+290*t:.1f} {395-18*t:.1f}")
            threads.append(f'<path d="{d}" stroke-width="{1.8 if i%10==2 else 1}" '
                           f'opacity="{.84 if i%10==2 else .22+.25*t:.2f}"/>')
        for x, y, r in [(37, 172, 2.8), (77, 254, 2), (141, 286, 2.4), (195, 325, 1.5)]:
            threads.append(f'<circle cx="{x}" cy="{y}" r="{r*3}" opacity=".20"/>'
                           f'<circle cx="{x}" cy="{y}" r="{r}" fill="#d2fcff"/>')
        threads.append('</g>')

    return f'''<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1200 352" width="1200" height="352" role="img" aria-labelledby="title">
<title id="title">Memorix — {tag}</title>
<defs>
  <clipPath id="bounds"><rect width="1200" height="352" rx="20"/></clipPath>
  <radialGradient id="ink" cx="35%" cy="45%" r="39%"><stop stop-color="#090f39"/><stop offset="1" stop-color="{base}"/></radialGradient>
  <radialGradient id="haze"><stop stop-color="{edge}" stop-opacity=".57"/><stop offset="1" stop-color="{edge}" stop-opacity="0"/></radialGradient>
  <linearGradient id="blue" x2=".92" y2=".6"><stop stop-color="#4255ff"/><stop offset=".4" stop-color="#319fff"/><stop offset="1" stop-color="#4268fd" stop-opacity="0"/></linearGradient>
  <linearGradient id="cyan" x2=".92" y2=".6"><stop stop-color="#06e9fa"/><stop offset=".4" stop-color="#24bcff"/><stop offset="1" stop-color="#1f90ff" stop-opacity="0"/></linearGradient>
  <radialGradient id="fade"><stop offset=".72" stop-color="white"/><stop offset="1" stop-color="white" stop-opacity="0"/></radialGradient>
  <mask id="blend"><ellipse cx="879" cy="155" rx="128" ry="92" fill="url(#fade)"/></mask>
  <path id="m" d="M0 200V151a27 27 0 0 1 54 0v49m0-49a27 27 0 0 1 54 0v49"/>
</defs>
<g clip-path="url(#bounds)">
<rect width="1200" height="352" fill="url(#ink)"/>
<ellipse cx="46" cy="303" rx="405" ry="301" fill="url(#haze)"/>
<ellipse cx="1154" cy="49" rx="405" ry="301" fill="url(#haze)"/>
{chr(10).join(threads)}
</g>
<g transform="translate(-4 0)">
<image x="755" y="35" width="248" height="248" mask="url(#blend)" xlink:href="data:image/png;base64,{LOGO}"/>
<g stroke="#f7faff" stroke-width="17" stroke-linecap="butt" stroke-linejoin="round" fill="none">
  <use xlink:href="#m" x="242"/>
  <path d="M442 181a35 35 0 1 1 6-26h-65"/>
  <use xlink:href="#m" x="476"/>
  <circle cx="647" cy="158.5" r="35"/>
  <path d="M711 200v-46q0-30 32-30h6M773 118v82"/>
</g>
<circle cx="773" cy="96" r="10.5" fill="#4ee9ff"/>
</g>
<text x="600" y="270" text-anchor="middle" font-family="{FONT}" font-size="34" letter-spacing="{3 if zh else .5}" fill="#c8daf9">{tag}</text>
</svg>
'''


def architecture(zh, dark):
    """Two independent paths. Solid lines show requests, dashed lines derived work."""
    paper, ink, note, rule, blue, teal = (
        ("#0d1117", "#e6edf3", "#b1bfd0", "#3a4757", "#77bafa", "#4dd1be")
        if dark else ("#ffffff", "#142236", "#48596a", "#d4dde6", "#165da8", "#007968")
    )

    def tr(en, cn):
        return cn if zh else en

    def label(x, y, text, size, color, weight=400, anchor="middle"):
        return (f'<text x="{x}" y="{y}" text-anchor="{anchor}" font-size="{size}" '
                f'font-weight="{weight}" fill="{color}">{text}</text>')

    headings = [tr("Writing a memory", "写入记忆"), tr("Retrieving context", "召回上下文")]
    # The small illustrations depict data shapes rather than individual services.
    nodes = [
        (tr("Input", "输入"), "MCP · CLI · SDK · Hooks",
         '<path d="M-32-23H32V13H-6L-19 24V13H-32Z M-21-11H19M-21 1H8"/>'),
        (tr("Memory service", "记忆服务"), tr("Project and visibility", "确认项目与可见范围"),
         '<path d="M-13-20H32M-13 0H21M-13 20H30 M-35-21l5 5 9-10 M-35-1l5 5 9-10 M-35 19l5 5 9-10"/>'),
        ("SQLite", tr("Commit record and jobs", "同一事务保存记录和任务"),
         '<ellipse cy="-20" rx="29" ry="8"/><path d="M-29-20V20A29 8 0 0 0 29 20V-20M-29 0A29 8 0 0 0 29 0"/>'),
        (tr("Search indexes", "检索索引"), tr("Rebuildable views", "可从原始记录重建"),
         '<path d="M-32-19H-8M-32 0H-15M-32 19H-2M3-19H30M-4 0H30M9 19H30"/>'
         '<path stroke-dasharray="2 6" d="M-30-11H30M-30 9H30"/>'),
        (tr("Query", "查询"), tr("Project and point in time", "指定项目与查询时间"),
         '<circle cx="-6" cy="-5" r="21"/><path d="M9 10L26 27M-6-18V-5L4 0"/>'),
        (tr("Candidate search", "查找候选记录"), tr("Lexical or hybrid", "词法或混合检索"),
         '<path d="M-34-19H-5M-34 0H-12M-34 19H9M14 7L32 25"/><circle cx="7" cy="-6" r="15"/>'),
        (tr("Validation", "核对原始记录"), tr("Visibility and validity", "检查权限与有效期"),
         '<path d="M-32-24H32L7 4V20L-7 27V4ZM-14-12H14"/>'),
        (tr("Agent context", "返回给助手"), tr("Within a token budget", "按 Token 预算组织上下文"),
         '<path d="M-21-26H21V26H-21ZM-10-14H10M-10-2H10M-10 10H4"/>'),
    ]
    svg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 464" width="1080" height="464" role="img" aria-labelledby="title">',
        f'<title id="title">Memorix · {" / ".join(headings)}</title>',
        f'<rect width="1080" height="464" fill="{paper}"/>',
        f'<g font-family="{FONT}">',
        f'<path d="M22 232H1058" stroke="{rule}" stroke-width="1.5"/>',
    ]
    for row, color in enumerate((blue, teal)):
        y = 232 * row
        svg.append(label(22, y+36, "ab"[row], 32, ink, 700, "start"))
        svg.append(label(65, y+36, headings[row], 25, ink, 600, "start"))
        for col in range(4):
            title, description, symbol = nodes[4*row + col]
            x = 150 + col*260
            svg.append(f'<g transform="translate({x} {y+101})" fill="none" stroke="{color}" '
                       f'stroke-linejoin="round" stroke-linecap="round" stroke-width="3.5">{symbol}</g>')
            svg.append(label(x, y+167, title, 23, ink, 600))
            svg.append(label(x, y+198, description, 19, note))
            if col < 3:
                dash = 'stroke-dasharray="7 6"' if row == 0 and col == 2 else ""
                svg.append(f'<g transform="translate({x+60} {y+101})"><path d="M0 0H130" '
                           f'stroke="{note}" stroke-width="2" {dash}/><path d="M128-6L140 0L128 6Z" fill="{note}"/></g>')
                if dash:
                    svg.append(label(x+130, y+86, tr("Async", "异步更新"), 18, note))
    return "\n".join(svg + ["</g>", "</svg>", ""])


def export(name, render):
    for zh in (False, True):
        for dark in (False, True):
            suffix = ("-zh" if zh else "") + ("-dark" if dark else "")
            (ASSETS / f"readme-{name}{suffix}.svg").write_bytes(render(zh, dark).encode("utf-8"))


if __name__ == "__main__":
    export("hero", hero)
    export("architecture", architecture)
