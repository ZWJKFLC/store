import { cache } from 'react'
import { db } from './db'
import { settingsData, stringRecord } from './data'
import { tawkEmbedSrc } from '../tawk'
import { defaultBrandName, type SiteBrand } from '../branding'
import { brandLogoUrl } from './brand-logo'

export const readSiteSettings = cache(async () => {
  const record = await db.setting.findUnique({ where: { id: 1 } })
  return record ? settingsData(record.body) : undefined
})

export const siteBrand = cache(async (): Promise<SiteBrand> => {
  const settings = await readSiteSettings()
  return {
    name: settings?.brandName || defaultBrandName,
    logoUrl: settings?.brandLogo ? brandLogoUrl(settings.brandLogo) : undefined,
  }
})

export const publicSupport = cache(async () => {
  const settings = await readSiteSettings()
  return {
    supportEmail: settings?.supportEmail ?? '',
    sessionGuideUrl: settings?.sessionGuideUrl,
    tawkSrc: tawkEmbedSrc(settings?.tawk),
    cryptoEnabled: settings?.crypto === true,
  }
})

export async function paymentHelpMode() {
  const settings = await readSiteSettings()
  if (!settings?.crypto) return
  if (settings.cryptoProvider !== 'stapleport') return 'gmpay'
  const current = await db.integration.findFirst({
    where: { provider: 'stapleport', active: true, enabled: true },
    select: { public: true },
  })
  if (!current) return 'unavailable'
  const network = stringRecord(current.public).network ?? 'bsc'
  return network === 'bsc' || network === 'sp-testnet' ? network : 'unavailable'
}
