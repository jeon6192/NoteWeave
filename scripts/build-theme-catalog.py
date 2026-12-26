#!/usr/bin/env python3
"""고정 commit의 원본 테마에서 src/theme-catalog.ts를 만들어.

코드 색은 VS Code처럼 실제 SQL·Markdown scope로 원본 규칙을 찾고 값을 바꾸지 않아.
앱 화면 색(semantic)만 글자가 읽히도록 대비를 맞추고 modifications에 남겨.
확장이나 원본 코드는 실행하지 않아. PyYAML이 필요해.
"""
import hashlib, json, re, urllib.request
from pathlib import Path
import yaml

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".cache/theme-sources"
OUTPUT = ROOT / "src/theme-catalog.ts"
RAW = "https://raw.githubusercontent.com/"
VSCODE = RAW + "microsoft/vscode/00ab0906bad641d5be1d009da16baa5cec66a161/extensions/"
COLLECTION = RAW + "shikijs/textmate-grammars-themes/8f1828ebccc57930cf0adde9b35ae929584fe191/packages/tm-themes/themes/"
TOKYO = RAW + "tokyo-night/tokyo-night-vscode-theme/7c0f11eaef322f293621ca7befe462214b7ea468/themes/"
ROSE = RAW + "rose-pine/vscode/d8f5ebe8e096fa833e997c07eb7685ee1677a4ba/themes/"

