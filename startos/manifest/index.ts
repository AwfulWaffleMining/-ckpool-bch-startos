import { setupManifest } from '@start9labs/start-sdk'
import { imageId } from '../utils'
import { long, short } from './i18n'

export const manifest = setupManifest({
  /* Kept from the first (CKPool) release so an installed copy updates in
   * place. The name is historical; nothing here is CKPool any more. */
  id: 'ckpool-bch',
  title: 'BCH Solo Mining',
  license: 'MIT',
  packageRepo: 'https://github.com/AwfulWaffleMining/-ckpool-bch-startos',
  upstreamRepo: 'https://github.com/AwfulWaffleMining/-ckpool-bch-startos',
  marketingUrl: 'https://www.awfulwafflemining.com',
  donationUrl: null,
  description: { short, long },
  volumes: ['main'],
  images: {
    [imageId]: {
      source: { dockerBuild: {} },
      /* x86_64 only: the image has not been built or run on anything else. */
      arch: ['x86_64'],
    },
  },
})
