import { NextRequest } from 'next/server'
import { afterEach, expect, it, vi } from 'vitest'
import { epayV1Signature } from './integrations/signatures'
import { createPayment, type PaymentOrder } from './integrations/payments'
import { integration } from './integrations/config'
import { acceptPayment } from './services'
import { GET } from '../app/api/payments/notify/[provider]/[revision]/route'

vi.mock('./config', async (original) => ({
  ...(await original<typeof import('./config')>()),
  demo: false,
  appUrl: 'https://shop.example',
}))
vi.mock('./integrations/config', async (original) => ({
  ...(await original<typeof import('./integrations/config')>()),
  integration: vi.fn(),
}))
vi.mock('./services', () => ({ acceptPayment: vi.fn() }))

const config = {
  id: 'cfg_' + 'a'.repeat(32),
  url: 'https://pay.example',
  pid: '123',
  key: 'x'.repeat(32),
  fenPerUsdt: '720',
}
const notify = 'https://shop.example/api/payments/notify/stapleport/collect'
const id = 'o_' + 'b'.repeat(30)
const trade = 'c'.repeat(32)
const paid = {
  pid: config.pid,
  type: 'usdt',
  name: id,
  out_trade_no: id,
  trade_no: trade,
  money: '1.01',
  param: config.id + '.721',
  trade_status: 'TRADE_SUCCESS',
}
const verified = {
  ...paid,
  code: 1,
  status: 1,
  pid: 123,
  currency: 'USDT',
  network: 'bsc',
  collect_status: 'paid',
}

function callback(changes = {}, suffix = '', revision = config) {
  vi.mocked(integration).mockResolvedValue(revision)
  const fields = { ...paid, ...changes }
  const params = new URLSearchParams({
    sign: epayV1Signature(fields, config.key),
    sign_type: 'MD5',
    ...fields,
  })
  return GET(new NextRequest(notify + '?' + params + suffix), {
    params: Promise.resolve({ provider: 'stapleport', revision: 'collect' }),
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('quotes only the unpaid CNY portion, rounding up to token cents and restricting the checkout origin', async () => {
  const payurl = config.url + '/pay/' + 'd'.repeat(32)
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ code: 1, trade_no: trade, payurl }))
    .mockResolvedValueOnce(
      Response.json({
        code: 1,
        trade_no: trade,
        payurl: 'https://other.example/pay/' + 'd'.repeat(32),
      }),
    )
  vi.stubGlobal('fetch', fetcher)
  const order = { provider: 'stapleport', id, amount: 1100, externalAmount: 721 } as PaymentOrder
  const create = () => createPayment(order, '192.0.2.1', undefined, config)
  expect(await create()).toEqual({ paymentId: trade, paymentUrl: payurl })
  const [url, options] = fetcher.mock.calls[0]
  expect(url).toBe(config.url + '/mapi.php')
  const body = Object.fromEntries(options.body)
  expect(body).not.toHaveProperty('collect_until')
  expect(body).toMatchObject({
    type: 'usdt',
    money: '1.01',
    out_trade_no: id,
    param: paid.param,
    notify_url: notify,
    sign: epayV1Signature(body, config.key),
  })
  await expect(create()).rejects.toThrow('收款信息')
})

it('signs native test orders and keeps even signed production callbacks from settling them', async () => {
  const sandbox = { ...config, network: 'sp-testnet' }
  const payurl = config.url + '/pay/' + 'd'.repeat(32)
  const fetcher = vi.fn().mockResolvedValue(Response.json({ code: 1, trade_no: trade, payurl }))
  vi.stubGlobal('fetch', fetcher)
  const order = { provider: 'stapleport', id, amount: 721, externalAmount: 721 } as PaymentOrder
  await createPayment(order, '', undefined, sandbox)
  const body = Object.fromEntries(fetcher.mock.calls[0][1].body)
  expect(body).toMatchObject({
    type: 'usdsp',
    money: '1.01',
    sign: epayV1Signature(body, config.key),
  })
  await expect(
    createPayment(order, '', undefined, { ...config, network: 'other' }),
  ).rejects.toThrow('收款网络')
  for (const type of ['usdt', 'usdsp'])
    expect((await callback({ type }, '', sandbox)).ok).toBe(false)
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(acceptPayment).not.toHaveBeenCalled()
})

it('loads the original revision and queries both order IDs before passing CNY fen to settlement', async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json(verified))
  vi.stubGlobal('fetch', fetcher)
  expect(await (await callback()).text()).toBe('success')
  expect(integration).toHaveBeenCalledWith('stapleport', config.id)
  const [url, opts] = fetcher.mock.calls[0]
  expect(url).toBe(config.url + '/api.php')
  expect(opts).toMatchObject({ method: 'POST', redirect: 'error' })
  const body = Object.fromEntries(opts.body)
  expect(body).toEqual({
    act: 'order',
    pid: config.pid,
    out_trade_no: id,
    trade_no: trade,
    sign_type: 'MD5',
    sign: epayV1Signature(body, config.key),
  })
  expect(acceptPayment).toHaveBeenCalledWith('stapleport', config.id, {
    orderId: id,
    transactionId: trade,
    amount: 721,
    paid: true,
    channel: 'crypto',
  })
})

it('rejects forged, duplicate, underpaid and sandbox callbacks before lookup', async () => {
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  for (const change of [
    { sign: 'invalid' },
    { money: '1.00' },
    { type: 'usdsp' },
    { pid: '99' },
    { param: 'invalid' },
    { trade_status: 'unpaid' },
  ])
    expect((await callback(change)).ok).toBe(false)
  expect((await callback({}, '&money=1.01')).ok).toBe(false)
  expect(fetcher).not.toHaveBeenCalled()
  expect(acceptPayment).not.toHaveBeenCalled()
})

it('does not acknowledge or credit on conflicting or unavailable gateway evidence', async () => {
  for (const change of [
    { network: 'sp-testnet' },
    { currency: 'USDSP' },
    { collect_status: 'pending' },
    { status: 0 },
    { money: '1.00' },
    { trade_no: 'other' },
    { out_trade_no: 'other' },
    { param: '' },
    { collect_until: '1' },
    { collect_until: 0 },
    { collect_until: 1.5 },
    null,
  ]) {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          change ? Response.json({ ...verified, ...change }) : new Response(null, { status: 503 }),
        ),
    )
    expect((await callback()).ok).toBe(false)
  }
  expect(acceptPayment).not.toHaveBeenCalled()
})
