// Diagrams: ```mermaid code blocks render as Mermaid diagrams. Mermaid downloads only when a note has one.

let next = 0;

export default function setup(sink) {
  sink.codeBlock('mermaid', async (source, el, { dark }) => {
    const { default: mermaid } = await import('mermaid');
    // "strict": no scripts or click handlers from the diagram text. On a mistake in it the block shows the error;
    // Mermaid's own error picture would be left at the bottom of the page.
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: dark ? 'dark' : 'default', fontFamily: 'inherit' });
    const { svg } = await mermaid.render(`sink-mermaid-${next++}`, source);
    el.innerHTML = svg;
  });
  sink.command({
    id: 'mermaid',
    name: 'Diagram',
    icon: 'account_tree',
    run: (ctx) => ctx.insert('```mermaid\nflowchart LR\n  Idea --> Note --> Done\n```\n'),
  });
}
