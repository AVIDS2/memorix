"""Plot the four README panels from benchmark:suite JSON, without fitting distributions.

python scripts/plot-readme-benchmark.py docs/benchmarks/2.4.0.json --cjk-font /path/to/font
Use --proof-dir to also export 183 mm vector PDFs and 300 dpi PNG proofs.
"""
import argparse
import json
from pathlib import Path

import matplotlib as mpl
mpl.use("Agg")
from matplotlib import pyplot as plt
from matplotlib.font_manager import FontProperties
from matplotlib.patches import Rectangle
from matplotlib.ticker import StrMethodFormatter


ROOT = Path(__file__).resolve().parents[1]
# Keep PDF labels as embedded, selectable TrueType. For GitHub, package each
# glyph in the SVG so viewers do not need a specific Latin or CJK font.
mpl.rcParams.update({
    "svg.fonttype": "path", "svg.hashsalt": "memorix", "pdf.fonttype": 42,
    "font.family": "sans-serif", "font.sans-serif": ["Arial", "Liberation Sans", "DejaVu Sans"],
    "font.size": 7, "axes.linewidth": .55, "axes.spines.top": False,
    "axes.spines.right": False, "xtick.major.size": 2.5, "ytick.major.size": 2.5,
    "xtick.major.width": .5, "ytick.major.width": .5, "axes.unicode_minus": False,
})
THEMES = {
    # background, foreground, secondary, grid, reference, treatment, selection
    "light": ("#ffffff", "#182230", "#42526a", "#dde3ec", "#9eaec4", "#1665ac", "#008577"),
    "dark": ("#0d1117", "#f1f5fc", "#b9c9da", "#2c3845", "#8297b2", "#73b5ff", "#58dbc2"),
}


