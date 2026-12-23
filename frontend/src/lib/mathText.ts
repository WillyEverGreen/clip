// ── Math normalization helper (handles LaTeX exports from ChatGPT/Claude/Obsidian) ──
/**
 * Code must reach the reader exactly as written: only the text between code blocks and `inline code` is
 * searched for math. (A JSON array inside a code block looks just like a bracketed equation.)
 */
export function normalizeMathAndText(text: string): string {
  if (!text) return ''
  const out: string[] = []
  let prose: string[] = []
  const flush = () => {
    if (prose.length) out.push(normalizeProse(prose.join('\n')))
    prose = []
  }
  let code: string[] | null = null
  let fence = ''
  for (const line of text.split(/\r?\n/)) {
    if (code) {
      code.push(line)
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1]
      if (close && close[0] === fence[0] && close.length >= fence.length) {
        out.push(code.join('\n'))
        code = null
      }
      continue
    }
    const open = /^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s?)*(`{3,}(?!.*`)|~{3,})/.exec(line)?.[1]
    if (open) {
      flush()
      fence = open
      code = [line]
    } else {
      prose.push(line)
    }
  }
  flush()
  if (code) out.push(code.join('\n'))
  return out.join('\n')
}

function normalizeProse(source: string): string {
  // Set `inline code` aside while the rest is searched (private-use characters mark its place)
  const spans: string[] = []
  const text = source.replace(/(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g, (m) => `\ue000${spans.push(m) - 1}\ue001`)
  return normalizeMath(text).replace(/\ue000(\d+)\ue001/g, (m, i) => spans[Number(i)] ?? m)
}

function normalizeMath(text: string): string {

  // STEP 1: Convert multi-line $$ ... $$ to single line (preserving \\ and spaces)
  // This prevents breaks:true from inserting <br> tags inside math
  // Replace newlines with spaces, preserving LaTeX commands like \\ for matrices
  let res = text.replace(/\$\$\s*\n([\s\S]+?)\n\s*\$\$/g, (_, mathContent) => {
    // Replace newlines with spaces, but keep everything else intact
    // This preserves \\ for matrix line breaks
    const singleLine = mathContent.replace(/\r?\n/g, ' ').trim()
    // Add blank lines before and after to ensure block-level treatment
    return `\n\n$$${singleLine}$$\n\n`
  })

  // STEP 2: Convert standard LaTeX \[ ... \] to $$ ... $$ (but NOT escaped \[ \])
  // Only convert if NOT preceded by backslash escape
  res = res.replace(/(?<!\\)\\\[([\s\S]*?)\\\]/g, (_, m) => `\n\n$$${m.trim()}$$\n\n`)

  // STEP 3: Convert standard LaTeX \( ... \) to $ ... $
  res = res.replace(/\\\(([\s\S]*?)\\\)/g, (_, m) => `$${m.trim()}$`)

  // STEP 4: Handle escaped \[ and \] - convert to literal brackets (fixes Issue #10)
  res = res.replace(/\\\\\[/g, '[').replace(/\\\\\]/g, ']')

  // STEP 5: Line-by-line bracket matcher for [ \n math \n ] (matrices, equations)
  const lines = res.split(/\r?\n/)
  const result: string[] = []
  let inBracketMath = false
  let bracketBuffer: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!inBracketMath && trimmed === '[') {
      inBracketMath = true
      bracketBuffer = []
      continue
    }

    if (inBracketMath && trimmed === ']') {
      inBracketMath = false
      const mathContent = bracketBuffer.join('\n').trim()
      // If it contains LaTeX commands or equation symbols, wrap in $$ ... $$
      if (
        mathContent.includes('\\') ||
        mathContent.includes('=') ||
        mathContent.includes('+') ||
        mathContent.includes('-') ||
        mathContent.includes('*') ||
        mathContent.includes('^')
      ) {
        result.push(`\n$$${mathContent}$$\n`)
      } else {
        result.push('[')
        result.push(...bracketBuffer)
        result.push(']')
      }
      bracketBuffer = []
      continue
    }

    if (inBracketMath) {
      bracketBuffer.push(line)
    } else {
      result.push(line)
    }
  }

  if (inBracketMath) {
    result.push('[')
    result.push(...bracketBuffer)
  }

  return result.join('\n')
}
