import { createHash } from 'node:crypto'
import { z } from 'zod'
import { tawkSettingsSchema } from '../tawk'
import { defaultBrandName } from '../branding'
import { brandLogoSchema, brandNameSchema } from './brand-logo'
import { quoteField } from './integrations/misebako'
import type {
  Product as ProductRecord,
  Order as OrderRecord,
  User as UserRecord,
  Coupon as CouponRecord,
  Commission as CommissionRecord,
  Withdrawal as WithdrawalRecord,
  WalletEntry as WalletRecord,
  Audit as AuditRecord,
} from '../generated/prisma/client'
import type { Prisma } from './db'
import type {
  Product,
  Order,
  User,
  Coupon,
  Commission,
  Withdrawal,
  WalletEntry,
  Settings,
  Audit,
  AdminOrder,
} from '../types'
import type { PaymentOrder } from './integrations/payments'

const orderStatus = z.enum([
  'unpaid',
  'processing',
  'completed',
  'needs_session',
  'failed',
  'refunded',
  'cancelled',
])
const channel = z.enum(['alipay', 'wechat', 'crypto', 'balance'])
const strings = z.array(z.string())
export const stringRecord = (value: Prisma.JsonValue) =>
  z.record(z.string(), z.string()).parse(value)

export function jsonInput(value: object): Prisma.InputJsonObject {
  // Strip optional undefined properties and retain ISO dates in stored snapshots.
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject
}

export function settingsData(value: Prisma.JsonValue): Settings {
  return z
    .object({
      brandName: brandNameSchema.catch(defaultBrandName),
      brandLogo: brandLogoSchema.catch(''),
      rateBps: z.number(),
      settlementDays: z.number(),
      firstOrderOnly: z.boolean(),
      supportEmail: z.string().default(''),
      tawk: tawkSettingsSchema.default({ enabled: false, propertyId: '', widgetId: '' }),
      alipay: z.boolean(),
      wechat: z.boolean(),
      crypto: z.boolean(),
      cryptoProvider: z.enum(['gmpay', 'stapleport']).optional(),
      fiatProvider: z.enum(['xorpay', 'epay_v1', 'epay_v2']),
      emailProvider: z.enum(['smtp', 'resend', 'sendflare']).default('resend'),
    })
    .passthrough()
    .parse(value) as Settings
}

export function publicSettingsView(settings: Settings): Omit<Settings, 'brandLogo' | 'pricing'> {
  return {
    brandName: settings.brandName,
    rateBps: settings.rateBps,
    referralTiers: settings.referralTiers,
    withdrawalChannels: settings.withdrawalChannels,
    settlementDays: settings.settlementDays,
    firstOrderOnly: settings.firstOrderOnly,
    supportEmail: settings.supportEmail,
    sessionGuideUrl: settings.sessionGuideUrl,
    tawk: settings.tawk,
    alipay: settings.alipay,
    wechat: settings.wechat,
    crypto: settings.crypto,
    cryptoProvider: settings.cryptoProvider,
    fiatProvider: settings.fiatProvider,
    epayVersion: settings.epayVersion,
    emailProvider: settings.emailProvider,
    paymentLimits: settings.paymentLimits,
  }
}

export function productView(record: ProductRecord): Product {
  return {
    id: record.id,
    name: record.name,
    subtitle: record.subtitle,
    description: record.description,
    price: record.price,
    features: strings.parse(record.features),
    quoteFields: z.array(quoteField).parse(record.quoteFields),
    plan: record.plan,
    enabled: record.enabled,
    featured: record.featured,
    upgrade: record.upgrade,
    pricingMode: z.enum(['fixed', 'input']).parse(record.pricingMode),
    priceCurrency: z.enum(['CNY', 'USD']).parse(record.priceCurrency),
    roundingStep: z
      .union([z.literal(1), z.literal(10), z.literal(100), z.literal(1000)])
      .parse(record.roundingStep),
  }
}

