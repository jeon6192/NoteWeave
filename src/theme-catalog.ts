// scripts/build-theme-catalog.py가 고정 출처에서 만든 파일이야. 직접 고치지 마. 허가 원문은 public/theme-notices에 보존해.
export const themeCatalog = [
  {
    "id": "noteweave",
    "label": "NoteWeave 밝게",
    "mode": "light",
    "semantic": {
      "background": "#ffffff",
      "foreground": "#24312b",
      "editorForeground": "#24312b",
      "panel": "#f5f7f4",
      "muted": "#637269",
      "accent": "#28694d",
      "selection": "#dcece0",
      "editorSelection": "#467e66",
      "editorSelectionText": "#ffffff",
      "border": "#c8ccca",
      "error": "#a13c34"
    },
    "syntax": {
      "comment": "#637269",
      "keyword": "#7753a6",
      "string": "#397247",
      "number": "#98601d",
      "atom": "#98601d",
      "typeName": "#8b6721",
      "functionName": "#28694d",
      "name": "#24312b",
      "variableName": "#344e66",
      "operator": "#476780",
      "punctuation": "#476780"
    },
    "markdown": {
      "heading1": "#28694d",
      "heading2": "#28694d",
      "heading3": "#28694d",
      "heading4": "#28694d",
      "heading5": "#28694d",
      "heading6": "#28694d",
      "strong": "#8b4a1c",
      "emphasis": "#7753a6",
      "quote": "#637269",
      "code": "#98601d",
      "codeBlock": "#98601d",
      "link": "#28694d",
      "url": "#476780",
      "list": "#24312b",
      "listMark": "#7753a6",
      "separator": "#637269"
    },
    "sources": [],
    "spdx": null,
    "notices": [],
    "modifications": [],
    "mapping": "자체 색"
  },
  {
    "id": "one-dark",
    "label": "One Dark",
    "mode": "dark",
    "semantic": {
      "background": "#282c34",
      "foreground": "#abb2bf",
      "editorForeground": "#abb2bf",
      "panel": "#21252b",
      "muted": "#8a93a3",
      "accent": "#61afef",
      "selection": "#3e4451",
      "editorSelection": "#4d81ae",
      "editorSelectionText": "#101117",
      "border": "#494e57",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#7d8799",
      "keyword": "#c678dd",
      "string": "#98c379",
      "number": "#e5c07b",
      "atom": "#d19a66",
      "typeName": "#e5c07b",
      "functionName": "#61afef",
      "name": "#e06c75",
      "variableName": "#e06c75",
      "operator": "#56b6c2",
      "punctuation": "#abb2bf"
    },
    "markdown": {
      "heading1": "#e06c75",
      "heading2": "#e06c75",
      "heading3": "#e06c75",
      "heading4": "#e06c75",
      "heading5": "#e06c75",
      "heading6": "#e06c75",
      "strong": "#d19a66",
      "emphasis": "#c678dd",
      "quote": "#7d8799",
      "code": "#98c379",
      "codeBlock": "#98c379",
      "link": "#61afef",
      "url": "#56b6c2",
      "list": "#abb2bf",
      "listMark": "#e06c75",
      "separator": "#7d8799"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/codemirror/theme-one-dark/93b5df3b510615d8add14b1cbe25158468cdd402/src/one-dark.ts",
        "commit": "93b5df3b510615d8add14b1cbe25158468cdd402",
        "sha256": "4ca15dcb3b897b8f3560ea28679f020a7b9b993c15e76aff734de5b1397194f4"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/onedark.txt"
    ],
    "modifications": [
      "strong·emphasis·quote·code·codeBlock·link·listMark·separator: CodeMirror 원본에 글자색이 없거나 흐려서 같은 팔레트 색으로 보완",
      "앱 화면 muted: #7d8799 → #8a93a3 (글자 대비 4.5:1 조정)"
    ],
    "mapping": "CodeMirror 원본 태그 매핑"
  },
  {
    "id": "dracula",
    "label": "Dracula",
    "mode": "dark",
    "semantic": {
      "background": "#282a36",
      "foreground": "#f8f8f2",
      "editorForeground": "#f8f8f2",
      "panel": "#21222c",
      "muted": "#8390b7",
      "accent": "#ff79c6",
      "selection": "#44475a",
      "editorSelection": "#b65e95",
      "editorSelectionText": "#101117",
      "border": "#5c5e65",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#6272a4",
      "keyword": "#ff79c6",
      "string": "#f1fa8c",
      "number": "#bd93f9",
      "atom": "#ff79c6",
      "typeName": "#ff79c6",
      "functionName": "#50fa7b",
      "name": "#f8f8f2",
      "variableName": "#f8f8f2",
      "operator": "#ff79c6",
      "punctuation": "#f8f8f2"
    },
    "markdown": {
      "heading1": "#bd93f9",
      "heading2": "#bd93f9",
      "heading3": "#bd93f9",
      "heading4": "#bd93f9",
      "heading5": "#bd93f9",
      "heading6": "#bd93f9",
      "strong": "#ffb86c",
      "emphasis": "#f1fa8c",
      "quote": "#f1fa8c",
      "code": "#50fa7b",
      "codeBlock": "#50fa7b",
      "link": "#ff79c6",
      "url": "#8be9fd",
      "list": "#f8f8f2",
      "listMark": "#f8f8f2",
      "separator": "#6272a4"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/dracula/visual-studio-code/a08a206f2c8420ba3c05f0e8d01d43b2f933fdf8/src/dracula.yml",
        "commit": "a08a206f2c8420ba3c05f0e8d01d43b2f933fdf8",
        "sha256": "c0b212b19bdaab789d56322783dd0ac32b43ee9a30ed5bd4d1e4b8a45dbe2c63"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/dracula.txt"
    ],
    "modifications": [
      "codeBlock: 원본에 언어 없는 코드 블록 색이 없어 인라인 코드 색 사용",
      "앱 화면 muted: #6272a4 → #8390b7 (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "monokai",
    "label": "Monokai classic",
    "mode": "dark",
    "semantic": {
      "background": "#272822",
      "foreground": "#f8f8f2",
      "editorForeground": "#f8f8f2",
      "panel": "#1e1f1c",
      "muted": "#928e7b",
      "accent": "#a6e22e",
      "selection": "#575a5a",
      "editorSelection": "#688728",
      "editorSelectionText": "#101117",
      "border": "#5b5c56",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#88846f",
      "keyword": "#f92672",
      "string": "#e6db74",
      "number": "#ae81ff",
      "atom": "#f92672",
      "typeName": "#66d9ef",
      "functionName": "#a6e22e",
      "name": "#f8f8f2",
      "variableName": "#f8f8f2",
      "operator": "#f92672",
      "punctuation": "#f8f8f2"
    },
    "markdown": {
      "heading1": "#a6e22e",
      "heading2": "#a6e22e",
      "heading3": "#a6e22e",
      "heading4": "#a6e22e",
      "heading5": "#a6e22e",
      "heading6": "#a6e22e",
      "strong": "#66d9ef",
      "emphasis": "#66d9ef",
      "quote": "#75715e",
      "code": "#fd971f",
      "codeBlock": "#fd971f",
      "link": "#ae81ff",
      "url": "#e6db74",
      "list": "#f8f8f2",
      "listMark": "#a6e22e",
      "separator": "#f8f8f2"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/microsoft/vscode/00ab0906bad641d5be1d009da16baa5cec66a161/extensions/theme-monokai/themes/monokai-color-theme.json",
        "commit": "00ab0906bad641d5be1d009da16baa5cec66a161",
        "sha256": "5681bcdc2e8f2994a41233bfdd1b02c2cfd90da5c6a4f5ebd4c8f42ef90d1b5f"
      }
    ],
    "spdx": "MIT AND BSD-4-Clause",
    "notices": [
      "theme-notices/monokai.txt"
    ],
    "modifications": [
      "codeBlock: 원본에 언어 없는 코드 블록 색이 없어 인라인 코드 색 사용",
      "앱 화면 muted: #88846f → #928e7b (글자 대비 4.5:1 조정)",
      "상류 고지가 VS Code의 MIT와 고정 Colorsublime LICENSE의 BSD-4-Clause로 달라 원문 두 고지와 acknowledgement를 보수적으로 병기"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "dark-plus",
    "label": "VS Code Dark+",
    "mode": "dark",
    "semantic": {
      "background": "#1e1e1e",
      "foreground": "#d4d4d4",
      "editorForeground": "#d4d4d4",
      "panel": "#252526",
      "muted": "#6a9955",
      "accent": "#569cd6",
      "selection": "#37373d",
      "editorSelection": "#4a82af",
      "editorSelectionText": "#101117",
      "border": "#4c4c4c",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#6a9955",
      "keyword": "#569cd6",
      "string": "#ce9178",
      "number": "#b5cea8",
      "atom": "#569cd6",
      "typeName": "#569cd6",
      "functionName": "#dcdcaa",
      "name": "#d4d4d4",
      "variableName": "#9cdcfe",
      "operator": "#d4d4d4",
      "punctuation": "#d4d4d4"
    },
    "markdown": {
      "heading1": "#569cd6",
      "heading2": "#569cd6",
      "heading3": "#569cd6",
      "heading4": "#569cd6",
      "heading5": "#569cd6",
      "heading6": "#569cd6",
      "strong": "#569cd6",
      "emphasis": "#c586c0",
      "quote": "#d4d4d4",
      "code": "#ce9178",
      "codeBlock": "#ce9178",
      "link": "#ce9178",
      "url": "#d4d4d4",
      "list": "#d4d4d4",
      "listMark": "#6796e6",
      "separator": "#d4d4d4"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/microsoft/vscode/00ab0906bad641d5be1d009da16baa5cec66a161/extensions/theme-defaults/themes/dark_vs.json",
        "commit": "00ab0906bad641d5be1d009da16baa5cec66a161",
        "sha256": "9fc2c16761400632eac6166ff7bb0435c5190a94bffa51ec1ef19b2ce78576b2"
      },
      {
        "url": "https://raw.githubusercontent.com/microsoft/vscode/00ab0906bad641d5be1d009da16baa5cec66a161/extensions/theme-defaults/themes/dark_plus.json",
        "commit": "00ab0906bad641d5be1d009da16baa5cec66a161",
        "sha256": "409f33088a5cfd6589384900ef80627787c568d367c25b12f31bc7940936e573"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/vscode.txt"
    ],
    "modifications": [
      "codeBlock: 원본에 언어 없는 코드 블록 색이 없어 인라인 코드 색 사용"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "github-dark",
    "label": "GitHub Dark",
    "mode": "dark",
    "semantic": {
      "background": "#0d1117",
      "foreground": "#e6edf3",
      "editorForeground": "#e6edf3",
      "panel": "#010409",
      "muted": "#8b949e",
      "accent": "#2f81f7",
      "selection": "#343941",
      "editorSelection": "#2d7aea",
      "editorSelectionText": "#101117",
      "border": "#43484e",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#8b949e",
      "keyword": "#ff7b72",
      "string": "#a5d6ff",
      "number": "#79c0ff",
      "atom": "#ff7b72",
      "typeName": "#ff7b72",
      "functionName": "#d2a8ff",
      "name": "#e6edf3",
      "variableName": "#e6edf3",
      "operator": "#ff7b72",
      "punctuation": "#e6edf3"
    },
    "markdown": {
      "heading1": "#79c0ff",
      "heading2": "#79c0ff",
      "heading3": "#79c0ff",
      "heading4": "#79c0ff",
      "heading5": "#79c0ff",
      "heading6": "#79c0ff",
      "strong": "#e6edf3",
      "emphasis": "#e6edf3",
      "quote": "#7ee787",
      "code": "#79c0ff",
      "codeBlock": "#79c0ff",
      "link": "#a5d6ff",
      "url": "#e6edf3",
      "list": "#e6edf3",
      "listMark": "#ffa657",
      "separator": "#79c0ff"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/shikijs/textmate-grammars-themes/8f1828ebccc57930cf0adde9b35ae929584fe191/packages/tm-themes/themes/github-dark-default.json",
        "commit": "8f1828ebccc57930cf0adde9b35ae929584fe191",
        "sha256": "82ed36bb46a16e69056d2b8f67d217bb6e1ae465cc03479548040ef78bde8632"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/github.txt",
      "theme-notices/tm-themes.txt"
    ],
    "modifications": [
      "codeBlock: 원본에 언어 없는 코드 블록 색이 없어 인라인 코드 색 사용"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "tokyo-night",
    "label": "Tokyo Night",
    "mode": "dark",
    "semantic": {
      "background": "#1a1b26",
      "foreground": "#a9b1d6",
      "editorForeground": "#a9b1d6",
      "panel": "#16161e",
      "muted": "#7c829e",
      "accent": "#7aa2f7",
      "selection": "#2b2f41",
      "editorSelection": "#5e7bba",
      "editorSelectionText": "#101117",
      "border": "#3e4052",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#51597d",
      "keyword": "#7dcfff",
      "string": "#9ece6a",
      "number": "#ff9e64",
      "atom": "#89ddff",
      "typeName": "#bb9af7",
      "functionName": "#7aa2f7",
      "name": "#a9b1d6",
      "variableName": "#c0caf5",
      "operator": "#bb9af7",
      "punctuation": "#a9b1d6"
    },
    "markdown": {
      "heading1": "#89ddff",
      "heading2": "#61bdf2",
      "heading3": "#7aa2f7",
      "heading4": "#6d91de",
      "heading5": "#9aa5ce",
      "heading6": "#747ca1",
      "strong": "#c0caf5",
      "emphasis": "#c0caf5",
      "quote": "#9aa5ce",
      "code": "#89ddff",
      "codeBlock": "#89ddff",
      "link": "#73daca",
      "url": "#73daca",
      "list": "#9aa5ce",
      "listMark": "#89ddff",
      "separator": "#51597d"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/tokyo-night/tokyo-night-vscode-theme/7c0f11eaef322f293621ca7befe462214b7ea468/themes/tokyo-night-color-theme.json",
        "commit": "7c0f11eaef322f293621ca7befe462214b7ea468",
        "sha256": "e08d77c898ead9ed129dc18ff4f841e2353477e69ccd6fa7d0610561c31da4d8"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/tokyonight.txt"
    ],
    "modifications": [
      "앱 화면 muted: #51597d → #7c829e (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "tokyo-storm",
    "label": "Tokyo Storm",
    "mode": "dark",
    "semantic": {
      "background": "#24283b",
      "foreground": "#a9b1d6",
      "editorForeground": "#a9b1d6",
      "panel": "#1f2335",
      "muted": "#878eb0",
      "accent": "#7aa2f7",
      "selection": "#373d5a",
      "editorSelection": "#5e7bbb",
      "editorSelectionText": "#101117",
      "border": "#454a62",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#5f6996",
      "keyword": "#7dcfff",
      "string": "#9ece6a",
      "number": "#ff9e64",
      "atom": "#89ddff",
      "typeName": "#bb9af7",
      "functionName": "#7aa2f7",
      "name": "#a9b1d6",
      "variableName": "#c0caf5",
      "operator": "#bb9af7",
      "punctuation": "#a9b1d6"
    },
    "markdown": {
      "heading1": "#89ddff",
      "heading2": "#61bdf2",
      "heading3": "#7aa2f7",
      "heading4": "#6d91de",
      "heading5": "#9aa5ce",
      "heading6": "#747ca1",
      "strong": "#c0caf5",
      "emphasis": "#c0caf5",
      "quote": "#9aa5ce",
      "code": "#89ddff",
      "codeBlock": "#89ddff",
      "link": "#73daca",
      "url": "#73daca",
      "list": "#9aa5ce",
      "listMark": "#89ddff",
      "separator": "#5f6996"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/tokyo-night/tokyo-night-vscode-theme/7c0f11eaef322f293621ca7befe462214b7ea468/themes/tokyo-night-storm-color-theme.json",
        "commit": "7c0f11eaef322f293621ca7befe462214b7ea468",
        "sha256": "d190b57f2fa662233adc5c8f6e7aeac15330452a0569a2086b979b92b7ce6cea"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/tokyonight.txt"
    ],
    "modifications": [
      "앱 화면 muted: #5f6996 → #878eb0 (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "catppuccin-mocha",
    "label": "Catppuccin Mocha",
    "mode": "dark",
    "semantic": {
      "background": "#1e1e2e",
      "foreground": "#cdd6f4",
      "editorForeground": "#cdd6f4",
      "panel": "#181825",
      "muted": "#9399b2",
      "accent": "#cba6f7",
      "selection": "#45475a",
      "editorSelection": "#8972ab",
      "editorSelectionText": "#101117",
      "border": "#4a4c60",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#9399b2",
      "keyword": "#cba6f7",
      "string": "#a6e3a1",
      "number": "#fab387",
      "atom": "#cba6f7",
      "typeName": "#cba6f7",
      "functionName": "#89b4fa",
      "name": "#cdd6f4",
      "variableName": "#cdd6f4",
      "operator": "#94e2d5",
      "punctuation": "#cdd6f4"
    },
    "markdown": {
      "heading1": "#f38ba8",
      "heading2": "#fab387",
      "heading3": "#f9e2af",
      "heading4": "#a6e3a1",
      "heading5": "#74c7ec",
      "heading6": "#b4befe",
      "strong": "#f38ba8",
      "emphasis": "#f38ba8",
      "quote": "#f5c2e7",
      "code": "#a6e3a1",
      "codeBlock": "#a6e3a1",
      "link": "#b4befe",
      "url": "#89b4fa",
      "list": "#cdd6f4",
      "listMark": "#94e2d5",
      "separator": "#94e2d5"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/shikijs/textmate-grammars-themes/8f1828ebccc57930cf0adde9b35ae929584fe191/packages/tm-themes/themes/catppuccin-mocha.json",
        "commit": "8f1828ebccc57930cf0adde9b35ae929584fe191",
        "sha256": "43298c436f7527ef2deee6c5af9fbea61f5eaf547f5b36295c00654e87a9bd88"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/catppuccin.txt",
      "theme-notices/tm-themes.txt"
    ],
    "modifications": [
      "codeBlock: 원본에 언어 없는 코드 블록 색이 없어 인라인 코드 색 사용"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "rose-pine",
    "label": "Rosé Pine",
    "mode": "dark",
    "semantic": {
      "background": "#191724",
      "foreground": "#e0def4",
      "editorForeground": "#e0def4",
      "panel": "#191724",
      "muted": "#827f97",
      "accent": "#eb6f92",
      "selection": "#2a2838",
      "editorSelection": "#bf5d7b",
      "editorSelectionText": "#101117",
      "border": "#4b4958",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#6e6a86",
      "keyword": "#31748f",
      "string": "#f6c177",
      "number": "#ebbcba",
      "atom": "#31748f",
      "typeName": "#31748f",
      "functionName": "#ebbcba",
      "name": "#e0def4",
      "variableName": "#e0def4",
      "operator": "#31748f",
      "punctuation": "#e0def4"
    },
    "markdown": {
      "heading1": "#9ccfd8",
      "heading2": "#9ccfd8",
      "heading3": "#9ccfd8",
      "heading4": "#9ccfd8",
      "heading5": "#9ccfd8",
      "heading6": "#9ccfd8",
      "strong": "#e0def4",
      "emphasis": "#e0def4",
      "quote": "#e0def4",
      "code": "#e0def4",
      "codeBlock": "#e0def4",
      "link": "#f6c177",
      "url": "#e0def4",
      "list": "#e0def4",
      "listMark": "#908caa",
      "separator": "#e0def4"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/rose-pine/vscode/d8f5ebe8e096fa833e997c07eb7685ee1677a4ba/themes/rose-pine-color-theme.json",
        "commit": "d8f5ebe8e096fa833e997c07eb7685ee1677a4ba",
        "sha256": "2c9270ee0a307739257d6331b6314f4b862c5f5bac32b798211ba9ffc50d6b02"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/rosepine.txt"
    ],
    "modifications": [
      "앱 화면 muted: #6e6a86 → #827f97 (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "nord",
    "label": "Nord",
    "mode": "dark",
    "semantic": {
      "background": "#2e3440",
      "foreground": "#d8dee9",
      "editorForeground": "#d8dee9",
      "panel": "#2e3440",
      "muted": "#949cae",
      "accent": "#88c0d0",
      "selection": "#3f4758",
      "editorSelection": "#608291",
      "editorSelectionText": "#101117",
      "border": "#585e6a",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#616e88",
      "keyword": "#81a1c1",
      "string": "#a3be8c",
      "number": "#b48ead",
      "atom": "#81a1c1",
      "typeName": "#81a1c1",
      "functionName": "#88c0d0",
      "name": "#d8dee9",
      "variableName": "#d8dee9",
      "operator": "#81a1c1",
      "punctuation": "#d8dee9"
    },
    "markdown": {
      "heading1": "#88c0d0",
      "heading2": "#88c0d0",
      "heading3": "#88c0d0",
      "heading4": "#88c0d0",
      "heading5": "#88c0d0",
      "heading6": "#88c0d0",
      "strong": "#d8dee9",
      "emphasis": "#d8dee9",
      "quote": "#616e88",
      "code": "#8fbcbb",
      "codeBlock": "#8fbcbb",
      "link": "#88c0d0",
      "url": "#d8dee9",
      "list": "#d8dee9",
      "listMark": "#eceff4",
      "separator": "#d8dee9"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/nordtheme/visual-studio-code/8ead09822c02d0d49d0f764104505e5a34d3689f/themes/nord-color-theme.json",
        "commit": "8ead09822c02d0d49d0f764104505e5a34d3689f",
        "sha256": "cd15e5a0c2edb2e373196ed2ab0f0d90c0eccc61f82c37131a4efc3be2ca8061"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/nord.txt"
    ],
    "modifications": [
      "앱 화면 muted: #616e88 → #949cae (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "gruvbox-dark",
    "label": "Gruvbox Dark",
    "mode": "dark",
    "semantic": {
      "background": "#282828",
      "foreground": "#ebdbb2",
      "editorForeground": "#ebdbb2",
      "panel": "#282828",
      "muted": "#9a8c7e",
      "accent": "#fe8019",
      "selection": "#384539",
      "editorSelection": "#bc651e",
      "editorSelectionText": "#101117",
      "border": "#59554a",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#928374",
      "keyword": "#fb4934",
      "string": "#b8bb26",
      "number": "#d3869b",
      "atom": "#fb4934",
      "typeName": "#fe8019",
      "functionName": "#fabd2f",
      "name": "#ebdbb2",
      "variableName": "#83a598",
      "operator": "#8ec07c",
      "punctuation": "#ebdbb2"
    },
    "markdown": {
      "heading1": "#fb4934",
      "heading2": "#fe8019",
      "heading3": "#fabd2f",
      "heading4": "#b8bb26",
      "heading5": "#83a598",
      "heading6": "#d3869b",
      "strong": "#fe8019",
      "emphasis": "#ebdbb2",
      "quote": "#ebdbb2",
      "code": "#8ec07c",
      "codeBlock": "#8ec07c",
      "link": "#928374",
      "url": "#d3869b",
      "list": "#ebdbb2",
      "listMark": "#a89984",
      "separator": "#ebdbb2"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/shikijs/textmate-grammars-themes/8f1828ebccc57930cf0adde9b35ae929584fe191/packages/tm-themes/themes/gruvbox-dark-medium.json",
        "commit": "8f1828ebccc57930cf0adde9b35ae929584fe191",
        "sha256": "8d301867af3eb863e1ae289e8657264e244ffbf2c12f4c40cd13635b102f0046"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/gruvbox.txt",
      "theme-notices/tm-themes.txt"
    ],
    "modifications": [
      "앱 화면 muted: #928374 → #9a8c7e (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "solarized-dark",
    "label": "Solarized Dark",
    "mode": "dark",
    "semantic": {
      "background": "#002b36",
      "foreground": "#8c9b9d",
      "editorForeground": "#839496",
      "panel": "#00212b",
      "muted": "#809196",
      "accent": "#3794d6",
      "selection": "#073642",
      "editorSelection": "#2e82bb",
      "editorSelectionText": "#101117",
      "border": "#234750",
      "error": "#ffb4aa"
    },
    "syntax": {
      "comment": "#586e75",
      "keyword": "#859900",
      "string": "#2aa198",
      "number": "#d33682",
      "atom": "#859900",
      "typeName": "#93a1a1",
      "functionName": "#268bd2",
      "name": "#839496",
      "variableName": "#268bd2",
      "operator": "#859900",
      "punctuation": "#839496"
    },
    "markdown": {
      "heading1": "#268bd2",
      "heading2": "#268bd2",
      "heading3": "#268bd2",
      "heading4": "#268bd2",
      "heading5": "#268bd2",
      "heading6": "#268bd2",
      "strong": "#d33682",
      "emphasis": "#d33682",
      "quote": "#859900",
      "code": "#2aa198",
      "codeBlock": "#2aa198",
      "link": "#2aa198",
      "url": "#839496",
      "list": "#b58900",
      "listMark": "#b58900",
      "separator": "#839496"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/microsoft/vscode/00ab0906bad641d5be1d009da16baa5cec66a161/extensions/theme-solarized-dark/themes/solarized-dark-color-theme.json",
        "commit": "00ab0906bad641d5be1d009da16baa5cec66a161",
        "sha256": "920e68b8a62e3e6581cee8d7900af1772865e5fe2b9efe5904baa4a8a89bc445"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/vscode.txt",
      "theme-notices/solarized.txt"
    ],
    "modifications": [
      "codeBlock: 원본에 언어 없는 코드 블록 색이 없어 인라인 코드 색 사용",
      "앱 화면 foreground: #839496 → #8c9b9d (글자 대비 4.5:1 조정)",
      "앱 화면 muted: #586e75 → #809196 (글자 대비 4.5:1 조정)",
      "앱 화면 accent: #268bd2 → #3794d6 (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "github-light",
    "label": "GitHub Light",
    "mode": "light",
    "semantic": {
      "background": "#ffffff",
      "foreground": "#1f2328",
      "editorForeground": "#1f2328",
      "panel": "#f6f8fa",
      "muted": "#6b737d",
      "accent": "#0969da",
      "selection": "#ddf4ff",
      "editorSelection": "#1d75dd",
      "editorSelectionText": "#ffffff",
      "border": "#d2d3d4",
      "error": "#a13c34"
    },
    "syntax": {
      "comment": "#6e7781",
      "keyword": "#cf222e",
      "string": "#0a3069",
      "number": "#0550ae",
      "atom": "#cf222e",
      "typeName": "#cf222e",
      "functionName": "#8250df",
      "name": "#1f2328",
      "variableName": "#1f2328",
      "operator": "#cf222e",
      "punctuation": "#1f2328"
    },
    "markdown": {
      "heading1": "#0550ae",
      "heading2": "#0550ae",
      "heading3": "#0550ae",
      "heading4": "#0550ae",
      "heading5": "#0550ae",
      "heading6": "#0550ae",
      "strong": "#1f2328",
      "emphasis": "#1f2328",
      "quote": "#116329",
      "code": "#0550ae",
      "codeBlock": "#0550ae",
      "link": "#0a3069",
      "url": "#1f2328",
      "list": "#1f2328",
      "listMark": "#953800",
      "separator": "#0550ae"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/shikijs/textmate-grammars-themes/8f1828ebccc57930cf0adde9b35ae929584fe191/packages/tm-themes/themes/github-light-default.json",
        "commit": "8f1828ebccc57930cf0adde9b35ae929584fe191",
        "sha256": "6254983def23d3bb79bf10ee0b95b923c810e50242deacb283ee9761093937e8"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/github.txt",
      "theme-notices/tm-themes.txt"
    ],
    "modifications": [
      "codeBlock: 원본에 언어 없는 코드 블록 색이 없어 인라인 코드 색 사용",
      "앱 화면 muted: #6e7781 → #6b737d (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "catppuccin-latte",
    "label": "Catppuccin Latte",
    "mode": "light",
    "semantic": {
      "background": "#eff1f5",
      "foreground": "#4c4f69",
      "editorForeground": "#4c4f69",
      "panel": "#e6e9ef",
      "muted": "#666879",
      "accent": "#8738ed",
      "selection": "#ccd0da",
      "editorSelection": "#9550ee",
      "editorSelectionText": "#ffffff",
      "border": "#ced1d9",
      "error": "#a13c34"
    },
    "syntax": {
      "comment": "#7c7f93",
      "keyword": "#8839ef",
      "string": "#40a02b",
      "number": "#fe640b",
      "atom": "#8839ef",
      "typeName": "#8839ef",
      "functionName": "#1e66f5",
      "name": "#4c4f69",
      "variableName": "#4c4f69",
      "operator": "#179299",
      "punctuation": "#4c4f69"
    },
    "markdown": {
      "heading1": "#d20f39",
      "heading2": "#fe640b",
      "heading3": "#df8e1d",
      "heading4": "#40a02b",
      "heading5": "#209fb5",
      "heading6": "#7287fd",
      "strong": "#d20f39",
      "emphasis": "#d20f39",
      "quote": "#ea76cb",
      "code": "#40a02b",
      "codeBlock": "#40a02b",
      "link": "#7287fd",
      "url": "#1e66f5",
      "list": "#4c4f69",
      "listMark": "#179299",
      "separator": "#179299"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/shikijs/textmate-grammars-themes/8f1828ebccc57930cf0adde9b35ae929584fe191/packages/tm-themes/themes/catppuccin-latte.json",
        "commit": "8f1828ebccc57930cf0adde9b35ae929584fe191",
        "sha256": "6f6a644bdfc2f9f726fbe4500019c115dd6a18ba0116357537bcc44ca782d1a5"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/catppuccin.txt",
      "theme-notices/tm-themes.txt"
    ],
    "modifications": [
      "codeBlock: 원본에 언어 없는 코드 블록 색이 없어 인라인 코드 색 사용",
      "앱 화면 muted: #7c7f93 → #666879 (글자 대비 4.5:1 조정)",
      "앱 화면 accent: #8839ef → #8738ed (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "rose-pine-dawn",
    "label": "Rosé Pine Dawn",
    "mode": "light",
    "semantic": {
      "background": "#faf4ed",
      "foreground": "#575279",
      "editorForeground": "#575279",
      "panel": "#faf4ed",
      "muted": "#726e7c",
      "accent": "#a45a6f",
      "selection": "#efe9e5",
      "editorSelection": "#a76074",
      "editorSelectionText": "#ffffff",
      "border": "#d9d4d6",
      "error": "#a13c34"
    },
    "syntax": {
      "comment": "#9893a5",
      "keyword": "#286983",
      "string": "#ea9d34",
      "number": "#d7827e",
      "atom": "#286983",
      "typeName": "#286983",
      "functionName": "#d7827e",
      "name": "#575279",
      "variableName": "#575279",
      "operator": "#286983",
      "punctuation": "#575279"
    },
    "markdown": {
      "heading1": "#56949f",
      "heading2": "#56949f",
      "heading3": "#56949f",
      "heading4": "#56949f",
      "heading5": "#56949f",
      "heading6": "#56949f",
      "strong": "#575279",
      "emphasis": "#575279",
      "quote": "#575279",
      "code": "#575279",
      "codeBlock": "#575279",
      "link": "#ea9d34",
      "url": "#575279",
      "list": "#575279",
      "listMark": "#797593",
      "separator": "#575279"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/rose-pine/vscode/d8f5ebe8e096fa833e997c07eb7685ee1677a4ba/themes/rose-pine-dawn-color-theme.json",
        "commit": "d8f5ebe8e096fa833e997c07eb7685ee1677a4ba",
        "sha256": "4293c89f0cf69a738cad1d6b7224aeafb78b5d3aa1ea38d9188caa507eff8a70"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/rosepine.txt"
    ],
    "modifications": [
      "앱 화면 muted: #9893a5 → #726e7c (글자 대비 4.5:1 조정)",
      "앱 화면 accent: #b4637a → #a45a6f (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "solarized-light",
    "label": "Solarized Light",
    "mode": "light",
    "semantic": {
      "background": "#fdf6e3",
      "foreground": "#4f6066",
      "editorForeground": "#657b83",
      "panel": "#eee8d5",
      "muted": "#616a6a",
      "accent": "#1e6ca4",
      "selection": "#ddd6c1",
      "editorSelection": "#377bab",
      "editorSelectionText": "#ffffff",
      "border": "#dad8ca",
      "error": "#a13c34"
    },
    "syntax": {
      "comment": "#93a1a1",
      "keyword": "#859900",
      "string": "#2aa198",
      "number": "#d33682",
      "atom": "#859900",
      "typeName": "#586e75",
      "functionName": "#268bd2",
      "name": "#657b83",
      "variableName": "#268bd2",
      "operator": "#859900",
      "punctuation": "#657b83"
    },
    "markdown": {
      "heading1": "#268bd2",
      "heading2": "#268bd2",
      "heading3": "#268bd2",
      "heading4": "#268bd2",
      "heading5": "#268bd2",
      "heading6": "#268bd2",
      "strong": "#d33682",
      "emphasis": "#d33682",
      "quote": "#859900",
      "code": "#2aa198",
      "codeBlock": "#2aa198",
      "link": "#2aa198",
      "url": "#657b83",
      "list": "#b58900",
      "listMark": "#b58900",
      "separator": "#657b83"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/microsoft/vscode/00ab0906bad641d5be1d009da16baa5cec66a161/extensions/theme-solarized-light/themes/solarized-light-color-theme.json",
        "commit": "00ab0906bad641d5be1d009da16baa5cec66a161",
        "sha256": "7c10e85f312c79dfccfa97fe97bb74c3d716a35f55e9701b30bc57e725ce1b44"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/vscode.txt",
      "theme-notices/solarized.txt"
    ],
    "modifications": [
      "codeBlock: 원본에 언어 없는 코드 블록 색이 없어 인라인 코드 색 사용",
      "앱 화면 foreground: #657b83 → #4f6066 (글자 대비 4.5:1 조정)",
      "앱 화면 muted: #93a1a1 → #616a6a (글자 대비 4.5:1 조정)",
      "앱 화면 accent: #268bd2 → #1e6ca4 (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  },
  {
    "id": "gruvbox-light",
    "label": "Gruvbox Light",
    "mode": "light",
    "semantic": {
      "background": "#fbf1c7",
      "foreground": "#3c3836",
      "editorForeground": "#3c3836",
      "panel": "#fbf1c7",
      "muted": "#786b5f",
      "accent": "#af3a03",
      "selection": "#d6dcb0",
      "editorSelection": "#bc5924",
      "editorSelectionText": "#ffffff",
      "border": "#d5ccaa",
      "error": "#a13c34"
    },
    "syntax": {
      "comment": "#928374",
      "keyword": "#9d0006",
      "string": "#79740e",
      "number": "#8f3f71",
      "atom": "#9d0006",
      "typeName": "#af3a03",
      "functionName": "#b57614",
      "name": "#3c3836",
      "variableName": "#076678",
      "operator": "#427b58",
      "punctuation": "#3c3836"
    },
    "markdown": {
      "heading1": "#9d0006",
      "heading2": "#af3a03",
      "heading3": "#b57614",
      "heading4": "#79740e",
      "heading5": "#076678",
      "heading6": "#8f3f71",
      "strong": "#af3a03",
      "emphasis": "#3c3836",
      "quote": "#3c3836",
      "code": "#427b58",
      "codeBlock": "#427b58",
      "link": "#928374",
      "url": "#8f3f71",
      "list": "#3c3836",
      "listMark": "#7c6f64",
      "separator": "#3c3836"
    },
    "sources": [
      {
        "url": "https://raw.githubusercontent.com/shikijs/textmate-grammars-themes/8f1828ebccc57930cf0adde9b35ae929584fe191/packages/tm-themes/themes/gruvbox-light-medium.json",
        "commit": "8f1828ebccc57930cf0adde9b35ae929584fe191",
        "sha256": "0fee7e7311f0c1c7b15d01cdb327b9651f7220b1702a3bdfcf9b1ead55752d5b"
      }
    ],
    "spdx": "MIT",
    "notices": [
      "theme-notices/gruvbox.txt",
      "theme-notices/tm-themes.txt"
    ],
    "modifications": [
      "앱 화면 muted: #928374 → #786b5f (글자 대비 4.5:1 조정)"
    ],
    "mapping": "원본의 SQL·Markdown TextMate scope 규칙 → Lezer tags; 앱 화면 색은 원본 팔레트에서 고른 자체 어댑터"
  }
] as const;
