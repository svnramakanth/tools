import React, { useMemo } from 'react';

function citationTooltipText(source) {
  const title = String(source?.title || source?.sourceId || '').trim();
  const excerpt = String(source?.excerpt || '').replace(/\s+/gu, ' ').trim();
  const snippet = excerpt.length > 140 ? `${excerpt.slice(0, 137)}…` : excerpt;
  return snippet ? `${title}\n${snippet}` : title;
}

function InlineText({ content, sources, onSource, interactive = true }) {
  const byNumber = useMemo(
    () => new Map((sources || []).map((source) => [Number(source.citationNumber), source])),
    [sources],
  );
  return String(content || '').split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[\d+\]|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))/gu).map((part, index) => {
    if (!part) return null;
    if (/^`[^`\n]+`$/u.test(part)) return <code key={index}>{part.slice(1, -1)}</code>;
    const match = part.match(/^\[(\d+)\]$/u);
    if (match) {
      const source = byNumber.get(Number(match[1]));
      if (!source) return part;
      const tip = citationTooltipText(source);
      const shortTitle = String(source.title || source.sourceId || '').slice(0, 88);
      const shortSnippet = String(source.excerpt || '').replace(/\s+/gu, ' ').trim().slice(0, 130);
      return <span key={index} className="gpt-citation-wrap">
        <button
          type="button"
          className={`gpt-citation${interactive ? '' : ' preview'}`}
          title={tip}
          onClick={interactive ? (event) => { event.currentTarget.blur(); onSource(source); } : undefined}
          disabled={!interactive}
        >
          {part}
        </button>
        <span className="gpt-citation-tooltip" role="tooltip">
          <strong>[{source.citationNumber}] {shortTitle}</strong>
          {shortSnippet ? <small>{shortSnippet}{String(source.excerpt || '').length > 130 ? '…' : ''}</small> : null}
        </span>
      </span>;
    }
    if (/^\*\*[^*\n]+\*\*$/u.test(part)) {
      return <strong key={index}><InlineText content={part.slice(2, -2)} sources={sources} onSource={onSource} interactive={interactive} /></strong>;
    }
    if (/^\*[^*\n]+\*$/u.test(part)) {
      return <em key={index}><InlineText content={part.slice(1, -1)} sources={sources} onSource={onSource} interactive={interactive} /></em>;
    }
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/u);
    if (link) return <a key={index} href={link[2]} target="_blank" rel="noreferrer">{link[1]}</a>;
    return <React.Fragment key={index}>{part}</React.Fragment>;
  });
}

export function MarkdownContent({ content, sources, onSource, streaming = false }) {
  const lines = String(content || '').replace(/\r\n?/gu, '\n').split('\n');
  const blocks = [];
  const inline = (value, key) => <InlineText key={key} content={value} sources={sources} onSource={onSource} interactive={!streaming} />;
  const isTableSeparator = (value) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/u.test(value);
  const cells = (value) => value.trim().replace(/^\||(?<!\\)\|$/gu, '').split(/(?<!\\)\|/gu).map((cell) => cell.replace(/\\\|/gu, '|').trim());
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    if (line.trim().startsWith('```')) {
      const language = line.trim().slice(3).trim();
      const code = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith('```')) code.push(lines[index++]);
      index += 1;
      blocks.push(<pre key={`code-${index}`}><code data-language={language || undefined}>{code.join('\n')}</code></pre>);
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(line)) {
      blocks.push(<hr key={`hr-${index}`} />);
      index += 1;
      continue;
    }
    if (line.includes('|') && isTableSeparator(lines[index + 1] || '')) {
      const header = cells(line); index += 2;
      const rows = [];
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) rows.push(cells(lines[index++]));
      blocks.push(<div className="gpt-table-wrap" key={`table-${index}`}><table><thead><tr>{header.map((cell, cellIndex) => <th key={cellIndex}>{inline(cell, cellIndex)}</th>)}</tr></thead><tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{inline(cell, cellIndex)}</td>)}</tr>)}</tbody></table></div>);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/u);
    if (heading) {
      const Heading = `h${Math.min(6, heading[1].length + 2)}`;
      blocks.push(<Heading key={`heading-${index}`}>{inline(heading[2], index)}</Heading>); index += 1; continue;
    }
    if (/^\s*[-*]\s+/u.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*[-*]\s+/u.test(lines[index])) items.push(lines[index++].replace(/^\s*[-*]\s+/u, ''));
      blocks.push(<ul key={`list-${index}`}>{items.map((item, itemIndex) => <li key={itemIndex}>{inline(item, itemIndex)}</li>)}</ul>); continue;
    }
    if (/^\s*\d+[.)]\s+/u.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*\d+[.)]\s+/u.test(lines[index])) items.push(lines[index++].replace(/^\s*\d+[.)]\s+/u, ''));
      blocks.push(<ol key={`ordered-${index}`}>{items.map((item, itemIndex) => <li key={itemIndex}>{inline(item, itemIndex)}</li>)}</ol>); continue;
    }
    if (/^>\s?/u.test(line)) {
      const quote = [];
      while (index < lines.length && /^>\s?/u.test(lines[index])) quote.push(lines[index++].replace(/^>\s?/u, ''));
      blocks.push(<blockquote key={`quote-${index}`}>{inline(quote.join('\n'), index)}</blockquote>); continue;
    }
    const paragraph = [line]; index += 1;
    while (index < lines.length && lines[index].trim() && !/^(#{1,6})\s+|^\s*[-*]\s+|^\s*\d+[.)]\s+|^>|^```|^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(lines[index]) && !(lines[index].includes('|') && isTableSeparator(lines[index + 1] || ''))) paragraph.push(lines[index++]);
    blocks.push(<p key={`paragraph-${index}`}>{inline(paragraph.join('\n'), index)}</p>);
  }
  return <>{blocks}{streaming ? <span className="gpt-stream-cursor" aria-hidden="true">▍</span> : null}</>;
}
