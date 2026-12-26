<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="112" alt="NoteWeave icon">
</p>

<h1 align="center">NoteWeave</h1>

<p align="center">
  A macOS editor for notes, SQL, JSON, CSV and configuration files
</p>

<p align="center">
  <a href="https://github.com/jeon6192/NoteWeave/releases">Download</a> ·
  <a href="docs/user-guide.md">User guide (Korean)</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="README.md">한국어</a>
</p>

<p align="center">
  <a href="https://github.com/jeon6192/NoteWeave/actions/workflows/ci.yml"><img src="https://github.com/jeon6192/NoteWeave/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-28694d" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/macOS-15.7%2B-28694d" alt="macOS 15.7 or later">
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png">
  <img src="docs/images/hero-light.png" alt="Editing Markdown meeting notes in NoteWeave, with the note list on the left and tabs for several file types on top.">
</picture>

NoteWeave is an editor for the text files you open every day. There is no project or workspace to set up: open a file, edit it, and it is saved where it was, in the format it had.

> The app's interface is in Korean only for now.

## Features

- **A view for each format.** Reading view for Markdown, tree for JSON and JSON Lines, table for CSV and TSV. Syntax colors for SQL, YAML, XML, TOML, `.env` files and logs. Opens UTF-8 and CP949 (EUC-KR) files.
- **Editing aids built in.** Sixteen features people usually add as plug-ins, each with its own toggle: bracket pair colors, indent guides, folding, sticky headings, syntax problems with the reason next to the line, CSV column colors, log levels, color previews, and masking for `.env` values.
- **Careful saving.** The file on disk is checked again before every save, so changes made by another program are not overwritten. Unsaved edits are kept as separate recovery copies. Line endings, BOM and encoding stay as they were.
- **Notes in an ordinary folder.** Notes are Markdown or text files in `Documents/NoteWeave`. You can also import notes from the macOS Notes app as Markdown.
- **Eighteen themes.** Six light and twelve dark, including One Dark, Dracula, GitHub, Tokyo Night, Catppuccin, Nord, Gruvbox and Solarized.

![The same document in four themes](docs/images/themes.png)

From top left: GitHub Light, Dracula, Tokyo Night, Catppuccin Latte.

## Install

NoteWeave needs macOS 15.7 or later. It has been checked on Apple silicon; Intel Macs have not been tested yet.

1. Download the `.dmg` file from the [releases page](https://github.com/jeon6192/NoteWeave/releases).
2. Open it and move `NoteWeave.app` to your Applications folder.
3. If macOS blocks the first launch, go to **System Settings › Privacy & Security** and click **Open Anyway**.

Step 3 is needed because the app is not notarized by Apple yet. If you would rather check it yourself, build it from source.

## Build from source

You need [Node.js](https://nodejs.org) 22.22.2 or later (24.15 or later for version 24; versions 23 and 25 are not supported), [Rust](https://rustup.rs) 1.90 or later, and the Xcode command line tools.

```bash
git clone https://github.com/jeon6192/NoteWeave.git
cd NoteWeave
npm ci
npm run app:build
open src-tauri/target/release/bundle/macos
```

## Privacy

No accounts, no advertising, no analytics. The app does not connect to the network on its own, and saves documents only to the folders you choose. If you save to a synced folder such as iCloud Drive, that service may upload the file.

## Known limitations

- The interface is in Korean only.
- UTF-16 files cannot be opened.
- Tree and table views are read-only; edit values in the source view.
- The app does not run SQL or connect to databases.

## Documentation

These documents are in Korean.

| Document | Contents |
| --- | --- |
| [User guide](docs/user-guide.md) | Features, shortcuts, limits |
| [Privacy](docs/privacy.md) | Where data is stored, macOS permissions |
| [Architecture](docs/architecture.md) | Code layout, saving and recovery, security boundaries |
| [Contributing](CONTRIBUTING.md) | Development setup, tests, pull requests |
| [Releasing](docs/releasing.md) | Versioning and notarization |

## Contributing and security

Bug reports and pull requests are welcome in Korean or English. See [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). Licenses of bundled components are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt), and licenses of color themes are in [public/theme-notices](public/theme-notices).

This product includes software developed by the Colorsublime.com.

macOS, Finder and Apple Notes are trademarks of Apple Inc. This project is not affiliated with Apple or with the authors of the themes and tools named above.
