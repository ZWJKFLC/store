import { NextRequest } from 'next/server'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) {
    const url = new URL(process.env.TEST_DATABASE_URL)
    url.searchParams.set('schema', 'test_stapleport_' + crypto.randomUUID().replaceAll('-', ''))
    process.env.DATABASE_URL = url.toString()
  }
  process.env.APP_MODE = 'live'
  process.env.APP_URL = 'https://shop.example'
  process.env.MISEBAKO_ORIGIN = 'https://upstream.example'
  process.env.ENCRYPTION_KEY = 'ab'.repeat(32)
})

import { GET, POST } from '../app/api/payments/notify/[provider]/[revision]/route'
import { id } from './crypto'
import { userView } from './data'
import { prepareTestDatabase, cleanupTestDatabase } from './database-test-support'
import { db } from './db'
import { integration, saveIntegration } from './integrations/config'
import { epayV1Signature } from './integrations/signatures'
import {
  acceptPayment,
  buyerOrder,
  cancelOrder,
  orderIdFor,
  paymentInfo,
  refundFailedOrder,
} from './services'

const gateway = 'https://pay.example'
const key = 'x'.repeat(32)
const trade = 'a'.repeat(32)
const payurl = gateway + '/pay/' + 'b'.repeat(32)
const rejected = () => Response.json({ code: -1, msg: 'Endpoint mismatch' }, { status: 400 })

async function fixture() {
  const userId = id('u_')
  const orderId = orderIdFor(id())
  const email = userId + '@example.com'
  const user = userView(
    await db.user.create({ data: { id: userId, email, referralCode: id().slice(0, 10) } }),
  )
  const revision = await integration('stapleport')
  const quote = await db.quote.create({
    data: {
      id: id('q_'),
      email,
      productId: 'plan',
      amount: 1200,
      browserDigest: id(),
      upstreamOrigin: process.env.MISEBAKO_ORIGIN,
      upstreamQuoteId: id(),
      expiresAt: new Date(Date.now() + 120_000),
    },
  })
  await db.order.create({
    data: {
      id: orderId,
      userId,
      email,
      quoteId: quote.id,
      productId: 'plan',
      productName: 'plan',
      listAmount: 1200,
      amount: 1100,
      balanceAmount: 379,
      externalAmount: 721,
      discountAmount: 100,
      couponId: 'coupon',
      couponCode: 'SAVE',
      couponSnapshot: {},
      provider: 'stapleport',
      integrationId: revision.id,
      channel: 'crypto',
      status: 'unpaid',
      rateBps: 0,
      settlementDays: 0,
      firstOrderOnly: false,
    },
  })
  await db.wallet.create({ data: { userId, balance: 21 } })
  await db.walletEntry.create({
    data: { id: id(), userId, orderId, amount: -379, balanceAfter: 21, kind: 'purchase' },
  })
  await db.couponRedemption.create({
    data: {
      id: id(),
      userId,
      orderId,
      couponId: 'coupon',
      buyerKey: userId,
      contactKey: email,
      discountAmount: 100,
      expiresAt: quote.expiresAt,
    },
  })
  return {
    orderId,
    quoteId: quote.id,
    revisionId: revision.id,
    view: () => buyerOrder(user, '', orderId),
    create: () => paymentInfo(user, orderId, '192.0.2.1'),
    cancel: () => cancelOrder(user, '', orderId),
    pay: (transactionId = trade, collectUntil?: number) =>
      acceptPayment('stapleport', revision.id, {
        orderId,
        transactionId,
        channel: 'crypto',
        paid: true,
        amount: 721,
        collectUntil,
      }),
    async check(status: string) {
      const released = status === 'cancelled' || status === 'refunded'
      expect(await db.order.findUnique({ where: { id: orderId } })).toMatchObject({ status })
      expect(await db.wallet.findUnique({ where: { userId } })).toMatchObject({
        balance: released ? 400 : 21,
      })
      expect(await db.walletEntry.count({ where: { orderId, kind: 'refund' } })).toBe(
        released ? 1 : 0,
      )
      expect(await db.couponRedemption.findUnique({ where: { orderId } })).toMatchObject({
        status: released ? 'released' : 'reserved',
        expiresAt: null,
      })
    },
  }
}

