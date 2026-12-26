// DOM을 사용하지 않는 기존 표 직렬화야. editor에서 의미 변경 없이 추출했어.
// markdown·html은 링크와 서식을 살린 칸 내용이야. 없으면 text를 써.
export type TableCell = { text: string; markdown?: string; html?: string; header: boolean; rowspan: number; colspan: number; complex: boolean };
export type TableRow = { section: "thead" | "tbody" | "tfoot" | ""; cells: TableCell[] };

export function escapeHtmlText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const clampSpan = (n: number) => (Number.isFinite(n) && n >= 1 && n <= 1000 ? Math.trunc(n) : 1);

export function tableToSource(rows: TableRow[]): { source: string; kind: "gfm" | "html"; notices: string[] } {
  const notices: string[] = [];
  if (rows.length === 0) return { source: "", kind: "html", notices: ["빈 표라서 넣을 내용이 없어요"] };
  const spans = rows.some((r) => r.cells.some((c) => clampSpan(c.rowspan) > 1 || clampSpan(c.colspan) > 1));
  const complex = rows.some((r) => r.cells.some((c) => c.complex));
  const width = rows[0].cells.length;
  const rectangular = rows.every((r) => r.cells.length === width) && width > 0;
  const first = rows[0];
  const header = first.section === "thead" || first.cells.every((c) => c.header);
  if (complex) notices.push("셀 안 목록/표/이미지 같은 구조는 글자만 남겼어요");
  if (header && !spans && !complex && rectangular) {
    const cell = (c: TableCell) => c.markdown ?? c.text.replace(/\|/g, "\\|").replace(/\n/g, "<br>");
    if (rows.some((r) => r.cells.some((c) => c.text.includes("\n")))) notices.push("셀 안 줄바꿈은 <br>로 적었어요");
    const line = (r: TableRow) => `| ${r.cells.map(cell).join(" | ")} |`;
    const out = [line(first), `| ${first.cells.map(() => "---").join(" | ")} |`, ...rows.slice(1).map(line)];
    return { source: out.join("\n"), kind: "gfm", notices };
  }
  const reasons: string[] = [];
  if (!header) reasons.push("헤더 행이 없어요");
  if (spans) reasons.push("병합 셀(rowspan/colspan)이 있어요");
  if (!rectangular && !spans) reasons.push("행마다 셀 수가 달라요");
  if (complex) reasons.push("셀 안 구조가 있어요");
  notices.push(`${reasons.join(", ")} 원문에 HTML 표로 보존했어요(첫 행을 헤더로 바꾸지 않았어요)`);
  const out: string[] = ["<table>"];
  let open = "";
  for (const r of rows) {
    if (r.section !== open) {
      if (open) out.push(`</${open}>`);
      if (r.section) out.push(`<${r.section}>`);
      open = r.section;
    }
    const cells = r.cells.map((c) => {
      const tag = c.header ? "th" : "td";
      const rs = clampSpan(c.rowspan);
      const cs = clampSpan(c.colspan);
      const attrs = (rs > 1 ? ` rowspan="${rs}"` : "") + (cs > 1 ? ` colspan="${cs}"` : "");
      return `<${tag}${attrs}>${c.html ?? escapeHtmlText(c.text).replace(/\n/g, "<br>")}</${tag}>`;
    });
    out.push(`<tr>${cells.join("")}</tr>`);
  }
  if (open) out.push(`</${open}>`);
  out.push("</table>");
  return { source: out.join("\n"), kind: "html", notices };
}
