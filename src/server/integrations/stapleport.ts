import { ApiError } from '../config'
import { db, type DbClient } from '../db'
import { lockRow } from '../database-sql'
import { recordPaymentAnomaly } from '../risk'
import { integration } from './config'
import { misebakoOrigin } from './misebako'
import { epayV1Signature, safeEqual } from './signatures'

export function stapleportType(config: Record<string, string>) {
  if (config.network === undefined || config.network === 'bsc') return 'usdt'
  if (config.network === 'sp-testnet') return 'usdsp'
  throw new ApiError(400, '无效的收款网络')
}

export function usdtQuote(fen: number, rate: string) {
  if (!Number.isSafeInteger(fen) || fen <= 0 || !/^[1-9][0-9]{0,5}$/.test(rate))
    throw new ApiError(400, '无效的收款金额或汇率')
  const divisor = BigInt(rate)
  const cents = (BigInt(fen) * 100n + divisor - 1n) / divisor
  return String(cents / 100n) + '.' + String(cents % 100n).padStart(2, '0')
}

export class StapleportRejected extends ApiError {}

const inputErrors = new Set([
  'Authentication failed',
  'Endpoint mismatch',
  'Expected token payment type usdt',
  'Expected token payment type usdsp',
  'Invalid token amount',
  'Payment deadline passed before reservation',
])

export function stapleportDeadline(expiry: Date) {
  return new Date(Math.floor(expiry.getTime() / 1000) * 1000)
}

export async function reviewStapleportQuote(
  client: DbClient,
  orderId: string,
  quoteId: string | null,
  tradeId: string,
  collectUntil?: number,
) {
  await lockRow(client, 'quotes', quoteId)
  const quote = quoteId
    ? await client.quote.findUnique({
        where: { id: quoteId },
        select: { expiresAt: true, upstreamOrigin: true, upstreamQuoteId: true },
      })
    : null
  const expiry = quote ? stapleportDeadline(quote.expiresAt).getTime() : 0
  const deadline = Math.min(expiry, collectUntil === undefined ? Infinity : collectUntil * 1000)
  if (quote?.upstreamQuoteId && quote.upstreamOrigin === misebakoOrigin() && Date.now() < deadline)
    return false
  await client.order.update({
    where: { id: orderId },
    data: {
      paymentId: tradeId,
      paymentUrl: null,
      status: 'failed',
      fulfillmentStatus: 'quote_expired',
      failureReason: 'quote_expired',
    },
  })
  await recordPaymentAnomaly(
    'stapleport_quote_review',
    { provider: 'stapleport', tradeId, orderId, quoteId, deadline, collectUntil },
    orderId,
    client,
  )
  return true
}

export async function readStapleportCheckout(response: Response, gateway: string) {
  const body = await response.json().catch(() => null)
  if (
    response.status === 400 &&
    body?.code === -1 &&
    inputErrors.has(body.msg) &&
    Object.keys(body).length === 2
  )
    throw new StapleportRejected(502, 'Stapleport 拒绝建单，请联系管理员核对渠道配置')
  const prefix = gateway + '/pay/'
  const paymentUrl = body?.payurl
  const paymentId = body?.trade_no
  if (
    !response.ok ||
    body?.code !== 1 ||
    typeof paymentId !== 'string' ||
    !/^[a-f0-9]{32}$/.test(paymentId) ||
    typeof paymentUrl !== 'string' ||
    !paymentUrl.startsWith(prefix) ||
    !/^[a-f0-9]{32}$/.test(paymentUrl.slice(prefix.length))
  )
    throw new ApiError(502, 'Stapleport 未返回有效收款信息，请联系支持核对原订单')
  return { paymentId, paymentUrl }
}

export async function checkStapleportCheckout(fields: Record<string, string>) {
  if (
    Object.keys(fields).length !== 8 ||
    fields.trade_status !== 'CHECKOUT' ||
    fields.sign_type !== 'MD5' ||
    !/^o_[a-f0-9]{30}$/.test(fields.out_trade_no) ||
    !/^[a-f0-9]{32}$/.test(fields.trade_no) ||
    !/^[a-f0-9]{32}$/.test(fields.sign)
  )
    throw new ApiError(400, '无效的收银台请求')
  const order = await db.order.findUnique({
    where: { id: fields.out_trade_no },
    include: {
      quote: { select: { expiresAt: true, upstreamOrigin: true, upstreamQuoteId: true } },
    },
  })
  if (!order || !order.integrationId) throw new ApiError(400, '订单归属不匹配')
  const config = await integration('stapleport', order.integrationId)
  if (
    fields.pid !== config.pid ||
    fields.type !== stapleportType(config) ||
    fields.money !== usdtQuote(order.externalAmount, config.fenPerUsdt) ||
    !safeEqual(epayV1Signature(fields, config.key), fields.sign)
  )
    throw new ApiError(400, '收银台签名或付款信息不匹配')
  if (
    order.provider !== 'stapleport' ||
    order.channel !== 'crypto' ||
    order.status !== 'unpaid' ||
    !order.paymentAttempted ||
    order.paymentId !== fields.trade_no ||
    !order.paymentUrl ||
    (order.quoteId &&
      (!order.quote?.upstreamQuoteId ||
        order.quote.upstreamOrigin !== misebakoOrigin() ||
        stapleportDeadline(order.quote.expiresAt).getTime() <= Date.now()))
  )
    return 'blocked'
  return 'payable'
}
