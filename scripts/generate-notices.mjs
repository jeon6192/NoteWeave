// 앱에 들어가는 npm 패키지와 Rust crate의 라이선스 원문을 THIRD_PARTY_NOTICES.txt 하나로 모아.
// 사용: npm run notices (npm ci와 cargo fetch를 먼저 실행해 둬)
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const LICENSE_FILE = /^(?:licen[cs]e|copying|notice|copyright|unlicense)/i;
const TARGETS = ["aarch64-apple-darwin", "x86_64-apple-darwin"];
// 배포 파일에 라이선스 원문이 빠진 crate야. 각 원 저장소에서 가져온 원문을 실어.
const SUPPLIED = [[/^(?:objc2(?:-.+)?|block2|dispatch2)$/, "objc2-MIT.txt"], [/^alloc-stdlib$/, "alloc-stdlib-BSD-3-Clause.txt"]];
const suppliedFiles = name => SUPPLIED.filter(([pattern]) => pattern.test(name)).map(([, file]) => ({ name: file, text: readFileSync(join(root, "scripts/license-texts", file), "utf8").trim() }));
const licenseFiles = directory => readdirSync(directory, { withFileTypes: true })
  .filter(entry => entry.isFile() && LICENSE_FILE.test(entry.name) && !/\.(?:js|ts|rs|spdx)$/.test(entry.name))
  .map(entry => ({ name: entry.name, text: readFileSync(join(directory, entry.name), "utf8").replace(/\r\n/g, "\n").trim() }))
  .sort((a, b) => a.name.localeCompare(b.name, "en"));

const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).packages;
const items = [];
for (const [path, info] of Object.entries(lock)) {
  if (!path || info.dev || info.optional) continue;
  const manifest = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8"));
  const repository = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  items.push({ kind: "npm", name: path.replace(/^.*node_modules\//, ""), version: info.version, license: info.license ?? "UNKNOWN", source: repository ?? manifest.homepage ?? "", files: licenseFiles(join(root, path)) });
}
const crates = new Map();
for (const target of TARGETS) {
  const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", target, "--manifest-path", join(root, "src-tauri/Cargo.toml")], { maxBuffer: 1 << 28 }));
  const packages = new Map(metadata.packages.map(item => [item.id, item])), nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
  // 빌드할 때만 쓰는 crate는 앱에 들어가지 않아.
  const visit = id => {
    if (crates.has(id)) return;
    crates.set(id, packages.get(id));
    for (const dependency of nodes.get(id).deps) if (dependency.dep_kinds.some(({ kind }) => kind === null)) visit(dependency.pkg);
  };
  visit(metadata.resolve.root);
}
for (const item of crates.values()) {
  if (item.source === null) continue;
  items.push({ kind: "cargo", name: item.name, version: item.version, license: item.license ?? "UNKNOWN", source: item.repository ?? "", files: [...licenseFiles(dirname(item.manifest_path)), ...suppliedFiles(item.name)] });
}
items.sort((a, b) => a.kind.localeCompare(b.kind, "en") || a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en"));

// 같은 원문은 한 번만 싣고 번호로 가리켜.
const texts = new Map();
const numberOf = text => { if (!texts.has(text)) texts.set(text, texts.size + 1); return texts.get(text); };
// 같은 라이선스의 다른 부품에 실린 원문으로 채울 수 있으면 그 원문을 가리켜.
for (const item of items) if (!item.files.length && item.license === "MPL-2.0") item.files = items.find(other => other.license === "MPL-2.0" && other.files.length)?.files ?? [];
const missing = items.filter(item => !item.files.length);
const lines = [
  "NoteWeave — Third-party notices", "",
  "NoteWeave includes the open source software listed below. Each entry names its licence and the full texts that apply to it.",
  "Colour themes are listed separately in public/theme-notices.", "",
  "Components under MPL-2.0 are used without changes. Their source code is available at the address shown next to each one.", "",
  ...items.map(item => `- ${item.name} ${item.version} (${item.kind}) — ${item.license}${item.source ? ` — ${item.source.replace(/^git\+/, "")}` : ""} — ${item.files.length ? item.files.map(file => `[${numberOf(file.text)}]`).join(" ") : "licence text not included in the package"}`),
];
for (const [text, number] of texts) lines.push("", "=".repeat(80), `[${number}]`, "=".repeat(80), "", text);
writeFileSync(join(root, "THIRD_PARTY_NOTICES.txt"), `${lines.join("\n")}\n`);
console.log(`${items.length} components, ${texts.size} licence texts`);
for (const item of missing) console.log(`원문 없음: ${item.name} ${item.version} ${item.license} ${item.source}`);
if (items.some(item => item.license === "UNKNOWN")) { console.error("라이선스를 알 수 없는 부품이 있어"); process.exitCode = 1; }