# id, 이름, 밝기, [(원본 URL, sha256)], SPDX, 고지, semantic 선택값(원본에서 고른 panel/accent/selection)
THEMES = [
    ("one-dark", "One Dark", "dark", [(RAW + "codemirror/theme-one-dark/93b5df3b510615d8add14b1cbe25158468cdd402/src/one-dark.ts", "4ca15dcb3b897b8f3560ea28679f020a7b9b993c15e76aff734de5b1397194f4")], "MIT", ["onedark"], {"panel": "#21252b", "accent": "#61afef", "selection": "#3e4451"}),
    ("dracula", "Dracula", "dark", [(RAW + "dracula/visual-studio-code/a08a206f2c8420ba3c05f0e8d01d43b2f933fdf8/src/dracula.yml", "c0b212b19bdaab789d56322783dd0ac32b43ee9a30ed5bd4d1e4b8a45dbe2c63")], "MIT", ["dracula"], {"accent": "#ff79c6"}),
    ("monokai", "Monokai classic", "dark", [(VSCODE + "theme-monokai/themes/monokai-color-theme.json", "5681bcdc2e8f2994a41233bfdd1b02c2cfd90da5c6a4f5ebd4c8f42ef90d1b5f")], "MIT AND BSD-4-Clause", ["monokai"], {"accent": "#a6e22e"}),
    ("dark-plus", "VS Code Dark+", "dark", [(VSCODE + "theme-defaults/themes/dark_vs.json", "9fc2c16761400632eac6166ff7bb0435c5190a94bffa51ec1ef19b2ce78576b2"), (VSCODE + "theme-defaults/themes/dark_plus.json", "409f33088a5cfd6589384900ef80627787c568d367c25b12f31bc7940936e573")], "MIT", ["vscode"], {"panel": "#252526", "accent": "#569cd6", "selection": "#37373d"}),
    ("github-dark", "GitHub Dark", "dark", [(COLLECTION + "github-dark-default.json", "82ed36bb46a16e69056d2b8f67d217bb6e1ae465cc03479548040ef78bde8632")], "MIT", ["github", "tm-themes"], {"accent": "#2f81f7", "selection": "#6e768166"}),
    ("tokyo-night", "Tokyo Night", "dark", [(TOKYO + "tokyo-night-color-theme.json", "e08d77c898ead9ed129dc18ff4f841e2353477e69ccd6fa7d0610561c31da4d8")], "MIT", ["tokyonight"], {"accent": "#7aa2f7"}),
    ("tokyo-storm", "Tokyo Storm", "dark", [(TOKYO + "tokyo-night-storm-color-theme.json", "d190b57f2fa662233adc5c8f6e7aeac15330452a0569a2086b979b92b7ce6cea")], "MIT", ["tokyonight"], {"accent": "#7aa2f7"}),
    ("catppuccin-mocha", "Catppuccin Mocha", "dark", [(COLLECTION + "catppuccin-mocha.json", "43298c436f7527ef2deee6c5af9fbea61f5eaf547f5b36295c00654e87a9bd88")], "MIT", ["catppuccin", "tm-themes"], {"accent": "#cba6f7", "selection": "#45475a"}),
    ("rose-pine", "Rosé Pine", "dark", [(ROSE + "rose-pine-color-theme.json", "2c9270ee0a307739257d6331b6314f4b862c5f5bac32b798211ba9ffc50d6b02")], "MIT", ["rosepine"], {"accent": "#eb6f92"}),
    ("nord", "Nord", "dark", [(RAW + "nordtheme/visual-studio-code/8ead09822c02d0d49d0f764104505e5a34d3689f/themes/nord-color-theme.json", "cd15e5a0c2edb2e373196ed2ab0f0d90c0eccc61f82c37131a4efc3be2ca8061")], "MIT", ["nord"], {"accent": "#88c0d0"}),
    ("gruvbox-dark", "Gruvbox Dark", "dark", [(COLLECTION + "gruvbox-dark-medium.json", "8d301867af3eb863e1ae289e8657264e244ffbf2c12f4c40cd13635b102f0046")], "MIT", ["gruvbox", "tm-themes"], {"accent": "#fe8019"}),
    ("solarized-dark", "Solarized Dark", "dark", [(VSCODE + "theme-solarized-dark/themes/solarized-dark-color-theme.json", "920e68b8a62e3e6581cee8d7900af1772865e5fe2b9efe5904baa4a8a89bc445")], "MIT", ["vscode", "solarized"], {"accent": "#268bd2", "selection": "#073642"}),
    ("github-light", "GitHub Light", "light", [(COLLECTION + "github-light-default.json", "6254983def23d3bb79bf10ee0b95b923c810e50242deacb283ee9761093937e8")], "MIT", ["github", "tm-themes"], {"accent": "#0969da", "selection": "#ddf4ff"}),
    ("catppuccin-latte", "Catppuccin Latte", "light", [(COLLECTION + "catppuccin-latte.json", "6f6a644bdfc2f9f726fbe4500019c115dd6a18ba0116357537bcc44ca782d1a5")], "MIT", ["catppuccin", "tm-themes"], {"accent": "#8839ef", "selection": "#ccd0da"}),
    ("rose-pine-dawn", "Rosé Pine Dawn", "light", [(ROSE + "rose-pine-dawn-color-theme.json", "4293c89f0cf69a738cad1d6b7224aeafb78b5d3aa1ea38d9188caa507eff8a70")], "MIT", ["rosepine"], {"accent": "#b4637a"}),
    ("solarized-light", "Solarized Light", "light", [(VSCODE + "theme-solarized-light/themes/solarized-light-color-theme.json", "7c10e85f312c79dfccfa97fe97bb74c3d716a35f55e9701b30bc57e725ce1b44")], "MIT", ["vscode", "solarized"], {"accent": "#268bd2", "selection": "#ddd6c1"}),
    ("gruvbox-light", "Gruvbox Light", "light", [(COLLECTION + "gruvbox-light-medium.json", "0fee7e7311f0c1c7b15d01cdb327b9651f7220b1702a3bdfcf9b1ead55752d5b")], "MIT", ["gruvbox", "tm-themes"], {"accent": "#af3a03"}),
]
SQL, MD, JS = "source.sql", "text.html.markdown", "source.js"
SYNTAX = {
    "comment": [SQL, "comment.line.double-dash.sql"], "keyword": [SQL, "keyword.other.DML.sql"],
    "string": [SQL, "string.quoted.single.sql"], "number": [SQL, "constant.numeric.sql"],
    "atom": [SQL, "keyword.other.DDL.create.II.sql"], "typeName": [SQL, "storage.type.sql"],
    "functionName": [JS, "meta.function-call.js", "entity.name.function.js"],
    "name": [SQL], "variableName": [JS, "variable.other.readwrite.js"],
    "operator": [SQL, "keyword.operator.comparison.sql"], "punctuation": [SQL],
}
P = "meta.paragraph.markdown"
MARKDOWN = {
    **{f"heading{n}": [MD, "markup.heading.markdown", f"heading.{n}.markdown", "entity.name.section.markdown"] for n in range(1, 7)},
    "strong": [MD, P, "markup.bold.markdown"], "emphasis": [MD, P, "markup.italic.markdown"],
    "quote": [MD, "markup.quote.markdown", P], "code": [MD, P, "markup.inline.raw.string.markdown"],
    "codeBlock": [MD, "markup.fenced_code.block.markdown"],
    "link": [MD, P, "meta.link.inline.markdown", "string.other.link.title.markdown"],
    "url": [MD, P, "meta.link.inline.markdown", "markup.underline.link.markdown"],
    "list": [MD, "markup.list.unnumbered.markdown", P],
    "listMark": [MD, "markup.list.unnumbered.markdown", "punctuation.definition.list.begin.markdown"],
    "separator": [MD, "meta.separator.markdown"],
}


