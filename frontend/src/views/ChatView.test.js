import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRenderer, ssrContextKey } from 'vue'
import { createPinia } from 'pinia'
import { useChatStore } from '../stores/chat'
import { listConversations, loadHistory, saveSession } from '../api'
import ChatView from './ChatView.vue'

vi.mock('vue-router', () => ({ useRouter: () => ({}) }))
vi.mock('../stores/auth', () => ({ useAuthStore: () => ({ isAuthenticated: true }) }))
vi.mock('../api', async (importOriginal) => ({
  ...await importOriginal(),
  listConversations: vi.fn(async () => []),
  loadHistory: vi.fn(async () => ({ history: [] })),
  saveSession: vi.fn(async () => ({ ok: true })),
}))

// 跑真实的 setup、生命周期和 SSE 解析，跳过 DOM 渲染。所有请求只读内存数据。
const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} })
let app, chat, view

beforeEach(async () => {
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} })
  vi.stubGlobal('localStorage', { getItem: () => null })
  vi.stubGlobal('requestAnimationFrame', (cb) => cb())
  vi.stubGlobal('fetch', vi.fn())
  app = renderer.createApp({
    setup() {
      chat = useChatStore()
      view = ChatView.setup({}, { expose() {} })
      return () => null
    },
  })
  app.use(createPinia())
  app.provide(ssrContextKey, {})
  app.mount({})
  await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledOnce())
})

afterEach(() => {
  app.unmount()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('聊天视图续流', () => {
  it('断流后用同一请求的游标续传，只保存一次完整回答', async () => {
    fetch.mockResolvedValueOnce(new Response('data: {"type":"token","seq":1,"content":"前"}\n\n'))
      .mockResolvedValueOnce(new Response('data: {"type":"token","seq":2,"content":"后"}\n\ndata: [DONE]\n\n'))
    await view.handleSend('问题')
    const requestId = JSON.parse(fetch.mock.calls[0][1].body).request_id
    expect(fetch.mock.calls[1][0]).toBe(`/api/chat/stream/resume?request_id=${requestId}&after_seq=1`)
    expect(saveSession).toHaveBeenCalledTimes(2) // 一次提问、一次回答
    expect(saveSession).toHaveBeenLastCalledWith(chat.sessionId, [
      expect.objectContaining({ role: 'assistant', content: '前后' }),
    ], 'append')
    expect(chat.sending).toBe(false)
  })

  it('快速切换会话后，旧会话的历史响应不能覆盖新会话', async () => {
    const slow = Promise.withResolvers()
    loadHistory.mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce({ history: [{ role: 'user', content: '乙' }] })
    const first = view.handleSelect('A')
    await view.handleSelect('B')
    slow.resolve({ history: [{ role: 'user', content: '甲' }] })
    await first
    expect(chat.sessionId).toBe('B')
    expect(chat.messages).toEqual([{ role: 'user', content: '乙' }])
  })

  it('服务端明确报错时展示原因，不重连也不把半截回答当作成功结果保存', async () => {
    fetch.mockResolvedValueOnce(new Response(
      'data: {"type":"token","seq":1,"content":"部分"}\n\n' +
      'data: {"type":"error","content":"处理失败，请稍后重试"}\n\ndata: [DONE]\n\n',
    ))
    await view.handleSend('问题')
    expect(fetch).toHaveBeenCalledOnce()
    expect(saveSession).toHaveBeenCalledOnce()
    expect(chat.messages.at(-1).content).toContain('处理失败，请稍后重试')
    expect(chat.sending).toBe(false)

    fetch.mockResolvedValueOnce(new Response('data: {"type":"token","seq":1,"content":"完整"}\n\ndata: [DONE]\n\n'))
    await view.handleSend('追问')
    expect(JSON.parse(fetch.mock.calls[1][1].body).history).toEqual([{ role: 'user', content: '问题' }])
    expect(saveSession.mock.calls[1][1]).toEqual([{ role: 'user', content: '追问' }])
  })

  it('前一次提问还在刷新列表时发送新问题，两个请求使用独立的 ID 和停止信号', async () => {
    const slow = Promise.withResolvers()
    listConversations.mockReturnValueOnce(slow.promise)
    const first = view.handleSend('甲')
    await vi.waitFor(() => expect(listConversations).toHaveBeenCalledTimes(2))
    await view.handleSelect('B')
    const reply = Promise.withResolvers()
    fetch.mockReturnValueOnce(reply.promise)
      .mockResolvedValueOnce(new Response('data: [DONE]\n\n'))
    const second = view.handleSend('乙')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    slow.resolve([])
    await first
    const [b, a] = fetch.mock.calls.map(([, opts]) => opts)
    expect(JSON.parse(a.body).request_id).not.toBe(JSON.parse(b.body).request_id)
    expect(a.signal).not.toBe(b.signal)
    expect(chat.activeStream.sid).toBe('B')
    expect(chat.sending).toBe(true)
    reply.resolve(new Response('data: [DONE]\n\n'))
    await second
  })

  it('切回正在生成的会话后仍可停止原来的请求', async () => {
    const sid = chat.sessionId
    fetch.mockImplementationOnce((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason))
    })).mockResolvedValueOnce(new Response())
    const running = view.handleSend('问题')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    const { request_id } = JSON.parse(fetch.mock.calls[0][1].body)
    await view.handleSelect('B')
    await view.handleSelect(sid)
    view.stopGeneration()
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
    expect(fetch).toHaveBeenLastCalledWith('/api/chat/cancel', expect.objectContaining({
      body: JSON.stringify({ request_id }),
    }))
    await running
    expect(chat.sending).toBe(false)
    expect(chat.activeStream).toBeNull()
  })
})
