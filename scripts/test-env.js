// Test ortami ayarlarini yukler ve canliya dokunulmasini engeller.
// test-server.js ve test-db-refresh.js ilk is olarak bunu cagirir.
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { parse } = require('pg-connection-string');

const ROOT = path.join(__dirname, '..');
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];

function stop(msg) {
  console.error(`[test] DURDURULDU: ${msg}`);
  process.exit(1);
}

// .env.test'i process.env'e yazar (ortamda ayni adla baska deger varsa ezer).
function loadTestEnv() {
  const file = path.resolve(ROOT, process.env.TEST_ENV_FILE || '.env.test');
  if (!fs.existsSync(file)) stop(`${file} bulunamadi (README > Test ortami).`);
  const values = dotenv.parse(fs.readFileSync(file));
  if (!values.DATABASE_URL) stop(`${file} icinde DATABASE_URL yok.`);
  Object.assign(process.env, values);
  process.env.ENV_FILE = file; // server.js .env yerine bunu okur

  const target = parse(process.env.DATABASE_URL); // ?host=... gibi ekleri de hesaba katar
  if (!LOCAL_HOSTS.includes(target.host)) stop('DATABASE_URL yerel bir adres degil.');
  if (!/_test$/.test(target.database || '')) stop('Veritabani adi "_test" ile bitmiyor.');
  if (process.env.BOT_TOKEN) stop('BOT_TOKEN tanimli; testten gercek Telegram mesaji gidebilir.');
  if (process.env.SMTP_HOST) stop('SMTP_HOST tanimli; testten gercek e-posta gidebilir.');
  return target;
}

module.exports = { ROOT, loadTestEnv };
