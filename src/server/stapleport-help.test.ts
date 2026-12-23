import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import PaymentHelp from '../app/help/payment/page'

const { setting, current } = vi.hoisted(() => ({ setting: vi.fn(), current: vi.fn() }))
vi.mock('./db', () => ({
  db: { setting: { findUnique: setting }, integration: { findFirst: current } },
}))
vi.mock('../components/Support', () => ({ Support: () => null }))

async function help(crypto: boolean, provider?: string) {
  setting.mockResolvedValue({
    body: {
      rateBps: 0,
      settlementDays: 0,
      firstOrderOnly: false,
      alipay: true,
      wechat: true,
      fiatProvider: 'xorpay',
      crypto,
      cryptoProvider: provider,
    },
  })
  return renderToStaticMarkup(await PaymentHelp())
}

afterEach(() => vi.clearAllMocks())

it('keeps the original gateway help and avoids reading unrelated payment integrations', async () => {
  expect(await help(false, 'stapleport')).not.toContain('USDT')
  expect(await help(true)).toContain('自行选择链和币种')
  expect(await help(true, 'gmpay')).not.toContain('Stapleport')
  expect(current).not.toHaveBeenCalled()
})

it.each([{}, { network: 'bsc' }])(
  'shows the fixed chain for live and legacy Collect',
  async (fields) => {
    current.mockResolvedValue({ public: fields })
    const page = await help(true, 'stapleport')
    expect(page).toContain('BEP-20 USDT')
    expect(page).toContain('链 ID 56')
    expect(page).not.toContain('自行选择链和币种')
    expect(page).not.toContain('USDSP')
  },
)

it('keeps a fixed test notice through a display name change and only queries public settings', async () => {
  current.mockResolvedValue({ public: { network: 'sp-testnet', name: 'USDT' } })
  const page = await help(true, 'stapleport')
  expect(current).toHaveBeenCalledWith({
    where: { provider: 'stapleport', active: true, enabled: true },
    select: { public: true },
  })
  expect(page).toContain('78756')
  expect(page).toContain('测试币 USDSP')
  expect(page).toContain('不会为商城订单入账')
  expect(page).not.toContain('自行选择链和币种')
  expect(page).not.toContain('BEP-20')
})

it.each([null, { public: { network: 'unsupported' } }])(
  'hides instructions for an unavailable network',
  async (row) => {
    current.mockResolvedValue(row)
    const page = await help(true, 'stapleport')
    expect(page).toContain('请勿转账')
    expect(page).not.toContain('自行选择链和币种')
    expect(page).not.toContain('BEP-20')
  },
)