def fetch(url, expected):
    CACHE.mkdir(parents=True, exist_ok=True)
    path = CACHE / hashlib.sha256(url.encode()).hexdigest()
    if not path.exists():
        with urllib.request.urlopen(url, timeout=60) as response:
            path.write_bytes(response.read())
    data = path.read_bytes(); digest = hashlib.sha256(data).hexdigest()
    assert digest == expected, f"원본 해시가 달라: {url}"
    return data.decode("utf-8-sig"), digest


def jsonc(text):
    text = re.sub(r'("(?:\\.|[^"\\])*")|//[^\n]*|/\*.*?\*/', lambda m: m.group(1) or "", text, flags=re.S)
    return json.loads(re.sub(r'("(?:\\.|[^"\\])*")|,(?=\s*[}\]])', lambda m: m.group(1) or "", text))


class Dracula(yaml.SafeLoader):
    pass


Dracula.add_constructor("!alpha", lambda loader, node: "".join(part.value for part in node.value))


def rules(theme):
    found = []
    for order, entry in enumerate(theme["tokenColors"]):
        scopes = entry.get("scope")
        if scopes is None:
            continue
        for group in [scopes] if isinstance(scopes, str) else scopes:
            for selector in filter(None, map(str.strip, group.split(","))):
                assert not selector.startswith("-"), selector
                if " - " not in selector:
                    found.append(([part for part in selector.split() if part != ">"], entry.get("settings") or {}, order))
    return found


def matches(selector, scope):
    return scope == selector or scope.startswith(selector + ".")


def resolve(found, stack):
    """안쪽 scope부터 가장 구체적인 규칙을 골라. 안쪽에 색이 없으면 바깥 scope 색을 물려받아."""
    for depth in range(len(stack) - 1, -1, -1):
        best = None
        for selector, settings, order in found:
            if not settings.get("foreground") or not matches(selector[-1], stack[depth]):
                continue
            position, parents = depth - 1, []
            for parent in reversed(selector[:-1]):
                while position >= 0 and not matches(parent, stack[position]):
                    position -= 1
                if position < 0:
                    break
                parents.append(len(parent)); position -= 1
            if len(parents) != len(selector) - 1:
                continue
            score = (selector[-1].count("."), parents, order)
            if best is None or score >= best[0]:
                best = (score, settings["foreground"])
        if best:
            return best[1].lower()
    return None


def rgb(value):
    return [int(value[i:i + 2], 16) for i in (1, 3, 5)]


def blend(base, top, amount):
    return "#" + "".join(f"{round(a + (b - a) * amount):02x}" for a, b in zip(rgb(base), rgb(top)))


def flat(value, base):
    value = value.lower()
    return value if len(value) == 7 else blend(base, value[:7], int(value[7:9], 16) / 255)