def render(data, theme, font, proof_dir):
    zh = font is not None
    bg, ink, secondary, grid, gray, blue, teal = THEMES[theme]
    fig, axes = plt.subplots(2, 2, figsize=(183/25.4, 111/25.4), facecolor=bg)
    fig.subplots_adjust(left=.106, right=.971, top=.842, bottom=.12, hspace=.89, wspace=.42)
    cjk = FontProperties(fname=font) if zh else None

    def tr(en, cn):
        return cn if zh else en

    def title(ax, letter, heading, note):
        ax.text(-.225, 1.38, letter, transform=ax.transAxes, weight="bold", size=8,
                va="baseline", color=ink)
        ax.text(-.135, 1.38, heading, transform=ax.transAxes, fontproperties=cjk,
                weight="bold", size=7, color=ink)
        ax.text(-.135, 1.18, note, transform=ax.transAxes, fontproperties=cjk,
                size=6.4, color=secondary)
        ax.set_facecolor(bg)
        ax.set_axisbelow(True)
        ax.tick_params(labelsize=6.5, colors=ink, pad=2)
        ax.spines[:].set_color(ink)

    def categories(ax, labels, vertical=False):
        if vertical:
            ax.set_xticks(range(len(labels)), labels, fontproperties=cjk, size=7)
            ax.tick_params(axis="x", length=0, pad=4)
        else:
            ax.set_yticks(range(len(labels)), labels, fontproperties=cjk, size=6.5)
            ax.tick_params(axis="y", length=0, pad=4)

    def unit(ax, text, vertical=False):
        label = ax.set_ylabel if vertical else ax.set_xlabel
        label(text, color=ink, fontproperties=cjk, size=7, labelpad=3)

    # a. Observed ranges from independent CLI launches. The columns show
    # medians, not means. The report does not contain individual trials.
    ax = axes[0, 0]
    hook = data["hookIpc"]
    title(ax, "a", tr("CLI hook latency", "CLI Hook 耗时"),
          tr("Median and observed range", "中位数与实测范围"))
    rows = [hook["cliHookColdStart"], hook["cliHookWithIpc"]]
    top = max(row["maxMs"] for row in rows)
    ax.set(xlim=(-.65, 1.65), ylim=(0, top*1.26))
    ax.yaxis.set_major_locator(mpl.ticker.MaxNLocator(nbins=5, steps=[1, 2, 5, 10]))
    ax.grid(axis="y", color=grid, lw=.35)
    for i, row in enumerate(rows):
        value = row["p50Ms"]
        ax.bar(i, value, width=.55, color=[gray, blue][i])
        ax.errorbar(i, value, yerr=[[value-row["minMs"]], [row["maxMs"]-value]],
                    fmt="none", ecolor=ink, elinewidth=.75, capsize=3, capthick=.75)
        ax.annotate(f"{value:.2f}", (i, row["maxMs"]), xytext=(0, 4),
                    textcoords="offset points", ha="center", size=7, color=ink)
    categories(ax, [tr("Cold start", "冷启动"), tr("Resident service", "常驻服务")], True)
    unit(ax, tr("Time (ms)", "耗时 (ms)"), True)

    # b. Matched percentile ranks, not paired observations or a time series.
    ax = axes[0, 1]
    search = data["retrieval"]
    count = search["records"]
    title(ax, "b", tr("Search latency", "检索耗时"),
          tr(f"{count:,} indexed records", f"{count:,} 条索引记录"))
    lo, hi = search["specificLookup"], search["broadQuery"]
    ax.set(xlim=(0, max(lo["p99Ms"], hi["p99Ms"])*1.19), ylim=(-.46, 2.65))
    ax.xaxis.set_major_locator(mpl.ticker.MaxNLocator(nbins=5, steps=[1, 2, 4, 5, 10]))
    ax.grid(axis="x", lw=.35, color=grid)
    categories(ax, ["P99", "P95", "P50"])
    unit(ax, tr("Time (ms)", "耗时 (ms)"))
    for y, field in enumerate(["p99Ms", "p95Ms", "p50Ms"]):
        ax.hlines(y, lo[field], hi[field], lw=.85, color=gray)
        for sample, color, marker in [(lo, blue, "o"), (hi, teal, "D")]:
            val = sample[field]
            ax.plot(val, y, marker, color=color, ms=4, mew=.45, mec=bg)
            ax.annotate(f"{val:.2f}", (val, y), xytext=(0, 4.5), textcoords="offset points",
                        ha="center", color=ink, size=6.5)
    for x, name, marker, color in [
        (.42, tr("Specific", "精确查询"), "o", blue),
        (.748, tr("Broad", "宽泛查询"), "D", teal)
    ]:
        ax.plot(x, 1.205, marker, ms=3.6, color=color, transform=ax.transAxes, clip_on=False)
        ax.text(x+.043, 1.205, name, transform=ax.transAxes, va="center",
                fontproperties=cjk, color=ink, size=6.4)

    # c. Keep a linear scale with a true zero, including the shorter bar.
    ax = axes[1, 0]
    brief = data["autopilotCompression"]
    n = brief["totalObservations"]
    title(ax, "c", tr("Context length", "上下文长度"),
          tr(f"One query over {n} observations", f"在 {n} 条记录上执行一次查询"))
    total, selected = brief["rawDumpApproxTokens"], brief["worksetApproxTokens"]
    ax.set(ylim=(-.63, 1.63), xlim=(0, max(total, selected)*1.22))
    ax.xaxis.set_major_locator(mpl.ticker.MaxNLocator(nbins=4, steps=[1, 2, 2.5, 5, 10]))
    ax.xaxis.set_major_formatter(StrMethodFormatter("{x:,.0f}"))
    ax.grid(axis="x", color=grid, lw=.35)
    categories(ax, [tr("Brief", "查询摘要"), tr("History", "完整记录")])
    unit(ax, tr("Estimated tokens", "估算 Token 数"))
    for i, val in enumerate([selected, total]):
        ax.barh(i, val, height=.48, color=[blue, gray][i])
        ax.annotate(f"{val:,}", (val, i), xytext=(4, 0), textcoords="offset points",
                    va="center", color=ink, size=7)

    # d. The historical success predicate requires a past hit and no current
    # hit. Only infer both margins for perfect runs. A nonzero stale *hit*
    # count cannot be treated as a count of distinct queries.
    ax = axes[1, 1]
    temporal = data["biTemporal"]
    pairs = temporal["evolvedDecisionPairs"]
    title(ax, "d", tr("Time-aware retrieval", "按时间检索决策"),
          tr(f"Queries returning each fact type (n = {pairs} per row)",
             f"命中各类决策的查询次数（每行 {pairs} 次）"))
    historical = temporal["timeTravelAccuracyPct"] == 100
    values = [[round(pairs*temporal["currentFactRecallPct"]/100),
               0 if temporal["memorixStaleLeakagePct"] == 0 else None],
              [0 if historical else None, pairs if historical else None]]
    ax.set(xlim=(-.5, 1.5), ylim=(1.5, -.5))
    ax.spines[:].set_visible(False)
    categories(ax, [tr("Current", "当前查询"), tr("As of date", "历史查询")])
    categories(ax, [tr("Current fact", "当前决策"), tr("Past fact", "历史决策")], True)
    unit(ax, tr("Fact returned", "命中的决策"))
    for y, row in enumerate(values):
        for x, hits in enumerate(row):
            f = hits/pairs if hits is not None else 0
            fill = mpl.colors.LinearSegmentedColormap.from_list("hits", [grid, blue])(float(f))
            ax.add_patch(Rectangle((x-.5, y-.5), 1, 1, facecolor=fill, edgecolor=bg, lw=1))
            ax.text(x, y, str(hits) if hits is not None else "–", va="center", ha="center",
                    color=bg if f > .6 else ink, weight="bold", size=7)

    stem = "readme-benchmarks" + ("-zh" if zh else "") + ("-dark" if theme == "dark" else "")
    output = ROOT / "assets" / f"{stem}.svg"
    fig.savefig(output, metadata={"Date": None, "Title": f"Memorix {data['version']}"})
    # Remove trailing spaces introduced by Matplotlib's SVG path wrapping.
    lines = output.read_text(encoding="utf8").splitlines()
    output.write_text("\n".join(line.rstrip() for line in lines) + "\n", encoding="utf8", newline="\n")
    if proof_dir:
        proof_dir.mkdir(exist_ok=True, parents=True)
        fig.savefig(proof_dir/f"{stem}.pdf", metadata={"CreationDate": None})
        fig.savefig(proof_dir/f"{stem}.png", dpi=300)
    plt.close(fig)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("--cjk-font", type=Path)
    parser.add_argument("--proof-dir", type=Path)
    args = parser.parse_args()
    report = json.loads(args.report.read_text(encoding="utf-8-sig"))
    for mode in THEMES:
        render(report, mode, None, args.proof_dir)
        if args.cjk_font:
            render(report, mode, args.cjk_font, args.proof_dir)
