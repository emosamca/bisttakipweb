// Uygulamayi test ortaminda (.env.test) baslatir: npm run test:server
const target = require('./test-env').loadTestEnv();
console.log(`[test] TEST ORTAMI: ${target.database}@${target.host}`);
require('../server.js');
