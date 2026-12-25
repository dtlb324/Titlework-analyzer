// Shared synthesis prompt text. The server and the page both load this file,
// so it has no imports or exports.
globalThis.TitleSynthesisText = (() => {
  const SEGMENT_HEADING = /^(?:Segment \d+|Merged) \(Documents /;

  function documentHeading(item, index) {
    if (!item.docNumber && SEGMENT_HEADING.test(item.filename)) return `### ${item.filename}`;
    return `### Document ${item.docNumber || index + 1}: ${item.filename}`;
  }

  function buildAbstractInput(abstracts, tract, ctx, preamble) {
    let input = `${preamble}\n\n`;
    if (tract) input += `**Subject Tract:** ${tract}\n\n`;
    if (ctx) input += `**Additional Context:** ${ctx}\n\n`;
    input += '---\n\n';
    abstracts.forEach((d, i) => {
      input += `${documentHeading(d, i)}\n\n${d.abstract}\n\n---\n\n`;
    });
    return input;
  }

  function splitLabel(docs, offset) {
    const range = item => (item.docNumber ? [item.docNumber, item.docNumber] : item.filename.match(/\(Documents (\d+)-(\d+)\)$/)?.slice(1));
    const [first, last] = [range(docs[0]), range(docs[docs.length - 1])];
    return first && last
      ? `Merged (Documents ${first[0]}-${last[1]})`
      : `Documents ${offset + 1}-${offset + docs.length} partial synthesis`;
  }

  function followupLimitations(result, envelopeBytes) {
    const names = [...new Set((result?.failedDocuments || []).map(d => d?.filename || d?.originalFilename || d?.name).filter(Boolean))];
    const lines = [
      ...(names.length ? [`Documents not reflected in this opinion: ${names.join(', ')}.`] : []),
      ...(result?.warnings || []).map(String).filter(w => !w.startsWith('synthesis_driver:')),
    ];
    // Long lists must not crowd the opinion out of the request.
    const budget = Math.min(20_000, Math.floor(envelopeBytes / 10));
    const kept = [];
    let used = 0;
    for (const line of lines) {
      if (used + line.length > budget) {
        kept.push(`${line.slice(0, Math.max(0, budget - used))}… (list cut short; the opinion page shows every limit)`);
        break;
      }
      kept.push(line);
      used += line.length;
    }
    return kept.length
      ? `## Known Limits Of This Opinion\n\n${kept.map(line => `- ${line}`).join('\n')}\n\nSay so when one of these limits affects the answer.\n\n`
      : '';
  }

  return { documentHeading, buildAbstractInput, splitLabel, followupLimitations };
})();
