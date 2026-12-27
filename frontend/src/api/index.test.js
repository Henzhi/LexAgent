import { afterEach, describe, expect, it, vi } from 'vitest'
import { resumeChat, streamChat } from './index'

const token = { type: 'token', seq: 1, content: '部分回答' }
const event = 'data: ' + JSON.stringify(token) + '\n\n'

function mockStream(body) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SSE 结束标记', () => {
  it.each(['', 'data: {"seq":2'])('收到完整事件后断流（尾部 %j），抛错以触发续流', async (tail) => {
    mockStream(event + tail)
    const stream = streamChat('问题', [], 's1', { requestId: 'req_1' })
    await expect(stream.next()).resolves.toEqual({ done: false, value: token })
    await expect(stream.next()).rejects.toThrow('中断')
  })

  it('收到 [DONE] 后正常结束', async () => {
    mockStream(event + 'data: [DONE]\n\n')
    const stream = streamChat('问题', [], 's1')
    await expect(stream.next()).resolves.toEqual({ done: false, value: token })
    await expect(stream.next()).resolves.toMatchObject({ done: true })
  })

  it('续流时只有 [DONE] 也能正常结束', async () => {
    mockStream('data: [DONE]\n\n')
    await expect(resumeChat('req_1', 1).next()).resolves.toMatchObject({ done: true })
  })
})
