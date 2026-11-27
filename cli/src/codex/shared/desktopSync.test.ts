import { describe, expect, it, vi } from 'vitest'
import { syncLoadedRoots } from './desktopSync'
import { AttachedIneligibleThreadError } from './attached'

describe('desktop native enrollment', () => {
    it('enrolls each loaded root once, including after unloading and reopening', async () => {
        const settled = new Set<string>()
        const retry = new Map<string, number>()
        const enroll = vi.fn(async () => {})
        const report = vi.fn()
        await syncLoadedRoots(new Set(['a']), settled, retry, enroll, report)
        await syncLoadedRoots(new Set(['a', 'b']), settled, retry, enroll, report)
        await syncLoadedRoots(new Set(['b']), settled, retry, enroll, report)
        await syncLoadedRoots(new Set(['a', 'b']), settled, retry, enroll, report)
        expect(enroll.mock.calls).toEqual([['a'], ['b'], ['a']])
        expect(report).not.toHaveBeenCalled()
    })

    it('skips children and retries transient enrollment failures independently', async () => {
        const settled = new Set<string>()
        const retry = new Map<string, number>()
        const loaded = new Set(['child', 'root', 'other'])
        const enroll = vi.fn(async (id: string) => {
            if (id === 'child') throw new AttachedIneligibleThreadError()
            if (id === 'root') throw new Error('Hub unavailable')
        })
        const report = vi.fn()
        await syncLoadedRoots(loaded, settled, retry, enroll, report)
        await syncLoadedRoots(loaded, settled, retry, enroll, report)
        expect(enroll).toHaveBeenCalledTimes(3)
        expect(settled).toEqual(new Set(['child', 'other']))
        expect(report).toHaveBeenCalledWith('Hub unavailable')
        retry.set('root', 0)
        await syncLoadedRoots(loaded, settled, retry, enroll, report)
        expect(enroll).toHaveBeenCalledTimes(4)
        expect(enroll).toHaveBeenLastCalledWith('root')
    })
})