def contrast(a, b):
    def luminance(value):
        parts = [v / 255 for v in rgb(value)]
        parts = [v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in parts]
        return sum(v * w for v, w in zip(parts, (0.2126, 0.7152, 0.0722)))
    high, low = sorted((luminance(a), luminance(b)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def readable(value, surfaces, mode):
    toward = "#ffffff" if mode == "dark" else "#000000"
    for step in range(101):
        candidate = blend(value, toward, step / 100)
        if all(contrast(candidate, surface) >= 4.5 for surface in surfaces):
            return candidate
    raise AssertionError(value)


def one_dark(text):
    c = dict(re.findall(r'^\s*(?:const )?(\w+) = "(#[0-9a-fA-F]{6})"', text, flags=re.M))
    c = {key: value.lower() for key, value in c.items()}
    syntax = dict(comment=c["stone"], keyword=c["violet"], string=c["sage"], number=c["chalky"], atom=c["whiskey"], typeName=c["chalky"],
                  functionName=c["malibu"], name=c["coral"], variableName=c["coral"], operator=c["cyan"], punctuation=c["ivory"])
    markdown = {**{f"heading{n}": c["coral"] for n in range(1, 7)}, **dict(strong=c["whiskey"], emphasis=c["violet"], quote=c["stone"], code=c["sage"], codeBlock=c["sage"],
                link=c["malibu"], url=c["cyan"], list=c["ivory"], listMark=c["coral"], separator=c["stone"])}
    return c["background"], c["ivory"], {}, syntax, markdown, ["strong·emphasis·quote·code·codeBlock·link·listMark·separator: CodeMirror 원본에 글자색이 없거나 흐려서 같은 팔레트 색으로 보완"]


def build(entry):
    id_, label, mode, files, spdx, notices, choice = entry
    texts, sources = [], []
    for url, expected in files:
        text, digest = fetch(url, expected)
        texts.append(text); sources.append({"url": url, "commit": re.search(r"/([0-9a-f]{40})/", url).group(1), "sha256": digest})
    changes = []
    if id_ == "one-dark":
        background, foreground, colors, syntax, markdown, changes = one_dark(texts[0])
    else:
        parsed = [yaml.load(text, Dracula) if id_ == "dracula" else jsonc(text) for text in texts]
        colors = {key: value for part in parsed for key, value in (part.get("colors") or {}).items() if value}
        found = rules({"tokenColors": [rule for part in parsed for rule in part["tokenColors"]]})
        background, foreground = (colors[key].lower()[:7] for key in ("editor.background", "editor.foreground"))
        syntax, markdown = ({token: flat(resolve(found, stack) or foreground, background) for token, stack in group.items()} for group in (SYNTAX, MARKDOWN))
        if markdown["codeBlock"] == foreground and markdown["code"] != foreground:
            markdown["codeBlock"] = markdown["code"]; changes.append("codeBlock: 원본에 언어 없는 코드 블록 색이 없어 인라인 코드 색 사용")
    panel = flat(choice.get("panel") or colors["sideBar.background"], background)
    selection = flat(choice.get("selection") or colors["editor.selectionBackground"], background)
    semantic = {"background": background, "foreground": foreground, "editorForeground": foreground, "panel": panel, "muted": syntax["comment"], "accent": choice["accent"]}
    for token in ("foreground", "muted", "accent"):
        adjusted = readable(semantic[token], [background, panel, *([selection] if token == "foreground" else [])], mode)
        if adjusted != semantic[token]:
            changes.append(f"앱 화면 {token}: {semantic[token]} → {adjusted} (글자 대비 4.5:1 조정)"); semantic[token] = adjusted
    ink = "#101117" if mode == "dark" else "#ffffff"
    chosen = next(value for value in (blend(background, semantic["accent"], step / 100) for step in range(101))
                  if contrast(value, background) >= 3 and contrast(value, ink) >= 4.5)
    semantic.update(selection=selection, editorSelection=chosen, editorSelectionText=ink, border=blend(background, semantic["foreground"], 0.25 if mode == "dark" else 0.2), error="#ffb4aa" if mode == "dark" else "#a13c34")
    if id_ == "monokai":
        changes.append("상류 고지가 VS Code의 MIT와 고정 Colorsublime LICENSE의 BSD-4-Clause로 달라 원문 두 고지와 acknowledgement를 보수적으로 병기")
    return {"id": id_, "label": label, "mode": mode, "semantic": semantic, "syntax": syntax, "markdown": markdown, "sources": sources, "spdx": spdx,
            "notices": [f"theme-notices/{name}.txt" for name in notices], "modifications": changes,
            "mapping": "CodeMirror 원본 태그 매핑" if id_ == "one-dark" else "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"}


NOTEWEAVE = {"id": "noteweave", "label": "NoteWeave 밝게", "mode": "light",
    "semantic": {"background": "#ffffff", "foreground": "#24312b", "editorForeground": "#24312b", "panel": "#f5f7f4", "muted": "#637269", "accent": "#28694d", "selection": "#dcece0", "editorSelection": "#467e66", "editorSelectionText": "#ffffff", "border": "#c8ccca", "error": "#a13c34"},
    "syntax": {"comment": "#637269", "keyword": "#7753a6", "string": "#397247", "number": "#98601d", "atom": "#98601d", "typeName": "#8b6721", "functionName": "#28694d", "name": "#24312b", "variableName": "#344e66", "operator": "#476780", "punctuation": "#476780"},
    "markdown": {**{f"heading{n}": "#28694d" for n in range(1, 7)}, "strong": "#8b4a1c", "emphasis": "#7753a6", "quote": "#637269", "code": "#98601d", "codeBlock": "#98601d", "link": "#28694d", "url": "#476780", "list": "#24312b", "listMark": "#7753a6", "separator": "#637269"},
    "sources": [], "spdx": None, "notices": [], "modifications": [], "mapping": "자체 색"}

if __name__ == "__main__":
    catalog = [NOTEWEAVE, *map(build, THEMES)]
    OUTPUT.write_text("// scripts/build-theme-catalog.py가 고정 출처에서 만든 파일이야. 직접 고치지 마. 허가 원문은 public/theme-notices에 보존해.\nexport const themeCatalog = "
                      + json.dumps(catalog, ensure_ascii=False, indent=2) + " as const;\n", encoding="utf-8")
    for theme in catalog:
        s = theme["semantic"]; tokens = {**theme["syntax"], **theme["markdown"]}
        low = {key: f"{contrast(value, s['background']):.1f}" for key, value in tokens.items() if contrast(value, s["background"]) < 3}
        print(theme["id"], len(set(tokens.values())), "색", "fg/selection", f"{contrast(s['foreground'], s['selection']):.1f}", "대비3미만", low, "|", "; ".join(theme["modifications"]))
