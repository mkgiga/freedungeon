import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

const ts: typeof import('typescript') =
    createRequire(new URL('../client/package.json', import.meta.url))('typescript')

const DIRECTIVE =
    /@ts-|eslint-|tslint:|prettier-ignore|@vite-ignore|webpackChunk|^\/\/\/\s*<reference|@license|@preserve|sourceMappingURL|@__PURE__|c8 ignore|istanbul|@jsx|use strict/

const dryRun = process.argv.includes('--dry-run')
const stripExportDocs = process.argv.includes('--all')

type Range = { pos: number; end: number }

function sourceFile(path: string, text: string) {
    return ts.createSourceFile(
        path,
        text,
        ts.ScriptTarget.Latest,
true,
        path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
}

function signature(sf: ts.SourceFile): string[] {
    const out: string[] = []
    let jsxText = ''
    const flush = () => {
        const t = jsxText.replace(/\s+/g, ' ').trim()
        if (t) out.push(`jsx:${t}`)
        jsxText = ''
    }
    const visit = (node: ts.Node) => {
        if (node.kind === ts.SyntaxKind.JsxText) {
            jsxText += (node as ts.JsxText).text
            return
        }
        if (ts.isJsxExpression(node) && !node.expression) return
        flush()
        out.push(String(node.kind))
        if (node.getChildCount(sf) === 0) out.push(node.getText(sf))
        node.forEachChild(visit)
    }
    sf.forEachChild(visit)
    flush()
    return out
}

function exportedDocRanges(sf: ts.SourceFile, text: string): Set<string> {
    const keep = new Set<string>()
    if (stripExportDocs) return keep

    const isExported = (node: ts.Node) =>
        ts.canHaveModifiers(node) &&
        ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)

    const visit = (node: ts.Node) => {
        if (isExported(node) || ts.isExportAssignment(node)) {
            for (const r of ts.getLeadingCommentRanges(text, node.pos) ?? []) {
                if (text.slice(r.pos, r.pos + 3) === '/**') keep.add(`${r.pos}:${r.end}`)
            }
        }
        node.forEachChild(visit)
    }
    sf.forEachChild(visit)
    return keep
}

function commentRanges(sf: ts.SourceFile, text: string, keep: Set<string>): Range[] {
    const found = new Map<string, Range>()

    const consider = (r: ts.CommentRange) => {
        const key = `${r.pos}:${r.end}`
        if (found.has(key) || keep.has(key)) return
        if (DIRECTIVE.test(text.slice(r.pos, r.end))) return
        found.set(key, { pos: r.pos, end: r.end })
    }

    const visit = (node: ts.Node) => {
        if (node.kind !== ts.SyntaxKind.JsxText) {
            for (const r of ts.getLeadingCommentRanges(text, node.pos) ?? []) consider(r)
            for (const r of ts.getTrailingCommentRanges(text, node.end) ?? []) consider(r)
        }
        if (ts.isJsxExpression(node) && !node.expression) {
            found.set(`jsx:${node.pos}`, { pos: node.getStart(sf), end: node.end })
        }
        node.forEachChild(visit)
    }
    sf.forEachChild(visit)

    return [...found.values()].sort((a, b) => a.pos - b.pos)
}

function widenToWholeLines(text: string, r: Range): Range {
    let { pos, end } = r

    let lineStart = pos
    while (lineStart > 0 && text[lineStart - 1] !== '\n') lineStart--
    const before = text.slice(lineStart, pos)

    let after = end
    while (after < text.length && (text[after] === ' ' || text[after] === '\t')) after++

    if (/^\s*$/.test(before) && (after >= text.length || text[after] === '\n' || text[after] === '\r')) {
        pos = lineStart
        end = after
        if (text[end] === '\r') end++
        if (text[end] === '\n') end++
    } else {
        while (pos > lineStart && (text[pos - 1] === ' ' || text[pos - 1] === '\t')) pos--
        end = after
    }
    return { pos, end }
}

function merge(ranges: Range[]): Range[] {
    const out: Range[] = []
    for (const r of ranges) {
        const last = out[out.length - 1]
        if (last && r.pos <= last.end) last.end = Math.max(last.end, r.end)
        else out.push({ ...r })
    }
    return out
}

function strip(path: string, text: string): { next: string; removed: number } | null {
    const sf = sourceFile(path, text)
    const ranges = commentRanges(sf, text, exportedDocRanges(sf, text))
    if (ranges.length === 0) return null

    const widened = merge(ranges.map(r => widenToWholeLines(text, r)))

    let next = text
    for (let i = widened.length - 1; i >= 0; i--) {
        next = next.slice(0, widened[i]!.pos) + next.slice(widened[i]!.end)
    }
    next = next.replace(/(\r?\n)[ \t]*\r?\n([ \t]*\r?\n)+/g, '$1$1')

    return { next, removed: ranges.length }
}

const files = execFileSync('git', ['ls-files', '*.ts', '*.tsx'], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .filter(f => f && !f.includes('node_modules') && !f.endsWith('.gen.ts'))

let changed = 0
let removed = 0
let before = 0
let after = 0
const skipped: string[] = []

for (const path of files) {
    const text = readFileSync(path, 'utf8')
    const result = strip(path, text)
    if (!result) continue

    const a = signature(sourceFile(path, text))
    const b = signature(sourceFile(path, result.next))
    if (a.length !== b.length || a.some((v, i) => v !== b[i])) {
        skipped.push(path)
        continue
    }

    changed++
    removed += result.removed
    before += text.length
    after += result.next.length
    if (!dryRun) writeFileSync(path, result.next)
}

const mode = dryRun ? 'would remove' : 'removed'
console.log(`${mode} ${removed} comments across ${changed} of ${files.length} files`)
console.log(`${(before / 1024).toFixed(0)}kb -> ${(after / 1024).toFixed(0)}kb (-${(100 - (after / before) * 100).toFixed(1)}%)`)
if (skipped.length) {
    console.log(`\nskipped ${skipped.length} — AST changed, left untouched:`)
    for (const f of skipped) console.log(`  ${f}`)
}
