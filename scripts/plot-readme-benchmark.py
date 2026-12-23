"""Render the two README charts from a saved benchmark:suite --json run.

Requires matplotlib. Use --cjk-font with a Chinese font file for the Chinese edition.
"""
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
from matplotlib import pyplot as plt
from matplotlib.font_manager import FontProperties

root = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser()
parser.add_argument("report", type=Path)
parser.add_argument("--cjk-font")
args = parser.parse_args()
data = json.loads(args.report.read_text(encoding="utf-8-sig"))
hook, context = data["hookIpc"], data["autopilotCompression"]
panels = [
    (("Hook latency", "钩子耗时"), ("Median · milliseconds", "中位数 · 毫秒"),
     ("Cold start", "冷启动"), ("Resident service", "常驻服务"),
     hook["cliHookColdStart"]["p50Ms"], hook["cliHookWithIpc"]["p50Ms"]),
    (("Context size", "上下文长度"), ("Estimated tokens", "估算 Token 数"),
     ("Full history", "全部历史"), ("Selected brief", "选取的摘要"),
     context["rawDumpApproxTokens"], context["worksetApproxTokens"]),
]

for lang, suffix in enumerate(["", "-zh"] if args.cjk_font else [""]):
    font = FontProperties(fname=args.cjk_font) if lang else FontProperties(family="DejaVu Sans")
    fig, axes = plt.subplots(1, 2, figsize=(11.4, 3.66), facecolor="#10182c")
    fig.subplots_adjust(left=.047, right=.955, top=.73, bottom=.09, wspace=.22)
    for ax, (title, unit, before, after, a, b) in zip(axes, panels):
        ax.set_xlim(0, max(a, b))
        ax.set_ylim(-.12, 2.1)
        ax.set_axis_off()
        ax.text(0, 2.14, title[lang], color="white", fontproperties=font, weight="bold", size=18)
        ax.text(0, 1.8, unit[lang], color="#a9bbdb", fontproperties=font, size=12)
        for y, label, value, color in [(1, before, a, "#94a6c6"), (.12, after, b, "#47e3dc")]:
            ax.barh(y, max(a, b), height=.18, color="#243451")
            ax.barh(y, value, height=.18, color=color)
            ax.text(0, y+.24, label[lang], color="#eff5ff", fontproperties=font, size=13)
            number = f"{value:,.2f}" if isinstance(value, float) else f"{value:,}"
            ax.text(max(a, b), y+.24, number, color=color, ha="right", weight="bold", size=15)
    fig.savefig(root / "assets" / f"benchmark-local{suffix}.png", dpi=155)
    plt.close(fig)