function preflight(orderId: string, changes = {}, suffix = '') {
  const fields = {
    pid: '123',
    out_trade_no: orderId,
    trade_no: trade,
    type: 'usdt',
    money: '1.01',
    trade_status: 'CHECKOUT',
    ...changes,
  }
  const body = new URLSearchParams({
    sign: epayV1Signature(fields, key),
    sign_type: 'MD5',
    ...fields,
  })
  return POST(
    new NextRequest('https://shop.example/api/payments/notify/stapleport/collect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Collect-Checkout': '1' },
      body: body.toString() + suffix,
    }),
    { params: Promise.resolve({ provider: 'stapleport', revision: 'collect' }) },
  )
}

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip
suite('Stapleport mixed payments', () => {
  beforeAll(async () => {
    await prepareTestDatabase()
    await saveIntegration(
      {
        provider: 'stapleport',
        enabled: true,
        public: { pid: '123', url: gateway, fenPerUsdt: '720' },
        secrets: { key },
      },
      'operator',
    )
    await db.product.create({
      data: {
        id: 'plan',
        name: 'plan',
        subtitle: '',
        description: '',
        price: 1200,
        plan: 'plan',
        features: [],
      },
    })
    await db.coupon.create({
      data: { id: 'coupon', code: 'SAVE', name: 'SAVE', discountKind: 'fixed', discountValue: 100 },
    })
  }, 30_000)
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  afterAll(cleanupTestDatabase)

  it('sends the signed whole-second quote deadline and stops checkout on that exact boundary', async () => {
    const order = await fixture()
    const until = Math.floor(Date.now() / 1000) + 120
    await db.quote.update({
      where: { id: order.quoteId },
      data: { expiresAt: new Date(until * 1000 + 999) },
    })
    const fetcher = vi.fn().mockResolvedValue(Response.json({ code: 1, trade_no: trade, payurl }))
    vi.stubGlobal('fetch', fetcher)
    await order.create()
    const body = Object.fromEntries(fetcher.mock.calls[0][1].body)
    expect(body.collect_until).toBe(String(until))
    expect(body.sign).toBe(epayV1Signature(body, key))
    expect(body.sign).not.toBe(epayV1Signature({ ...body, collect_until: until + 1 }, key))
    expect((await order.view()).paymentExpiresAt).toBe(new Date(until * 1000).toISOString())
    const now = vi.spyOn(Date, 'now').mockReturnValue(until * 1000)
    try {
      expect(await (await preflight(order.orderId)).text()).toBe('blocked')
      await expect(order.create()).rejects.toThrow('报价已过期')
    } finally {
      now.mockRestore()
    }
    expect(fetcher).toHaveBeenCalledTimes(1)
    await order.check('unpaid')
  })

  it('releases reservations only on a definitive deadline rejection before allocation', async () => {
    const order = await fixture()
    vi.stubGlobal('fetch', async () =>
      Response.json(
        { code: -1, msg: 'Payment deadline passed before reservation' },
        { status: 400 },
      ),
    )
    await expect(order.create()).rejects.toThrow('订单已取消')
    await order.check('cancelled')
  })

  it.each(['gateway', 'quote', 'legacy'] as const)(
    'records one review without fulfillment when a verified receipt meets the %s deadline',
    async (source) => {
      const order = await fixture()
      const tradeId = id().slice(0, 32)
      const now = Math.floor(Date.now() / 1000)
      const quoteUntil = source === 'gateway' ? now + 60 : now
      const gatewayUntil = source === 'legacy' ? undefined : source === 'gateway' ? now : now + 60
      vi.stubGlobal('fetch', async () => Response.json({ code: 1, trade_no: tradeId, payurl }))
      await order.create()
      await db.quote.update({
        where: { id: order.quoteId },
        data: { expiresAt: new Date(quoteUntil * 1000 + 999) },
      })
      const fields = {
        pid: '123',
        out_trade_no: order.orderId,
        name: order.orderId,
        param: order.revisionId + '.721',
        trade_no: tradeId,
        type: 'usdt',
        money: '1.01',
        trade_status: 'TRADE_SUCCESS',
      }
      vi.stubGlobal('fetch', async () =>
        Response.json({
          ...fields,
          code: 1,
          status: 1,
          pid: 123,
          currency: 'USDT',
          network: 'bsc',
          collect_status: 'paid',
          collect_until: gatewayUntil,
        }),
      )
      const params = new URLSearchParams({
        ...fields,
        sign: epayV1Signature(fields, key),
        sign_type: 'MD5',
      })
      const callback = () =>
        GET(
          new NextRequest('https://shop.example/api/payments/notify/stapleport/collect?' + params),
          { params: Promise.resolve({ provider: 'stapleport', revision: 'collect' }) },
        )
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000)
      try {
        const responses = await Promise.all([callback(), callback()])
        for (const response of responses) expect(await response.text()).toBe('success')
      } finally {
        clock.mockRestore()
      }
      await order.check('failed')
      const where = { orderId: order.orderId }
      expect(await db.order.findUnique({ where: { id: order.orderId } })).toMatchObject({
        paymentUrl: null,
        paymentId: tradeId,
        fulfillmentStatus: 'quote_expired',
      })
      expect(await db.job.count({ where })).toBe(0)
      expect(await db.paymentEvent.count({ where })).toBe(1)
      const reviews = await db.riskEvent.findMany({
        where: { referenceId: order.orderId, scene: 'payment' },
      })
      expect(reviews).toHaveLength(1)
      expect(reviews[0]).toMatchObject({
        reasonCodes: ['stapleport_quote_review'],
        facts: { tradeId, deadline: now * 1000 },
      })
    },
  )

  it('keeps native EPay settlement independent of the Collect quote deadline', async () => {
    const order = await fixture()
    await db.order.update({
      where: { id: order.orderId },
      data: { channel: 'alipay', provider: 'epay_v1', integrationId: null },
    })
    await db.quote.update({ where: { id: order.quoteId }, data: { expiresAt: new Date(0) } })
    await acceptPayment('epay_v1', null, {
      orderId: order.orderId,
      transactionId: id(),
      channel: 'alipay',
      paid: true,
      amount: 721,
    })
    await order.check('processing')
    expect(await db.job.count({ where: { orderId: order.orderId } })).toBe(1)
  })

  it('does not restore a checkout URL if a late receipt entered review during creation', async () => {
    const order = await fixture()
    const transactionId = id()
    vi.stubGlobal('fetch', async () => {
      await order.pay(transactionId, Math.floor(Date.now() / 1000))
      return Response.json({ code: 1, trade_no: transactionId, payurl })
    })
    await expect(order.create()).rejects.toThrow('订单状态已变更')
    await order.check('failed')
    expect(await db.order.findUnique({ where: { id: order.orderId } })).toMatchObject({
      paymentId: transactionId,
      paymentUrl: null,
    })
    expect(await db.job.count({ where: { orderId: order.orderId } })).toBe(0)
  })

  it('keeps verified late funds available for one manual refund without dispatching the order', async () => {
    const order = await fixture()
    const transactionId = id()
    vi.stubGlobal('fetch', async () => Response.json({ code: 1, trade_no: transactionId, payurl }))
    await order.create()
    await order.pay(transactionId, Math.floor(Date.now() / 1000))
    await order.check('failed')
    await expect(
      refundFailedOrder(order.orderId, 'admin', { destination: 'original', automatic: true }),
    ).rejects.toThrow('不支持自动退款')
    const refund = () =>
      refundFailedOrder(order.orderId, 'admin', {
        destination: 'original',
        automatic: false,
        note: 'verified manual return',
      })
    await Promise.all([refund(), refund()])
    await order.pay(transactionId)
    await order.check('refunded')
    expect(await db.job.count({ where: { orderId: order.orderId } })).toBe(0)
  })

  it('releases a rejected order once across racing checkouts and late notifications', async () => {
    const order = await fixture()
    const fetcher = vi.fn(rejected)
    vi.stubGlobal('fetch', fetcher)
    const results = await Promise.allSettled([order.create(), order.create()])
    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    expect(results.map((r) => r.status === 'rejected' && r.reason.message)).toContainEqual(
      expect.stringContaining('订单已取消'),
    )
    expect(fetcher).toHaveBeenCalledTimes(1)
    await order.check('cancelled')
    await Promise.all([order.cancel(), order.cancel()])
    await expect(order.pay()).rejects.toThrow('订单状态')
    await order.check('cancelled')
    expect(await (await preflight(order.orderId)).text()).toBe('blocked')
  })

  it('releases local configuration failures without sending a payment request', async () => {
    const order = await fixture()
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    vi.stubEnv('ENCRYPTION_KEY', 'cd'.repeat(32))
    try {
      await expect(order.create()).rejects.toThrow('订单已取消')
    } finally {
      vi.unstubAllEnvs()
    }
    expect(fetcher).not.toHaveBeenCalled()
    await order.check('cancelled')
  })

  it.each([
    [
      'timeout',
      () => {
        throw new Error('timeout')
      },
    ],
    ['5xx', () => Response.json({ code: -1, msg: 'Endpoint mismatch' }, { status: 503 })],
    ['malformed', () => new Response('invalid')],
    [
      'conflict',
      () =>
        Response.json(
          { code: -1, msg: 'Order number already used with different details' },
          { status: 400 },
        ),
    ],
  ] as const)('preserves reservations after %s', async (_, failure) => {
    const order = await fixture()
    const fetcher = vi.fn(failure)
    vi.stubGlobal('fetch', fetcher)
    await expect(order.create()).rejects.toThrow()
    await expect(order.cancel()).rejects.toThrow('不能直接取消')
    await expect(order.create()).rejects.toThrow('待核对')
    expect(fetcher).toHaveBeenCalledTimes(1)
    await order.check('unpaid')
  })

  it('does not refund an order credited while waiting for a gateway reply', async () => {
    const order = await fixture()
    vi.stubGlobal('fetch', async () => {
      await order.pay()
      return rejected()
    })
    await expect(order.create()).rejects.toThrow('状态已变更')
    await order.pay()
    await order.check('processing')
    expect(await db.job.count({ where: { orderId: order.orderId } })).toBe(1)
  })

  it('keeps existing EPay v1 handling even when the rejection text is identical', async () => {
    const order = await fixture()
    await saveIntegration(
      {
        provider: 'epay_v1',
        enabled: true,
        public: { pid: '123', url: gateway },
        secrets: { key },
      },
      'operator',
    )
    const revision = await integration('epay_v1')
    await db.order.update({
      where: { id: order.orderId },
      data: { channel: 'alipay', provider: 'epay_v1', integrationId: revision.id },
    })
    vi.stubGlobal('fetch', rejected)
    await expect(order.create()).rejects.toThrow('支付渠道暂未响应')
    await expect(order.cancel()).rejects.toThrow('不能直接取消')
    await order.check('unpaid')
  })

  it('only authorizes the signed current checkout before quote expiry and never credits it', async () => {
    const order = await fixture()
    vi.stubGlobal('fetch', async () => Response.json({ code: 1, trade_no: trade, payurl }))
    expect(await (await preflight(order.orderId)).text()).toBe('blocked')
    await expect(order.create()).resolves.toEqual({ paymentUrl: payurl })
    expect(await (await preflight(order.orderId)).text()).toBe('payable')
    expect(await (await preflight(order.orderId, { trade_no: 'e'.repeat(32) })).text()).toBe(
      'blocked',
    )
    for (const change of [
      { sign: 'f'.repeat(32) },
      { type: 'usdsp' },
      { money: '1.00' },
      { trade_status: 'TRADE_SUCCESS' },
    ])
      expect((await preflight(order.orderId, change)).status).toBe(400)
    expect((await preflight(order.orderId, {}, '&money=1.01')).status).toBe(400)
    await db.quote.update({ where: { id: order.quoteId }, data: { expiresAt: new Date(0) } })
    expect(await (await preflight(order.orderId)).text()).toBe('blocked')
    await order.check('unpaid')
    expect(await db.paymentEvent.count({ where: { orderId: order.orderId } })).toBe(0)
  })
})
