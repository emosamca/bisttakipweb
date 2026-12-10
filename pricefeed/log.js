// Fiyat okuyucu loglari. Basarili tekil fiyatlar sadece PRICE_FEED_DEBUG=true iken yazilir.
const config = require('./config');

const P = '[pricefeed]';
module.exports = {
  info: (msg) => console.log(`${P} ${msg}`),
  warn: (msg) => console.warn(`${P} ${msg}`),
  error: (msg) => console.error(`${P} ${msg}`),
  debug: (msg) => {
    if (config.debug) console.log(`${P} ${msg}`);
  },
};
