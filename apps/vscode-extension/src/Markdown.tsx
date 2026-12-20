function inline(line: string) {
  return line
    .split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*)/g)
    .map((s, i) =>
      i % 2 === 0 ? (
        s
      ) : s.startsWith("*") ? (
        <strong key={i}>{s.slice(2, -2)}</strong>
      ) : (
        <code key={i}>{s.slice(1, -1)}</code>
      ),
    );
}
export function Markdown({ text }: { text: string }) {
  return (
    <>
      {text.split(/^[ \t]*\x60\x60\x60[ \t]*/m).map((part, i) => {
        if (i % 2) {
          const start = part.indexOf("\n");
          return (
            <section className="snippet" key={i}>
              <small>
                {start < 0 ? "code" : part.slice(0, start) || "code"}
              </small>
              <pre tabIndex={0}>
                <code>{start < 0 ? part : part.slice(start + 1)}</code>
              </pre>
            </section>
          );
        }
        return part.split("\n").map((line, j) => {
          const key = i + "-" + j;
          if (/^#{1,6} /.test(line))
            return <h3 key={key}>{inline(line.replace(/^#+ /, ""))}</h3>;
          if (/^[-*] /.test(line))
            return <div key={key}>• {inline(line.slice(2))}</div>;
          return line ? (
            <div className="line" key={key}>
              {inline(line)}
            </div>
          ) : (
            <div className="gap" key={key} />
          );
        });
      })}
    </>
  );
}
