"""Rebuild both README figures with python scripts/plot-visual-replay.py <CJK font>."""
import json
import sys
from pathlib import Path

import matplotlib as mpl
mpl.use("Agg")
from matplotlib import pyplot as plt
from matplotlib.font_manager import FontProperties

ROOT = Path(__file__).resolve().parents[1]
data = json.loads((ROOT/"docs/benchmarks/visual-replay.json").read_bytes())
mpl.rcParams.update({"svg.fonttype":"path", "svg.hashsalt":"memorix-replay", "font.family":"DejaVu Sans"})

def render(dark, zh):
    bg, ink, muted, grid, old, new = (
        ("#0d1117","#eff4fb","#b9c9da","#303c4c","#a7b5c8","#54cdbe") if dark else
        ("#ffffff","#182230","#435169","#e3e8ef","#8394ac","#00796d"))
    font = FontProperties(fname=sys.argv[1]) if zh else FontProperties()
    def label(en,cn):
        return cn if zh else en
    fig = plt.figure(figsize=(10.5,2.9),facecolor=bg)
    def panel(x, width, names, values, colors, title, letter):
        ax=fig.add_axes([x,.18,width,.59],facecolor=bg)
        ax.set(xlim=(0,100),ylim=(len(names)-.5,-.5))
        ax.set_xticks([0,25,50,75,100],["0","25","50","75","100%"])
        ax.set_yticks(range(len(names)),names,fontproperties=font)
        ax.tick_params(axis="x",length=0,labelsize=9,pad=8,colors=muted)
        ax.tick_params(axis="y",length=0,labelsize=10,pad=9,colors=ink)
        ax.spines[:].set_visible(False)
        ax.set_axisbelow(True)
        ax.grid(axis="x",color=grid,lw=.7)
        ax.barh(range(len(names)),[100*k/n for k,n in values],height=.48,color=colors)
        for y,(k,n) in enumerate(values):
            ax.text(104,y,f"{k}/{n}",va="center",fontsize=10,color=ink)
        fig.text(x-.119,.88,letter,fontsize=15,color=ink,weight="bold")
        fig.text(x-.092,.88,title,fontproperties=font,fontsize=12,color=ink)
    n=data["ordinal"]["queries"]
    panel(.145,.242,[label("Previous","旧版"),label("Ordinal","新版")],
          [(data[k]["gammaMatched"],n) for k in ("legacy","ordinal")],[old,new],
          label("Tone curve on thumbnails","缩略图亮度曲线变化"),"a")
    s=data["ordinal"]["stress"]
    panel(.64,.275,[label("Tone curve","亮度曲线"),label("Shadow","局部阴影"),
          label("Combined","多种干扰叠加")],[(s[k]["matched"],n) for k in ("preGamma","shadow","combined")],
          new,label("Changes before downsampling","先改变画面，再缩小"),"b")
    name="visual-replay"+("-zh" if zh else "")+("-dark" if dark else "")
    fig.savefig(ROOT/"assets"/(name+".svg"),metadata={"Date":None})
    svg=ROOT/"assets"/(name+".svg")
    svg.write_text("\n".join(line.rstrip() for line in svg.read_text(encoding="utf8").splitlines())+"\n", encoding="utf8")
    if len(sys.argv)>2:
        fig.savefig(Path(sys.argv[2])/(name+".png"),dpi=100)
    plt.close(fig)

for dark in (False,True):
    for zh in (False,True):
        render(dark,zh)
