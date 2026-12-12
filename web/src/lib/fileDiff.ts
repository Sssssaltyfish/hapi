import { diffLines, parsePatch } from 'diff'

type DiffSection = {
    oldStart: number
    newStart: number
    lines: string[]
}

export type DiffContent = {
    sections: DiffSection[]
    additions: number
    deletions: number
    lineNumberWidth: number
    summary: string
}

function splitDiffLines(text: string): string[] {
    if (text.length === 0) return []
    const lines = text.split('\n')
    if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop()
    }
    return lines
}

function buildDiffContent(sections: DiffSection[], maxLineNumber: number, summary?: string): DiffContent {
    let additions = 0
    let deletions = 0
    for (const section of sections) {
        for (const line of section.lines) {
            if (line[0] === '+') additions += 1
            if (line[0] === '-') deletions += 1
        }
    }
    return {
        sections,
        additions,
        deletions,
        lineNumberWidth: Math.max(String(maxLineNumber).length, 2),
        summary: summary ?? `+${additions} / -${deletions}`,
    }
}

export function diffFromText(oldString: string, newString: string): DiffContent {
    const oldLines = splitDiffLines(oldString).length
    const newLines = splitDiffLines(newString).length
    const lines = diffLines(oldString, newString).flatMap((part) => {
        const prefix = part.added ? '+' : part.removed ? '-' : ' '
        return splitDiffLines(part.value).map((line) => prefix + line)
    })
    return buildDiffContent(
        [{ oldStart: 1, newStart: 1, lines }],
        Math.max(oldLines, newLines),
        `${oldLines.toLocaleString()} → ${newLines.toLocaleString()} lines`,
    )
}

export function parseFileDiffs(patch: string) {
    try {
        const files = parsePatch(patch)
        if (!files.length || files.some(file => !file.hunks.length)) return []
        return files.map(({ oldFileName, newFileName, hunks }) => {
            const maxLineNumber = hunks.reduce((max, hunk) => Math.max(
                max, hunk.oldStart + hunk.oldLines - 1, hunk.newStart + hunk.newLines - 1,
            ), 0)
            return { oldFileName, newFileName, diff: buildDiffContent(hunks, maxLineNumber) }
        })
    } catch {
        return []
    }
}

export function diffFromPatch(patch: string): DiffContent | null {
    const files = parseFileDiffs(patch)
    return files.length === 1 ? files[0].diff : null
}
