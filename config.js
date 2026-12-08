// Central Lance Configuration — edit links, flags, and Firebase credentials here
window.LANCE_CONFIG = {
  // Flip to false when Peak ($6.00/mo) is ready to accept orders
  peakComingSoon: true,

  // Official domain & Discord invite URL
  siteDomain: 'https://lancehost.space',
  discordInvite: 'https://discord.gg/rBmuefxeMA',

  // Optional: paste a Discord channel webhook URL to get pinged on every new node reservation
  discordWebhookUrl: '',

  // Paste your Firebase Web App config here (from Firebase Console -> Project Settings -> Your apps)
  // While apiKey is empty, Lance runs in Local Test Mode so you can test every screen immediately.
  firebase: {
    apiKey: '',
    authDomain: '',
    projectId: '',
    storageBucket: '',
    messagingSenderId: '',
    appId: ''
  },

  // External links (wired automatically to [data-link="..."] elements)
  links: {
    panelUrl: 'dashboard.html',
    discordUrl: 'https://discord.gg/rBmuefxeMA'
  }
};