export function couponView(record: CouponRecord): Coupon {
  return {
    id: record.id,
    code: record.code,
    name: record.name,
    note: record.note,
    discountKind: z.enum(['fixed', 'percent']).parse(record.discountKind),
    discountValue: record.discountValue,
    maxDiscountAmount: record.maxDiscountAmount,
    minAmount: record.minAmount,
    scopeMode: z.enum(['all', 'recharge_only', 'upgrade_only', 'products']).parse(record.scopeMode),
    productIds: strings.parse(record.productIds),
    upgradeProtection: z.enum(['cost', 'min_profit', 'none']).parse(record.upgradeProtection),
    firstOrderOnly: record.firstOrderOnly,
    requireLogin: record.requireLogin,
    maxRedemptions: record.maxRedemptions,
    perBuyerLimit: record.perBuyerLimit,
    startsAt: record.startsAt?.toISOString() ?? null,
    expiresAt: record.expiresAt?.toISOString() ?? null,
    allowReferral: record.allowReferral,
    affiliateUserId: record.affiliateUserId,
    affiliateRateBps: record.affiliateRateBps,
    enabled: record.enabled,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

export function orderView(record: OrderRecord): Order {
  return {
    id: record.id,
    userId: record.userId,
    contactEmail: record.contactEmail ?? record.email,
    productId: record.productId,
    productName: record.productName,
    email: record.email,
    kind: z.enum(['purchase', 'topup']).parse(record.kind),
    listAmount: record.listAmount,
    discountAmount: record.discountAmount,
    couponCode: record.couponCode,
    amount: record.amount,
    balanceAmount: record.balanceAmount,
    externalAmount: record.externalAmount,
    status: orderStatus.parse(record.status),
    channel: channel.parse(record.channel),
    createdAt: record.createdAt.toISOString(),
    completedAt: record.completedAt?.toISOString() ?? null,
    rateBps: record.rateBps,
    settlementDays: record.settlementDays,
    firstOrderOnly: record.firstOrderOnly,
    fulfillmentStatus: record.fulfillmentStatus,
    refund: record.refundStatus
      ? {
          destination: z.enum(['wallet', 'original']).parse(record.refundDestination),
          status: z.enum(['processing', 'review', 'completed']).parse(record.refundStatus),
          automatic: record.refundAutomatic,
          requestedAt: record.refundRequestedAt!.toISOString(),
          completedAt: record.refundCompletedAt?.toISOString() ?? null,
        }
      : null,
  }
}

export function adminOrderView(record: OrderRecord): AdminOrder {
  return {
    ...orderView(record),
    ipAddress: record.ipAddress,
    provider: z
      .enum(['xorpay', 'gmpay', 'stapleport', 'epay_v1', 'epay_v2', 'balance'])
      .parse(record.provider),
    upstreamOrderId: record.upstreamOrderId,
    refundRecord: record.refundStatus
      ? {
          note: record.refundNote,
          actor: record.refundActor,
          resolutionNote: record.refundResolutionNote,
          resolvedBy: record.refundResolvedBy,
        }
      : null,
  }
}

export function paymentOrderView(record: OrderRecord): PaymentOrder & {
  inviterId: string | null
  buyerKey: string | null
} {
  return {
    ...orderView(record),
    provider: z
      .enum(['xorpay', 'gmpay', 'stapleport', 'epay_v1', 'epay_v2', 'balance'])
      .parse(record.provider),
    integrationId: record.integrationId,
    paymentId: record.paymentId,
    paymentUrl: record.paymentUrl,
    paymentAttempted: record.paymentAttempted,
    quoteId: record.quoteId,
    inviterId: record.inviterId,
    buyerKey: record.buyerKey,
  }
}

export function userView(record: UserRecord, roleIds?: string[]): User {
  const avatarHash = createHash('sha256').update(record.email.trim().toLowerCase()).digest('hex')
  return {
    id: record.id,
    email: record.email,
    avatarUrl: `https://www.gravatar.com/avatar/${avatarHash}?s=128&d=identicon&r=g`,
    role: z.enum(['user', 'admin']).parse(record.role),
    referralCode: record.referralCode,
    referralTierId: record.referralTierId,
    invitedBy: record.invitedBy ?? undefined,
    createdAt: record.createdAt.toISOString(),
    disabled: record.disabled,
    permissions: [],
    ...(roleIds ? { roleIds } : {}),
  }
}

export function commissionView(record: CommissionRecord): Commission {
  return {
    id: record.id,
    userId: record.userId,
    orderId: record.orderId,
    amount: record.amount,
    status: z.enum(['pending', 'available', 'reversed']).parse(record.status),
    availableAt: record.availableAt.toISOString(),
    createdAt: record.createdAt.toISOString(),
  }
}

export function storedWithdrawalView(
  record: WithdrawalRecord,
): Withdrawal & { requestHash: string } {
  return {
    id: record.id,
    userId: record.userId,
    amount: record.amount,
    method: record.method,
    account: record.account,
    recipientName: record.recipientName,
    network: z.enum(['TRC20', 'ERC20', 'BSC', 'Polygon']).nullable().parse(record.network),
    feeAmount: record.feeAmount,
    feeRateBps: record.feeRateBps,
    fixedFee: record.fixedFee,
    netAmount: record.amount - record.feeAmount,
    status: z.enum(['pending', 'processing', 'paid', 'rejected']).parse(record.status),
    note: record.note,
    payoutReference: record.payoutReference,
    payoutAmount: record.payoutAmount?.toFixed(6) ?? null,
    reviewerId: record.reviewerId,
    reviewedAt: record.reviewedAt?.toISOString() ?? null,
    createdAt: record.createdAt.toISOString(),
    requestHash: record.requestHash,
  }
}

export function walletEntryView(record: WalletRecord): WalletEntry {
  return {
    id: record.id,
    amount: record.amount,
    balanceAfter: record.balanceAfter,
    kind: z.enum(['topup', 'purchase', 'refund']).parse(record.kind),
    orderId: record.orderId,
    createdAt: record.createdAt.toISOString(),
  }
}

export function auditView(record: AuditRecord): Audit {
  return { ...record, createdAt: record.createdAt.toISOString() }
}
